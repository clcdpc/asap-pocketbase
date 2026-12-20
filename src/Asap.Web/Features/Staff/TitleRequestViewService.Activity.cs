using System.Globalization;
using System.Text.Json;
using Asap.Web.Features.Email;
using Asap.Web.Infrastructure.Data;

namespace Asap.Web.Features.Staff;

public sealed partial class TitleRequestViewService
{
    private sealed record EventMetadata(int? ServicingLibraryOrganizationId, string? Trigger, long? RuleId,
        long? FormatId, string? FromStatus, string? ToStatus, string? Action, string? RejectionKey, string? TemplateId);

    private static readonly JsonSerializerOptions MetadataOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        AllowDuplicateProperties = false
    };

    private static EventMetadata? ReadEventMetadata(string? json)
    {
        try
        {
            return json is null ? null : JsonSerializer.Deserialize<EventMetadata>(json, MetadataOptions);
        }
        catch (JsonException)
        {
            // A historical event is still readable when it cannot establish causality.
            return null;
        }
    }

    private static string? RecordedAction(RequestEventRead entry) =>
        entry.EventType == "status_changed" && entry.ActorType == "staff" && entry.Metadata?.ToStatus == entry.Status
            ? entry.Metadata switch
            {
                { FromStatus: "suggestion", ToStatus: "closed", Action: "reject" } when entry.CloseReason == "rejected" => "reject",
                { FromStatus: "suggestion", ToStatus: "closed", Action: "silentClose" } => "silentClose",
                { FromStatus: "closed", ToStatus: "suggestion", Action: "reopen" } => "reopen",
                _ => null
            } : null;

    private static async Task<IReadOnlyList<TitleRequestActivity>> LoadActivityAsync(
        AsapDbContext context, TitleRequest request, List<RequestEventRead> events, CurrentStaff staff,
        CancellationToken cancellationToken)
    {
        // Only scoped source IDs leave this read. The internal outbox keys and raw metadata stay private.
        var references = new Dictionary<long, string>();
        string? submission = null;
        var creations = events.Where(row => row.EventType == "created").ToArray();
        if (creations is [{ Status: "suggestion", ActorType: "staff" or "patron" } created] &&
            (created.MetadataJson is null || created.Metadata is { } metadata &&
                (metadata.ServicingLibraryOrganizationId is null || metadata.ServicingLibraryOrganizationId == request.LibraryOrganizationId)))
        {
            submission = created.Id.ToString(CultureInfo.InvariantCulture);
            references.Add(created.Id, submission);
            var claims = events.Where(row => row.ActorType == "system" &&
                row.EventType is "claim_auto_assigned" or "claim_auto_skipped").ToArray();
            if (claims is [{ Status: "suggestion", Metadata: { Trigger: "submission", RuleId: > 0, FormatId: > 0 } } claim])
            {
                references.Add(claim.Id, submission);
            }
        }

        var rejections = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var decision in events.Where(row => row.Metadata?.RejectionKey is not null)
                     .GroupBy(row => row.Metadata!.RejectionKey!, StringComparer.Ordinal))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (RequestEmailEvidence.ParseLegacyKey(decision.Key) is not { MessageKind: "rejection" } key ||
                key.Id != request.Id || decision.Count() != 2)
            {
                continue;
            }
            var status = decision.FirstOrDefault(row => RecordedAction(row) == "reject");
            var template = decision.FirstOrDefault(row => row.EventType is "rejection_template_selected" or "rejection_template_default");
            if (status?.StaffUserId is null || template is not { ActorType: "staff", Status: "closed", CloseReason: "rejected" } ||
                template.StaffUserId != status.StaffUserId || template.EventType == "rejection_template_selected" &&
                    (!long.TryParse(template.Metadata!.TemplateId, NumberStyles.None, CultureInfo.InvariantCulture, out var id) ||
                        id <= 0 || id.ToString(CultureInfo.InvariantCulture) != template.Metadata.TemplateId))
            {
                continue;
            }
            var reference = status.Id.ToString(CultureInfo.InvariantCulture);
            rejections.Add(decision.Key, reference);
            references.Add(status.Id, reference);
            references.Add(template.Id, reference);
        }
        var mail = await LoadEmailActivityAsync(context, request, staff, submission, rejections, cancellationToken);
        return events.Select(item => new TitleRequestActivity(item.Id.ToString(CultureInfo.InvariantCulture),
                item.EventType, item.ActorType, item.ActorName, item.Message, AsUtc(item.CreatedUtc))
            {
                Action = RecordedAction(item),
                ActionReference = references.GetValueOrDefault(item.Id)
            }).Concat(mail)
            // Preserve chronological API order. Display uses the inverse source/ID ties.
            .OrderBy(item => item.Created).ThenByDescending(item => item.Source, StringComparer.Ordinal)
            .ThenBy(item => long.Parse(item.Id, CultureInfo.InvariantCulture)).ToArray();
    }
}
