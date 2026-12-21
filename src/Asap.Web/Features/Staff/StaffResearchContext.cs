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
        var url = pattern.Replace("{{bibid}}", trustedBibId.Value.ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal);
        if (!IsSafeHttpPattern(pattern, url))
        {
            return null;
        }
        var uri = new Uri(url);
        // Browsers convert DNS names to ASCII before interpreting numeric suffixes.
        // Check encoded labels too, since System.Uri accepts malformed Punycode.
        if (uri.HostNameType == UriHostNameType.Dns)
        {
            try
            {
                var mapping = new IdnMapping();
                var host = mapping.GetAscii(uri.Host);
                _ = mapping.GetUnicode(host);
                if (NumericHostSuffix().IsMatch(host) && !IPAddress.TryParse(host.TrimEnd('.'), out _))
                {
                    return null;
                }
            }
            catch (ArgumentException)
            {
                return null;
            }
        }
        return uri.AbsoluteUri;
    }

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
