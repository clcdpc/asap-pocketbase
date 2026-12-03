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
        var encodedTitle = Uri.EscapeDataString(title?.Trim() ?? string.Empty);
        var encodedId = Uri.EscapeDataString(identifier?.Trim() ?? string.Empty);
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
                links.Add(new(provider.Key == CatalogKey ? "Search the catalog" : provider.Label, url.AbsoluteUri));
            }
        }
        return links;
    }
}

// Staff-only read metadata. Patron IDs come from the pinned request identity or
// the current verified patron; legacy requests without that identity stay plain text.
public sealed record StaffResearchContext(string? LeapBibUrlPattern, string? LeapPatronUrlPattern, int? PatronId)
{
    public IReadOnlyList<StaffSearchProvider> ExternalSearchProviders { get; init; } = [];
}
