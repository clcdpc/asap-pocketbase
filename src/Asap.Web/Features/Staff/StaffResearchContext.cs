using System.Globalization;
using System.Net;
using System.Text.RegularExpressions;
using Asap.Web.Features.Patron;

namespace Asap.Web.Features.Staff;

public sealed record StaffResearchLink(string Label, string Url);

public sealed partial record StaffSearchProvider(string Key, string Label, string UrlTemplate, int SortOrder)
{
    internal static StaffSearchProvider[] Enabled(IEnumerable<EffectiveExternalSearchProvider> providers) =>
        providers.Where(item => item.IsEnabled && !string.IsNullOrWhiteSpace(item.Label))
            .OrderBy(item => item.SortOrder)
            .Select(item => new StaffSearchProvider(item.Key, item.Label, item.UrlTemplate.Trim(), item.SortOrder))
            .Where(provider => provider.HasUsableTemplate())
            .ToArray();

    // The staff editor also receives these checked templates for live, unsaved edits.
    private bool HasUsableTemplate()
    {
        var probe = UrlTemplate.Replace("{{title}}", "title").Replace("{{identifier}}", "identifier").Replace("{{author}}", "author");
        return IsSafeHttpPattern(UrlTemplate, probe);
    }

    internal static string? UsableLeapBibPattern(string? pattern) =>
        LeapBibUrl(pattern, 1) is null ? null : pattern?.Trim();

    internal static string? LeapBibUrl(string? pattern, int? trustedBibId)
    {
        pattern = pattern?.Trim();
        if (trustedBibId is not > 0 || pattern is null || !pattern.Contains("{{bibid}}", StringComparison.Ordinal))
        {
            return null;
        }
        // Read the original host before Uri can discard direction marks or treat text
        // after an IPv6 literal as a path. Keep the stored pattern and its suffix intact.
        var host = LeapBibAuthority().Match(pattern).Groups[1];
        if (!host.Success)
        {
            return null;
        }
        var template = pattern;
        if (host.ValueSpan[0] == '[')
        {
            // Uri reads padded embedded IPv4 octets as decimal. Browsers can read them
            // as octal or reject them, so require the dotted tail to round-trip exactly.
            var tail = host.ValueSpan[(host.ValueSpan.LastIndexOf(':') + 1)..^1];
            if (tail.Contains('.') && (!IPAddress.TryParse(tail, out var ipv4) || !tail.SequenceEqual(ipv4.ToString())))
            {
                return null;
            }
        }
        else
        {
            try
            {
                var mapping = new IdnMapping();
                var ascii = mapping.GetAscii(host.Value);
                _ = mapping.GetUnicode(ascii); // Validate existing Punycode labels too.
                // IDN conversion can turn a fullwidth character into a URL delimiter.
                if (Uri.CheckHostName(ascii) is not (UriHostNameType.Dns or UriHostNameType.IPv4))
                {
                    return null;
                }
                template = string.Concat(pattern.AsSpan(0, host.Index), ascii, pattern.AsSpan(host.Index + host.Length));
            }
            catch (ArgumentException)
            {
                return null;
            }
        }
        var url = template.Replace("{{bibid}}", trustedBibId.Value.ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal);
        return IsSafeHttpPattern(pattern, url) ? new Uri(url).AbsoluteUri : null;
    }

    [GeneratedRegex(@"^https?://(\[[0-9a-f:.]+\]|[^:/\\?#\[\]]+)(?::[0-9]*)?(?=[/?#])", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex LeapBibAuthority();

    private static bool IsSafeHttpPattern(string pattern, string probe) =>
        FixedHttpAuthority().IsMatch(pattern) && !pattern.Any(char.IsControl) &&
            probe.IndexOfAny(['{', '}', '\\']) < 0 && Uri.TryCreate(probe, UriKind.Absolute, out var uri) &&
            uri.Host.Length > 0 && uri.UserInfo.Length == 0 &&
            (!NumericHostSuffix().IsMatch(uri.Host) || IPAddress.TryParse(uri.Host.TrimEnd('.'), out _));

    [GeneratedRegex(@"^https?://[^/\s\\?#@%{}]+(?:[/#?]|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex FixedHttpAuthority();

    // Browsers parse a host ending in a number as IPv4, even when System.Uri accepts it as DNS.
    [GeneratedRegex(@"(?:^|\.)(?:[0-9]+|0[xX][0-9a-fA-F]*)\.?$")]
    private static partial Regex NumericHostSuffix();

    // Keep literal fragment delimiters and existing percent escapes distinct from encoded lookup values.
    [GeneratedRegex("""[^!-~]+|["<>`]""")]
    private static partial Regex FragmentCharactersToEscape();

    internal static IReadOnlyList<StaffResearchLink> Resolve(IEnumerable<EffectiveExternalSearchProvider> providers,
        string? title, string? identifier, string? author)
    {
        var links = new List<StaffResearchLink>();
        var encodedTitle = EncodeLookupValue(title);
        var encodedId = EncodeLookupValue(identifier);
        var encodedAuthor = EncodeLookupValue(author);
        foreach (var provider in Enabled(providers))
        {
            var pattern = provider.UrlTemplate;
            if (encodedTitle.Length == 0 && pattern.Contains("{{title}}") ||
                encodedId.Length == 0 && pattern.Contains("{{identifier}}") ||
                encodedAuthor.Length == 0 && pattern.Contains("{{author}}"))
            {
                continue;
            }
            var expanded = pattern.Replace("{{title}}", encodedTitle).Replace("{{identifier}}", encodedId)
                .Replace("{{author}}", encodedAuthor);
            if (Uri.TryCreate(expanded, UriKind.Absolute, out var url))
            {
                // The browser's HTTP(S) URL serializer escapes apostrophes in the query only.
                var href = url.GetLeftPart(UriPartial.Path) + url.Query.Replace("'", "%27");
                var fragmentStart = expanded.IndexOf('#');
                if (fragmentStart >= 0)
                {
                    href += FragmentCharactersToEscape().Replace(expanded[fragmentStart..], match => Uri.EscapeDataString(match.Value));
                }
                links.Add(new(provider.Label, href));
            }
        }
        return links;
    }

    // Match encodeURIComponent in the live staff editor, including its five extra unescaped characters.
    private static string EncodeLookupValue(string? value) => Uri.EscapeDataString(value?.Trim() ?? string.Empty)
        .Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
}

// Staff-only read metadata. Patron IDs come from the pinned request identity or
// the current verified patron; legacy requests without that identity stay plain text.
public sealed record StaffResearchContext(string? LeapBibUrlPattern, string? LeapPatronUrlPattern, int? PatronId)
{
    public string? LeapBibUrlPattern { get; } = StaffSearchProvider.UsableLeapBibPattern(LeapBibUrlPattern);
    public IReadOnlyList<StaffSearchProvider> ExternalSearchProviders { get; init; } = [];
}
