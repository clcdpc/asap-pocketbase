using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.RegularExpressions;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Security;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Email;

public sealed record StaffEmailPlaceholderDefinition(string Key, string Name, string Description, string Example);

public sealed record StaffEmailTemplateDefinition(
    string Key,
    string DisplayName,
    string WhenSent,
    IReadOnlyList<StaffEmailPlaceholderDefinition> Placeholders);

public sealed record EffectiveStaffEmailTemplate(string TemplateKey, string Subject, string Body, bool IsHidden);

public sealed record StaffEmailRequestValues(
    int LibraryOrganizationId,
    string? StaffUrl,
    string? RecipientName,
    string? ActorName,
    string? AssigneeName,
    string? LibraryName,
    string? RequestId,
    string? TaskId,
    string? RequestStage,
    string? BibId,
    string? Title,
    string? Author,
    string? Format,
    IReadOnlyList<StaffResearchLink>? ResearchLinks = null)
{
    public string? Identifier { get; init; }
    public string? Publication { get; init; }
    public DateOnly? ExactPublicationDate { get; init; }
    public DateOnly? CreatedDate { get; init; }
    public DateOnly? AssignmentDate { get; init; }
    public DateOnly? NotificationDate { get; init; }
    public bool? AutoHold { get; init; }
    public string? AssignmentStatus { get; init; }
    public int? TrustedBibId { get; init; }
    public string? LeapBibUrlPattern { get; init; }

    internal static DateOnly LocalDate(DateTime utc, TimeZoneInfo zone) =>
        DateOnly.FromDateTime(TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(utc, DateTimeKind.Utc), zone));

    internal static StaffEmailRequestValues ForTask(AdditionalCopyRequest task, long? linkedRequestId,
        SystemSettings? system, string? libraryName, string? recipient, string? actor, DateTime now, TimeZoneInfo zone) =>
        new(task.LibraryOrganizationId, system?.StaffApplicationUrl, recipient, actor, recipient, libraryName,
            linkedRequestId?.ToString(CultureInfo.InvariantCulture), task.Id.ToString(CultureInfo.InvariantCulture),
            "additional_copies", task.BibId.ToString(CultureInfo.InvariantCulture), task.Title, task.Author, task.FormatSnapshot)
        {
            Identifier = task.Identifier,
            Publication = task.Publication,
            ExactPublicationDate = task.ExactPublicationDate,
            CreatedDate = LocalDate(task.CreatedUtc, zone),
            AssignmentDate = task.ClaimedAtUtc is { } assigned ? LocalDate(assigned, zone) : null,
            NotificationDate = LocalDate(now, zone),
            TrustedBibId = task.TrustedBibId,
            LeapBibUrlPattern = system?.LeapBibUrlPattern
        };
}

public sealed record StaffEmailSummaryItem(
    string Id,
    int LibraryOrganizationId,
    string? Title,
    string? Author,
    string? BibId,
    bool IsAdditionalCopy,
    string Stage);

public sealed record StaffEmailWorkload(int MyAssignedCount, int UnassignedCount, int? OldestDays);

public sealed record StaffEmailWeeklyValues(
    int DataScopeOrganizationId,
    string? StaffUrl,
    string? RecipientName,
    string? LibraryName,
    DateTime PeriodStartLocal,
    DateTime PeriodEndLocal,
    int SubmissionCount,
    IReadOnlyList<StaffEmailSummaryItem> SubmissionItems,
    int PurchaseCount,
    IReadOnlyList<StaffEmailSummaryItem> PurchaseItems,
    int AdditionalCopyCount,
    IReadOnlyList<StaffEmailSummaryItem> AdditionalCopyItems,
    StaffEmailWorkload SubmissionWorkload,
    StaffEmailWorkload AdditionalCopyWorkload);

public static partial class StaffEmailTemplateCatalog
{
    public const string TitleAssignment = "staff_title_assignment";
    public const string PurchaseReminder = "staff_purchase_reminder";
    public const string AdditionalCopyReminder = "staff_additional_copy_reminder";
    public const string AdditionalCopyAssignment = "staff_additional_copy_assignment";
    public const string NewPatronRequest = "staff_new_patron_request";
    public const string AutomaticAssignment = "staff_automatic_assignment";
    public const string WeeklySummary = "staff_weekly_summary";
    internal const string ExampleTitle = "Example title";
    internal const string ExampleAuthor = "O'Brien & D’Arcy";
    internal const string ExampleIdentifier = "012345678X";
    internal const string ExampleLeapPattern = "https://leap.example.org/record/{{bibid}}?id={{bibid}}&view=bib";

    private static readonly StaffEmailPlaceholderDefinition[] RequestPlaceholders =
    [
        new("recipientName", "Staff recipient name", "Display name of the staff member receiving this message.", "Casey Staff"),
        new("actorName", "Actor name", "Display name of the staff member who performed the action.", "Morgan Staff"),
        new("assigneeName", "Assignee name", "Display name of the staff member assigned to this request or task.", "Casey Staff"),
        new("libraryName", "Library name", "Name of the library that owns this request or task.", "Library Two"),
        new("requestId", "Title request ID", "Title request ID, preserved as text. Empty for messages without a linked title request.", "9007199254740993"),
        new("bibId", "BIB ID", "Polaris BIB ID when one is available.", "123456"),
        new("title", "Requested title", "Title or task title.", ExampleTitle),
        new("author", "Author or creator", "Author or creator when one is available; otherwise empty.", ExampleAuthor),
        new("format", "Material format", "Material-format label when one is available; otherwise empty.", "Print"),
        new("identifier", "ISBN/UPC", "ISBN/UPC recorded for this item, including leading zeros.", ExampleIdentifier),
        new("publication", "Publication", "Recorded publication date or publication timing, when available.", "October 15, 2026")
    ];

    private static readonly StaffEmailPlaceholderDefinition SubmissionDate =
        new("submissionDate", "Submission date", "Local date the original suggestion was submitted.", "November 5, 2026");
    private static readonly StaffEmailPlaceholderDefinition TaskCreatedDate =
        new("taskCreatedDate", "Task creation date", "Local date the additional-copy task was created.", "November 6, 2026");
    private static readonly StaffEmailPlaceholderDefinition AssignmentDate =
        new("assignmentDate", "Assignment date", "Local date of the assignment that triggered this email.", "November 7, 2026");
    private static readonly StaffEmailPlaceholderDefinition RequestAge =
        new("daysOpen", "Days open", "Local calendar days from submission to this notification. Same-day requests show 0.", "2");
    private static readonly StaffEmailPlaceholderDefinition TaskAge =
        new("daysOpen", "Days open", "Local calendar days from task creation to this notification. Same-day tasks show 0.", "1");
    private static readonly StaffEmailPlaceholderDefinition AutoHold =
        new("autoHold", "Automatic hold requested", "Yes or No records the preference only. It does not confirm a hold.", "Yes");
    private static readonly StaffEmailPlaceholderDefinition LeapBibUrl =
        new("leapBibUrl", "LEAP bibliographic URL", "Link to the verified BIB when a LEAP URL is configured. Use a labeled line to omit it when unavailable.",
            StaffSearchProvider.LeapBibUrl(ExampleLeapPattern, 123456)!);

    private static readonly StaffEmailPlaceholderDefinition TaskIdPlaceholder =
        new("taskId", "Additional-copy task ID", "Additional-copy task ID, preserved as text.", "9007199254740994");

    // Settings supplies this example from the selected scope's enabled providers.
    private static readonly StaffEmailPlaceholderDefinition ResearchLinksPlaceholder =
        new("researchLinks", "Catalog and research links", "Available searches for this item at the handling library. Insert on its own line to omit it when empty.", "");

    private static readonly StaffEmailPlaceholderDefinition[] TitleAssignmentPlaceholders =
        RequestPlaceholders.Concat([SubmissionDate, AssignmentDate, RequestAge, AutoHold, LeapBibUrl,
            ResearchLinksPlaceholder, RequestUrlPlaceholder("suggestion", "9007199254740993")]).ToArray();

    private static readonly StaffEmailPlaceholderDefinition[] PurchaseReminderPlaceholders =
        RequestPlaceholders.Where(item => item.Key != "assigneeName")
            .Concat([SubmissionDate, RequestAge, LeapBibUrl, ResearchLinksPlaceholder,
                RequestUrlPlaceholder("outstanding_purchase", "9007199254740993")]).ToArray();

    private static readonly StaffEmailPlaceholderDefinition[] AdditionalCopyAssignmentPlaceholders =
        RequestPlaceholders.Concat([TaskIdPlaceholder, TaskCreatedDate, AssignmentDate, TaskAge, LeapBibUrl,
            ResearchLinksPlaceholder, RequestUrlPlaceholder("additional_copies", "9007199254740994")]).ToArray();

    private static readonly StaffEmailPlaceholderDefinition[] AdditionalCopyReminderPlaceholders =
        AdditionalCopyAssignmentPlaceholders.Where(item => item.Key is not ("assigneeName" or "assignmentDate")).ToArray();

    private static readonly StaffEmailPlaceholderDefinition[] AutomaticAssignmentPlaceholders =
        RequestPlaceholders.Where(item => item.Key is "recipientName" or "libraryName" or "requestId" or "title" or "author" or "format" or "identifier" or "publication")
            .Concat([SubmissionDate, ResearchLinksPlaceholder, RequestUrlPlaceholder("suggestion", "9007199254740993")]).ToArray();

    private static readonly StaffEmailPlaceholderDefinition[] NewPatronRequestPlaceholders =
    [
        .. AutomaticAssignmentPlaceholders, AutoHold,
        new("assignmentStatus", "Assignment status", "Assignment when the suggestion was submitted, including the assignee’s display name when available. Otherwise Unclaimed or Auto-assigned.", "Auto-assigned to Casey Reed")
    ];

    private static readonly StaffEmailPlaceholderDefinition[] WeeklyPlaceholders =
    [
        new("recipientName", "Staff recipient name", "Display name of the staff member receiving this message.", "Casey Staff"),
        new("libraryName", "Data scope", "Selected library name, or All libraries for an all-library summary.", "Library Two"),
        new("periodStart", "Period start", "First local business date in this summary.", "2026-11-05"),
        new("periodEnd", "Period end", "Last local business date in this summary.", "2026-11-11"),
        new("submissionCount", "Active suggestion count", "Number of suggestions awaiting review, including those from earlier weeks.", "1"),
        new("myAssignedSubmissionCount", "Suggestions assigned to you", "Active suggestions assigned to the staff member receiving this summary.", "1"),
        new("unassignedSubmissionCount", "Unassigned suggestions", "Active suggestions with no staff member assigned.", "0"),
        new("oldestSubmissionDays", "Oldest suggestion (days)", "Local calendar days since the oldest active suggestion was created. Empty if there are no suggestions.", "12"),
        new("submissionItems", "Suggestion samples", "Up to five recent suggestions, each with its own request link.", "1. Example title\nView request: https://staff.example.org/staff/?request=9007199254740993&stage=suggestion&scope=2"),
        new("purchaseCount", "Purchase awaiting BIB count", "Number of active approved purchases without a BIB.", "0"),
        new("purchaseItems", "Purchase samples", "Up to five recently updated purchases, each with its own request link.", "None"),
        new("additionalCopyCount", "Additional-copy task count", "Number of open additional-copy tasks in the summary's data scope.", "1"),
        new("myAssignedAdditionalCopyCount", "Additional-copy tasks assigned to you", "Open additional-copy tasks assigned to the staff member receiving this summary.", "0"),
        new("unassignedAdditionalCopyCount", "Unassigned additional-copy tasks", "Open additional-copy tasks with no staff member assigned.", "1"),
        new("oldestAdditionalCopyDays", "Oldest additional-copy task (days)", "Local calendar days since the oldest open additional-copy task was created. Empty if there are no open tasks.", "0"),
        new("additionalCopyItems", "Additional-copy samples", "Up to five recent tasks, each with its own type-qualified task link.", "1. Example copy — 123456\nView task: https://staff.example.org/staff/?request=9007199254740994&stage=additional_copies&scope=2"),
        new("submissionQueueUrl", "Submission queue URL", "Queue link for suggestions within this summary's data scope.", "https://staff.example.org/staff/?stage=submitted&scope=2"),
        new("purchaseQueueUrl", "Purchase queue URL", "Queue link for purchases awaiting BIBs within this summary's data scope.", "https://staff.example.org/staff/?stage=purchased_waiting_for_bib&scope=2"),
        new("additionalCopiesQueueUrl", "Additional-copies queue URL", "Queue link for additional-copy tasks within this summary's data scope.", "https://staff.example.org/staff/?stage=additional_copies&scope=2")
    ];

    public static IReadOnlyList<StaffEmailTemplateDefinition> Definitions { get; } =
    [
        new(TitleAssignment, "Title request assigned", "Sent when a staff member explicitly assigns a title request.", TitleAssignmentPlaceholders),
        new(PurchaseReminder, "Purchase reminder", "Sent when staff request a reminder while recording a purchase.", PurchaseReminderPlaceholders),
        new(AdditionalCopyReminder, "Additional-copy reminder", "Sent when staff request a reminder after creating an additional-copy task.", AdditionalCopyReminderPlaceholders),
        new(AdditionalCopyAssignment, "Additional-copy task assigned", "Sent when an additional-copy task is assigned to a staff member.", AdditionalCopyAssignmentPlaceholders),
        new(NewPatronRequest, "New patron purchase request", "Sent to subscribed staff unless they receive an automatic assignment email for the same submission.", NewPatronRequestPlaceholders),
        new(AutomaticAssignment, "Automatic assignment", "Sent to opted-in staff when a format rule assigns them an active request.", AutomaticAssignmentPlaceholders),
        new(WeeklySummary, "Weekly action summary", "Sent weekly to staff who sign up. The summary covers one library or all libraries, depending on access.", WeeklyPlaceholders)
    ];

    public static StaffEmailTemplateDefinition? Find(string templateKey) =>
        Definitions.SingleOrDefault(item => string.Equals(item.Key, templateKey, StringComparison.Ordinal));

    public static IReadOnlyList<string> SupportedPlaceholderKeys(string templateKey) =>
        Find(templateKey)?.Placeholders.Select(item => item.Key).ToArray() ?? [];

    public static string? FindUnsupportedPlaceholder(string templateKey, string? content)
    {
        var supported = SupportedPlaceholderKeys(templateKey).ToHashSet(StringComparer.Ordinal);
        foreach (Match match in PlaceholderRegex().Matches(content ?? string.Empty))
        {
            var key = match.Groups[1].Value;
            if (!supported.Contains(key))
            {
                return key;
            }
        }
        return null;
    }

    private static StaffEmailPlaceholderDefinition RequestUrlPlaceholder(string stage, string requestId) =>
        new("requestUrl", "Request or task URL", "Absolute link to this exact record, scoped to its library and routed by record type.",
            $"https://staff.example.org/staff/?request={requestId}&stage={stage}&scope=2");

    public static async Task<EffectiveStaffEmailTemplate?> LoadEffectiveAsync(
        AsapDbContext context,
        int organizationId,
        string templateKey,
        CancellationToken cancellationToken)
    {
        if (Find(templateKey) is null)
        {
            return null;
        }

        var system = await context.EmailTemplates.AsNoTracking()
            .SingleOrDefaultAsync(item => item.OrganizationId == LibraryScope.SystemOrganizationId &&
                item.TemplateKey == templateKey, cancellationToken);
        if (system is null)
        {
            return null;
        }

        var library = organizationId == LibraryScope.SystemOrganizationId
            ? null
            : await context.EmailTemplates.AsNoTracking()
                .SingleOrDefaultAsync(item => item.OrganizationId == organizationId &&
                    item.SourceTemplateId == system.Id, cancellationToken);
        return new EffectiveStaffEmailTemplate(
            templateKey,
            library?.SubjectTemplate ?? system.SubjectTemplate ?? string.Empty,
            library?.BodyTemplate ?? system.BodyTemplate ?? string.Empty,
            system.IsHidden || library?.IsHidden == true);
    }

    [GeneratedRegex(@"{{(\w+)}}", RegexOptions.CultureInvariant)]
    private static partial Regex PlaceholderRegex();
}

public static partial class StaffEmailTemplateRenderer
{
    public static bool IsStaffUrlConfigured(string? staffUrl) => StaffApplicationLinkBuilder.TryGetBase(staffUrl, out _);

    internal static async Task<RenderedEmailTemplate> RenderRequestAsync(
        AsapDbContext context, EffectiveStaffEmailTemplate template, StaffEmailRequestValues request,
        CancellationToken cancellationToken)
    {
        if (template.Subject.Contains("{{researchLinks}}", StringComparison.Ordinal) ||
            template.Body.Contains("{{researchLinks}}", StringComparison.Ordinal))
        {
            var providers = await PatronConfigurationService.LoadExternalSearchProvidersAsync(
                context, [request.LibraryOrganizationId], cancellationToken);
            request = request with
            {
                ResearchLinks = StaffSearchProvider.Resolve(providers[request.LibraryOrganizationId],
                    request.Title, request.Identifier, request.Author)
            };
        }
        return RenderRequest(template, request);
    }

    public static RenderedEmailTemplate RenderRequest(
        EffectiveStaffEmailTemplate template,
        StaffEmailRequestValues request)
    {
        var requestUrl = request.TaskId is not null
            ? StaffApplicationLinkBuilder.BuildRecordUrl(request.StaffUrl, request.TaskId, "additional_copies", request.LibraryOrganizationId)
            : request.RequestId is not null
                ? StaffApplicationLinkBuilder.BuildRecordUrl(request.StaffUrl, request.RequestId,
                    request.RequestStage ?? RequestStatus.Suggestion, request.LibraryOrganizationId)
                : null;
        var leapUrl = request.TrustedBibId?.ToString(CultureInfo.InvariantCulture) == request.BibId
            ? StaffSearchProvider.LeapBibUrl(request.LeapBibUrlPattern, request.TrustedBibId) : null;
        var values = new Dictionary<string, TemplateValue>(StringComparer.Ordinal)
        {
            ["recipientName"] = Value(NonEmpty(request.RecipientName, "Staff member")),
            ["actorName"] = Value(NonEmpty(request.ActorName, "Staff member")),
            ["assigneeName"] = Value(NonEmpty(request.AssigneeName, "Staff member")),
            ["libraryName"] = Value(request.LibraryName),
            ["requestId"] = Value(request.RequestId),
            ["taskId"] = Value(request.TaskId),
            ["bibId"] = Value(request.BibId),
            ["title"] = Value(request.Title),
            ["author"] = Value(request.Author),
            ["format"] = Value(request.Format),
            ["identifier"] = Value(request.Identifier),
            ["publication"] = Value(DateText(request.ExactPublicationDate) ?? EmailBodyText.NonBlank(request.Publication)),
            ["submissionDate"] = Value(request.TaskId is null ? DateText(request.CreatedDate) : null),
            ["taskCreatedDate"] = Value(request.TaskId is not null ? DateText(request.CreatedDate) : null),
            ["assignmentDate"] = Value(DateText(request.AssignmentDate)),
            ["daysOpen"] = Number(request.NotificationDate is { } sent && request.CreatedDate is { } created
                ? Math.Max(0, sent.DayNumber - created.DayNumber) : null),
            ["autoHold"] = Value(request.AutoHold switch { true => "Yes", false => "No", null => null }),
            ["assignmentStatus"] = Value(request.AssignmentStatus),
            ["leapBibUrl"] = Link(leapUrl, "View record in LEAP"),
            ["researchLinks"] = ResearchLinks(request.ResearchLinks ?? []),
            ["requestUrl"] = Link(requestUrl, request.TaskId is null ? "View request in ASAP" : "View additional-copy task in ASAP")
        };
        return Render(template, values);
    }

    public static RenderedEmailTemplate RenderWeekly(
        EffectiveStaffEmailTemplate template,
        StaffEmailWeeklyValues summary)
    {
        var allLibraries = summary.DataScopeOrganizationId == LibraryScope.SystemOrganizationId;
        var scope = allLibraries ? "system" : summary.DataScopeOrganizationId.ToString(CultureInfo.InvariantCulture);
        var values = new Dictionary<string, TemplateValue>(StringComparer.Ordinal)
        {
            ["recipientName"] = Value(NonEmpty(summary.RecipientName, "Staff member")),
            ["libraryName"] = Value(allLibraries ? "All libraries" : NonEmpty(summary.LibraryName, "Library")),
            ["periodStart"] = Value(summary.PeriodStartLocal.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)),
            ["periodEnd"] = Value(summary.PeriodEndLocal.AddDays(-1).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)),
            ["submissionCount"] = Number(summary.SubmissionCount),
            ["myAssignedSubmissionCount"] = Number(summary.SubmissionWorkload.MyAssignedCount),
            ["unassignedSubmissionCount"] = Number(summary.SubmissionWorkload.UnassignedCount),
            ["oldestSubmissionDays"] = Number(summary.SubmissionWorkload.OldestDays),
            ["submissionItems"] = SummaryItems(summary.SubmissionItems, summary.StaffUrl, "View request"),
            ["purchaseCount"] = Number(summary.PurchaseCount),
            ["purchaseItems"] = SummaryItems(summary.PurchaseItems, summary.StaffUrl, "View request"),
            ["additionalCopyCount"] = Number(summary.AdditionalCopyCount),
            ["myAssignedAdditionalCopyCount"] = Number(summary.AdditionalCopyWorkload.MyAssignedCount),
            ["unassignedAdditionalCopyCount"] = Number(summary.AdditionalCopyWorkload.UnassignedCount),
            ["oldestAdditionalCopyDays"] = Number(summary.AdditionalCopyWorkload.OldestDays),
            ["additionalCopyItems"] = SummaryItems(summary.AdditionalCopyItems, summary.StaffUrl, "View task"),
            ["submissionQueueUrl"] = Link(StaffApplicationLinkBuilder.BuildQueueUrl(summary.StaffUrl, "submitted", scope), "View new submissions"),
            ["purchaseQueueUrl"] = Link(StaffApplicationLinkBuilder.BuildQueueUrl(summary.StaffUrl, "purchased_waiting_for_bib", scope), "View purchases awaiting BIBs"),
            ["additionalCopiesQueueUrl"] = Link(StaffApplicationLinkBuilder.BuildQueueUrl(summary.StaffUrl, "additional_copies", scope), "View Additional copies")
        };
        return Render(template, values);
    }

    private static RenderedEmailTemplate Render(
        EffectiveStaffEmailTemplate template,
        IReadOnlyDictionary<string, TemplateValue> values)
    {
        var supported = StaffEmailTemplateCatalog.SupportedPlaceholderKeys(template.TemplateKey)
            .ToHashSet(StringComparer.Ordinal);
        var filtered = values.Where(item => supported.Contains(item.Key))
            .ToDictionary(item => item.Key, item => item.Value, StringComparer.Ordinal);
        var subject = EmailSubject.ToSingleLine(ReplaceText(template.Subject, filtered));
        var textLines = new List<string>();
        var htmlLines = new List<string>();
        foreach (var line in EmailBodyText.FromTemplate(template.Body).Split('\n'))
        {
            string? actionHtml = null;
            if (StandaloneField(line) is { } field && filtered.TryGetValue(field.Key, out var value))
            {
                var omitWhenBlank = value.IsLink || field.Key is "oldestSubmissionDays" or "oldestAdditionalCopyDays" or "researchLinks" ||
                    field.Label is not null && field.Key is "author" or "format" or "bibId" or "requestId" or "identifier" or
                        "publication" or "submissionDate" or "taskCreatedDate" or "assignmentDate" or "daysOpen" or "autoHold" or "assignmentStatus";
                if (omitWhenBlank && string.IsNullOrWhiteSpace(value.Text))
                {
                    continue;
                }
                if (value.IsLink && field.Label is not null)
                {
                    actionHtml = Link(value.Text, field.Label).Html;
                }
            }
            textLines.Add(ReplaceText(line, filtered));
            htmlLines.Add(actionHtml ?? ReplaceHtml(line, filtered));
        }
        return new RenderedEmailTemplate(subject, string.Join("\n", textLines).ReplaceLineEndings("\n"), string.Join("<br>", htmlLines));
    }

    private static (string Key, string? Label)? StandaloneField(string line)
    {
        // The first token must also be the last thing on the line. Never consume another value as label text.
        var match = PlaceholderRegex().Match(line);
        if (!match.Success || !line.AsSpan(match.Index + match.Length).Trim().IsEmpty)
        {
            return null;
        }
        var key = match.Groups[1].Value;
        var prefix = line[..match.Index].Trim();
        if (prefix.Length == 0)
        {
            return (key, null);
        }
        if (!prefix.EndsWith(':'))
        {
            return null;
        }
        var label = prefix[..^1].TrimEnd();
        return label.Length == 0 ? null : (key, label);
    }

    private static TemplateValue SummaryItems(
        IReadOnlyList<StaffEmailSummaryItem> items,
        string? staffUrl,
        string linkLabel)
    {
        if (items.Count == 0)
        {
            return Value("None");
        }

        var textLines = new List<string>();
        var htmlLines = new List<string>();
        for (var index = 0; index < items.Count; index++)
        {
            var item = items[index];
            var title = NonEmpty(item.Title, "Untitled");
            var author = NonEmpty(item.Author, item.BibId ?? string.Empty);
            var details = $"{index + 1}. {title}{(author.Length == 0 ? string.Empty : $" — {author}")}";
            var url = StaffApplicationLinkBuilder.BuildRecordUrl(staffUrl, item.Id, item.Stage, item.LibraryOrganizationId);
            textLines.Add(url is null ? details : $"{details}\n{linkLabel}: {url}");
            var html = EmailBodyText.ToHtml(details);
            if (url is not null)
            {
                var kind = item.IsAdditionalCopy ? "additional-copy task" : "request";
                html += "<br>" + Link(url, $"View {kind} {item.Id} in ASAP").Html;
            }
            htmlLines.Add(html);
        }
        return new TemplateValue(string.Join("\n", textLines), string.Join("<br>", htmlLines));
    }

    private static string ReplaceText(string template, IReadOnlyDictionary<string, TemplateValue> values) =>
        PlaceholderRegex().Replace(template, match => values.TryGetValue(match.Groups[1].Value, out var value)
            ? value.Text
            : match.Value);

    private static string ReplaceHtml(string template, IReadOnlyDictionary<string, TemplateValue> values)
    {
        var builder = new StringBuilder(template.Length + 32);
        var offset = 0;
        foreach (Match match in PlaceholderRegex().Matches(template))
        {
            builder.Append(HtmlEncoder.Default.Encode(template[offset..match.Index]));
            var key = match.Groups[1].Value;
            builder.Append(values.TryGetValue(key, out var value) ? value.Html : HtmlEncoder.Default.Encode(match.Value));
            offset = match.Index + match.Length;
        }
        builder.Append(HtmlEncoder.Default.Encode(template[offset..]));
        return builder.ToString();
    }

    internal static string ResearchLinksText(IReadOnlyList<StaffResearchLink> links) =>
        string.Join("\n", links.Select(link => $"{link.Label}: {link.Url}"));

    private static TemplateValue ResearchLinks(IReadOnlyList<StaffResearchLink> links) =>
        new(ResearchLinksText(links),
            string.Join(" · ", links.Select(link => Link(link.Url, link.Label).Html)));

    private static TemplateValue Link(string? url, string label)
    {
        if (url is null)
        {
            return new TemplateValue(string.Empty, string.Empty, IsLink: true);
        }
        var encoded = HtmlEncoder.Default.Encode(url);
        return new TemplateValue(url, $"<a href=\"{encoded}\">{HtmlEncoder.Default.Encode(label)}</a>", IsLink: true);
    }

    private static TemplateValue Number(int? value) => Value(value?.ToString(CultureInfo.InvariantCulture));

    private static string? DateText(DateOnly? date) => date?.ToString("MMMM d, yyyy", CultureInfo.InvariantCulture);

    private static TemplateValue Value(string? value)
    {
        var text = value ?? string.Empty;
        return new TemplateValue(text, EmailBodyText.ToHtml(text));
    }

    private static string NonEmpty(string? value, string fallback) =>
        string.IsNullOrWhiteSpace(value) ? fallback : value.Trim();

    private sealed record TemplateValue(string Text, string Html, bool IsLink = false);

    [GeneratedRegex(@"{{(\w+)}}", RegexOptions.CultureInvariant)]
    private static partial Regex PlaceholderRegex();
}

internal static class StaffApplicationLinkBuilder
{
    internal static string? BuildRecordUrl(string? configuredStaffUrl, string recordId, string stage, int organizationId)
    {
        if (!TryGetBase(configuredStaffUrl, out var baseUrl) || string.IsNullOrWhiteSpace(recordId) ||
            organizationId <= 0 || !IsRecordStage(stage))
        {
            return null;
        }
        return $"{baseUrl}?request={Uri.EscapeDataString(recordId)}&stage={Uri.EscapeDataString(stage)}&scope={ScopeValue(organizationId)}";
    }

    internal static string? BuildQueueUrl(string? configuredStaffUrl, string stage, string scope)
    {
        if (!TryGetBase(configuredStaffUrl, out var baseUrl) ||
            stage is not ("submitted" or "purchased_waiting_for_bib" or "additional_copies") ||
            !(scope == "system" || int.TryParse(scope, NumberStyles.None, CultureInfo.InvariantCulture, out var id) && id > 1))
        {
            return null;
        }
        return $"{baseUrl}?stage={Uri.EscapeDataString(stage)}&scope={Uri.EscapeDataString(scope)}";
    }

    internal static bool TryGetBase(string? configuredStaffUrl, out string baseUrl)
    {
        baseUrl = string.Empty;
        if (string.IsNullOrWhiteSpace(configuredStaffUrl) || configuredStaffUrl.Any(char.IsControl) ||
            configuredStaffUrl.Contains('\\') ||
            !Uri.TryCreate(configuredStaffUrl.Trim(), UriKind.Absolute, out var configured) ||
            !string.IsNullOrEmpty(configured.UserInfo) || configured.Host.Length == 0 ||
            configured.AbsolutePath is not ("/staff" or "/staff/") ||
            configured.Query.Length > 0 || configured.Fragment.Length > 0 ||
            (configured.Scheme != Uri.UriSchemeHttps &&
             !(configured.Scheme == Uri.UriSchemeHttp && configured.Host is "localhost" or "127.0.0.1" or "::1")))
        {
            return false;
        }

        baseUrl = $"{configured.GetLeftPart(UriPartial.Authority)}/staff/";
        return true;
    }

    private static string ScopeValue(int organizationId) => organizationId == LibraryScope.SystemOrganizationId
        ? "system"
        : organizationId.ToString(CultureInfo.InvariantCulture);

    private static bool IsRecordStage(string stage) => stage is
        RequestStatus.Suggestion or RequestStatus.OutstandingPurchase or RequestStatus.PendingHold or RequestStatus.HoldPlaced or RequestStatus.Closed or "additional_copies";
}
