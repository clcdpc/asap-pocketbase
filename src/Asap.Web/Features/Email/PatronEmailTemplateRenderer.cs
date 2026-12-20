using System.Globalization;
using System.Text.Encodings.Web;
using System.Text.RegularExpressions;
using Asap.Web.Features.Administration;
using Asap.Web.Features.Patron;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Email;

public sealed record RenderedEmailTemplate(string Subject, string BodyText, string BodyHtml);

public sealed record PatronEmailRequestValues(
    int LibraryOrganizationId, string LibraryName, bool IsLibraryActive, string? StaffApplicationUrl,
    long RequestId, DateOnly SubmissionDate);

public static partial class PatronEmailTemplateRenderer
{
    public static IReadOnlyList<string> SupportedPlaceholders { get; } =
        BuildValues("", "", "", null, "", "", new(0, "", false, null, 0, default)).Keys.ToArray();

    internal static async Task<RenderedEmailTemplate> RenderRequestAsync(
        AsapDbContext context,
        EffectiveEmailTemplate template,
        TitleRequest request,
        PatronSnapshot? currentPatron,
        TimeZoneInfo businessTimeZone,
        CancellationToken cancellationToken)
    {
        var data = await context.Organizations
            .Where(item => item.Id == request.LibraryOrganizationId)
            .Select(item => new
            {
                item.DisplayName,
                item.IsActive,
                StaffUrl = context.SystemSettings.Where(row => row.OrganizationId == LibraryScope.SystemOrganizationId)
                    .Select(row => row.StaffApplicationUrl).SingleOrDefault(),
                Format = context.MaterialFormats.Where(row => row.Id == request.MaterialFormatId).Select(row => row.Label).Single()
            })
            .SingleAsync(cancellationToken);
        var submitted = TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(request.CreatedUtc, DateTimeKind.Utc), businessTimeZone);
        var details = new PatronEmailRequestValues(request.LibraryOrganizationId, data.DisplayName, data.IsActive,
            data.StaffUrl, request.Id, DateOnly.FromDateTime(submitted));
        return Render(template, BuildValues(
            currentPatron is null ? request.NameFirst : currentPatron.NameFirst,
            currentPatron is null ? request.NameLast : currentPatron.NameLast,
            request.Title, request.Author, data.Format, request.Barcode, details));
    }

    public static RenderedEmailTemplate Render(
        EffectiveEmailTemplate template,
        PatronSnapshot patron,
        string title,
        string? author,
        string formatLabel,
        string barcode,
        PatronEmailRequestValues? request = null) =>
        Render(template, BuildValues(patron.NameFirst, patron.NameLast, title, author, formatLabel, barcode, request));

    private static RenderedEmailTemplate Render(EffectiveEmailTemplate template, IReadOnlyDictionary<string, string> values)
    {
        var subjectTemplate = RemoveBlankAuthorPhrase(template.SubjectTemplate, values["author"]);
        var bodyTemplate = EmailBodyText.FromTemplate(RemoveBlankAuthorPhrase(template.BodyTemplate, values["author"]));
        if (values.TryGetValue("patronPortalUrl", out var portal) && portal.Length == 0)
        {
            bodyTemplate = string.Join('\n', bodyTemplate.Split('\n').Where(line => !PortalLineRegex().IsMatch(line)));
        }
        var body = Replace(bodyTemplate, values).ReplaceLineEndings("\n");
        // Split the template, never expanded patron data. Only the public link builder can supply a URL.
        var html = string.IsNullOrEmpty(portal) || !bodyTemplate.Contains("{{patronPortalUrl}}", StringComparison.Ordinal)
            ? EmailBodyText.ToHtml(body)
            : string.Join(PortalLink(portal), bodyTemplate.Split("{{patronPortalUrl}}")
                .Select(part => EmailBodyText.ToHtml(Replace(part, values))));
        return new RenderedEmailTemplate(
            EmailSubject.ToSingleLine(Replace(subjectTemplate, values)), body, html);
    }

    private static string PortalLink(string url)
    {
        var encoded = HtmlEncoder.Default.Encode(url);
        return $"<a href=\"{encoded}\">{encoded}</a>";
    }

    private static Dictionary<string, string> BuildValues(
        string? firstName,
        string? lastName,
        string title,
        string? author,
        string formatLabel,
        string barcode,
        PatronEmailRequestValues? request)
    {
        var values = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["name"] = string.Join(' ', new[] { firstName, lastName }
                .Where(item => !string.IsNullOrWhiteSpace(item))).Trim() is { Length: > 0 } name
                ? name
                : "Library Patron",
            ["firstName"] = firstName ?? string.Empty,
            ["lastName"] = lastName ?? string.Empty,
            ["title"] = RealValue(title),
            ["author"] = RealValue(author),
            ["format"] = formatLabel,
            ["barcode"] = barcode
        };
        if (request is not null)
        {
            values["libraryName"] = request.LibraryName;
            values["requestId"] = request.RequestId.ToString(CultureInfo.InvariantCulture);
            values["submissionDate"] = request.SubmissionDate.ToString("MMMM d, yyyy", CultureInfo.InvariantCulture);
            values["patronPortalUrl"] = PublicPatronLinkBuilder.Build(request.StaffApplicationUrl,
                request.LibraryOrganizationId, request.IsLibraryActive)?.Url ?? string.Empty;
        }
        return values;
    }

    private static string Replace(
        string template,
        IReadOnlyDictionary<string, string> values) =>
        PlaceholderRegex().Replace(template, match => values.GetValueOrDefault(match.Groups[1].Value, match.Value));

    private static string RemoveBlankAuthorPhrase(string template, string author) =>
        author.Length == 0
            ? BlankAuthorRegex().Replace(template, string.Empty)
            : template;

    private static string RealValue(string? value)
    {
        var clean = value?.Trim() ?? string.Empty;
        var parenthesis = clean.IndexOf(" (", StringComparison.Ordinal);
        return parenthesis > 0 ? clean[..parenthesis].Trim() : clean;
    }

    [GeneratedRegex(@"{{(\w+)}}", RegexOptions.CultureInvariant)]
    private static partial Regex PlaceholderRegex();

    [GeneratedRegex(@"\s+by\s+{{author}}", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex BlankAuthorRegex();

    // A standalone label can contain punctuation. Keep preceding sentences and other fields.
    [GeneratedRegex(@"^(?:[^{}:.!?;…。！？]+:)?\s*{{patronPortalUrl}}\s*$", RegexOptions.CultureInvariant)]
    private static partial Regex PortalLineRegex();
}
