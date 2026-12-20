using System.Globalization;
using System.Text.Encodings.Web;
using System.Text.RegularExpressions;
using Asap.Web.Features.Administration;
using Asap.Web.Features.Patron;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Email;

public sealed record RenderedEmailTemplate(string Subject, string BodyText, string BodyHtml)
{
    internal bool HasSubjectAndBody => !string.IsNullOrWhiteSpace(Subject) && !string.IsNullOrWhiteSpace(BodyText);
}

public sealed record PatronEmailRequestValues(
    int LibraryOrganizationId, string LibraryName, bool IsLibraryActive, string? StaffApplicationUrl,
    long RequestId, DateOnly SubmissionDate, string? PickupLocation = null,
    bool AutoHold = false, string? PreferredPickupLocation = null, string? Identifier = null,
    string? Publication = null, DateOnly? ExactPublicationDate = null)
{
    internal static DateOnly LocalDate(DateTime createdUtc, TimeZoneInfo businessTimeZone) =>
        DateOnly.FromDateTime(TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(createdUtc, DateTimeKind.Utc), businessTimeZone));
}

public static partial class PatronEmailTemplateRenderer
{
    private const string HoldReminder = "Please wait for your pickup notice before visiting the library.";

    public static IReadOnlyDictionary<string, string[]> SupportedPlaceholders { get; } =
        new[] { "suggestion_submitted", "purchase_approved", "already_owned_pending", "already_owned_closed", "rejected", "hold_placed" }
            .ToDictionary(key => key, key => BuildValues(key, "", "", "", null, "", "", new(0, "", false, null, 0, default)).Keys.ToArray());

    internal static async Task<RenderedEmailTemplate> RenderRequestAsync(
        AsapDbContext context,
        EffectiveEmailTemplate template,
        TitleRequest request,
        PatronSnapshot? currentPatron,
        TimeZoneInfo businessTimeZone,
        CancellationToken cancellationToken,
        string? pickupLocation = null)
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
        var details = new PatronEmailRequestValues(request.LibraryOrganizationId, data.DisplayName, data.IsActive,
            data.StaffUrl, request.Id, PatronEmailRequestValues.LocalDate(request.CreatedUtc, businessTimeZone),
            pickupLocation, request.AutoHold, request.PreferredPickupBranchName, request.Identifier,
            request.Publication, request.ExactPublicationDate);
        return Render(template, BuildValues(template.TemplateKey,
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
        PatronEmailRequestValues request) =>
        Render(template, BuildValues(template.TemplateKey, patron.NameFirst, patron.NameLast, title, author, formatLabel, barcode, request));

    private static RenderedEmailTemplate Render(EffectiveEmailTemplate template, IReadOnlyDictionary<string, string> values)
    {
        bool KeepLine(string line)
        {
            // Only body templates expand a literal \n. Never consume that subject text as part of a label.
            if (line.Contains(@"\n", StringComparison.Ordinal))
            {
                return true;
            }
            var detail = OptionalLineRegex().Match(line);
            return !detail.Success || values.GetValueOrDefault(detail.Groups[1].Value) != string.Empty;
        }

        var subjectTemplate = RemoveBlankAuthorPhrase(template.SubjectTemplate, values["author"]).ReplaceLineEndings("\n");
        var subject = string.Join('\n', subjectTemplate.Split('\n').Where(KeepLine));
        var bodyTemplate = EmailBodyText.FromTemplate(RemoveBlankAuthorPhrase(template.BodyTemplate, values["author"]));
        var lines = bodyTemplate.Split('\n').Where(KeepLine).ToArray();
        var body = Replace(string.Join('\n', lines), values).ReplaceLineEndings("\n");
        var portal = values.GetValueOrDefault("patronPortalUrl");
        // Only standalone template text can add emphasis. Never interpret expanded patron or branch data as markup.
        var html = string.Join("<br>", lines.Select(line =>
        {
            if (template.TemplateKey == "hold_placed" && line == HoldReminder)
            {
                return $"<strong>{HoldReminder}</strong>";
            }
            return string.IsNullOrEmpty(portal) || !line.Contains("{{patronPortalUrl}}", StringComparison.Ordinal)
                ? EmailBodyText.ToHtml(Replace(line, values))
                : string.Join(PortalLink(portal), line.Split("{{patronPortalUrl}}")
                    .Select(part => EmailBodyText.ToHtml(Replace(part, values))));
        }));
        return new RenderedEmailTemplate(EmailSubject.ToSingleLine(Replace(subject, values)), body, html);
    }

    private static string PortalLink(string url)
    {
        var encoded = HtmlEncoder.Default.Encode(url);
        return $"<a href=\"{encoded}\">{encoded}</a>";
    }

    private static Dictionary<string, string> BuildValues(
        string templateKey,
        string? firstName,
        string? lastName,
        string title,
        string? author,
        string formatLabel,
        string barcode,
        PatronEmailRequestValues request)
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
            ["barcode"] = barcode,
            ["libraryName"] = request.LibraryName,
            ["requestId"] = request.RequestId.ToString(CultureInfo.InvariantCulture),
            ["submissionDate"] = request.SubmissionDate.ToString("MMMM d, yyyy", CultureInfo.InvariantCulture),
            ["patronPortalUrl"] = PublicPatronLinkBuilder.Build(request.StaffApplicationUrl,
                request.LibraryOrganizationId, request.IsLibraryActive)?.Url ?? string.Empty
        };
        if (templateKey is "hold_placed" or "suggestion_submitted" or "purchase_approved")
        {
            values["maskedBarcode"] = MaskBarcode(barcode);
        }
        if (templateKey == "hold_placed")
        {
            values["pickupLocation"] = EmailBodyText.NonBlank(request.PickupLocation) ?? string.Empty;
        }
        if (templateKey is "suggestion_submitted" or "purchase_approved")
        {
            values["autoHold"] = request.AutoHold ? "Yes" : "No";
            values["preferredPickupLocation"] = request.AutoHold
                ? EmailBodyText.NonBlank(request.PreferredPickupLocation) ?? string.Empty : string.Empty;
        }
        if (templateKey is "suggestion_submitted" or "already_owned_pending" or "already_owned_closed")
        {
            values["identifier"] = EmailBodyText.NonBlank(request.Identifier) ?? string.Empty;
        }
        if (templateKey == "suggestion_submitted")
        {
            values["publication"] = request.ExactPublicationDate?.ToString("MMMM d, yyyy", CultureInfo.InvariantCulture)
                ?? EmailBodyText.NonBlank(request.Publication) ?? string.Empty;
        }
        return values;
    }

    private static string MaskBarcode(string? barcode)
    {
        var card = barcode?.Trim() ?? string.Empty;
        var characters = StringInfo.ParseCombiningCharacters(card);
        return characters.Length > 4 ? "••••" + card[characters[^4]..] : string.Empty;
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

    // Allow a terminal abbreviation ("ISBN No.:") but keep preceding sentences and other fields.
    [GeneratedRegex(@"^(?:[^{}:.!?;…。！？]+\.?:)?\s*{{(\w+)}}\s*$", RegexOptions.CultureInvariant)]
    private static partial Regex OptionalLineRegex();
}
