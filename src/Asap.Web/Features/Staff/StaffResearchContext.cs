using System.Text.RegularExpressions;
using Asap.Web.Features.Patron;

namespace Asap.Web.Features.Staff;

public sealed record StaffResearchLink(string Label, string Url);

public sealed partial record StaffSearchProvider(string Key, string Label, string UrlTemplate, int SortOrder)
{
    private const string CatalogKey = "catalog_title_search";

    internal static StaffSearchProvider[] Enabled(IEnumerable<EffectiveExternalSearchProvider> providers) =>
        providers.Where(item => item.IsEnabled && !string.IsNullOrWhiteSpace(item.Label))
            .OrderBy(item => item.SortOrder)
            .Select(item => new StaffSearchProvider(item.Key, item.Label, item.UrlTemplate.Trim(), item.SortOrder))
            .Where(provider => provider.HasUsableTemplate())
            .ToArray();

    // The staff editor also receives these checked templates for live, unsaved title and identifier edits.
    private bool HasUsableTemplate()
    {
        var probe = UrlTemplate.Replace("{{title}}", "title").Replace("{{identifier}}", "identifier");
        return (Key != CatalogKey || UrlTemplate.Contains("{{title}}") && !UrlTemplate.Contains("{{identifier}}")) &&
            FixedHttpAuthority().IsMatch(UrlTemplate) && !UrlTemplate.Any(char.IsControl) &&
            probe.IndexOfAny(['{', '}', '\\']) < 0 && Uri.TryCreate(probe, UriKind.Absolute, out var uri) &&
            uri.Host.Length > 0 && uri.UserInfo.Length == 0;
    }

    [GeneratedRegex(@"^https?://[^/\s\\?#@{}]+(?:[/#?]|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex FixedHttpAuthority();

    internal static IReadOnlyList<StaffResearchLink> Resolve(IEnumerable<EffectiveExternalSearchProvider> providers,
        string? title, string? identifier)
    {
        var links = new List<StaffResearchLink>();
        var encodedTitle = EncodeLookupValue(title);
        var encodedId = EncodeLookupValue(identifier);
        foreach (var provider in Enabled(providers))
        {
            var pattern = provider.UrlTemplate;
            if (encodedTitle.Length == 0 && pattern.Contains("{{title}}") ||
                encodedId.Length == 0 && pattern.Contains("{{identifier}}"))
            {
                continue;
            }
            var expanded = pattern.Replace("{{title}}", encodedTitle).Replace("{{identifier}}", encodedId);
            if (Uri.TryCreate(expanded, UriKind.Absolute, out var url))
            {
                // The browser's HTTP(S) URL serializer escapes apostrophes in the query only.
                var href = url.GetLeftPart(UriPartial.Path) + url.Query.Replace("'", "%27") + url.Fragment;
                links.Add(new(provider.Key == CatalogKey ? "Search the catalog" : provider.Label, href));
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
    public IReadOnlyList<StaffSearchProvider> ExternalSearchProviders { get; init; } = [];
}
