using Asap.Shared;
using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Administration;

public sealed partial class AdministrationService
{
    internal async Task<(RenderedEmailTemplate? Mail, AdministrationResult? Failure)> PreviewEmailAsync(
        CurrentStaff actor, LibraryScope scope, EmailTemplatePreviewInput draft, CancellationToken cancellationToken)
    {
        if (!TryResolveScope(actor, scope, out var organizationId, out var failure))
        {
            return (null, failure);
        }
        var patron = PatronEmailTemplateRenderer.SupportedPlaceholders.ContainsKey(draft.TemplateKey);
        if ((!patron && StaffEmailTemplateCatalog.Find(draft.TemplateKey) is null) ||
            (draft.AutoAssigned.HasValue && draft.TemplateKey != StaffEmailTemplateCatalog.NewPatronRequest))
        {
            return (null, new AdministrationResult("template_invalid"));
        }

        // Only configuration comes from storage. No recipient, request or queue lookup.
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(System.Data.IsolationLevel.Serializable, cancellationToken);
        var system = await context.SystemSettings.Where(item => item.OrganizationId == LibraryScope.SystemOrganizationId)
            .Select(item => new { item.StaffApplicationUrl, item.LeapBibUrlPattern }).SingleAsync(cancellationToken);
        var libraryId = 2;
        var libraryName = "Library Two";
        var active = true;
        if (organizationId != LibraryScope.SystemOrganizationId)
        {
            var library = await context.Organizations.Where(item => item.Id == organizationId &&
                    item.OrganizationCodeId == OrganizationAuthority.LibraryOrganizationCodeId)
                .Select(item => new { item.DisplayName, item.IsActive }).SingleOrDefaultAsync(cancellationToken);
            if (library is null)
            {
                return (null, new AdministrationResult("organization_not_found"));
            }
            (libraryId, libraryName, active) = (organizationId, library.DisplayName, library.IsActive);
        }

        var complete = draft.CompleteExample;
        var author = complete ? StaffEmailTemplateCatalog.ExampleAuthor : null;
        IReadOnlyList<StaffResearchLink> links = [];
        if (!patron && (draft.Subject.Contains("{{researchLinks}}", StringComparison.Ordinal) ||
            draft.Body.Contains("{{researchLinks}}", StringComparison.Ordinal)))
        {
            var providers = await PatronConfigurationService.LoadExternalSearchProvidersAsync(context, [organizationId], cancellationToken);
            links = ExampleResearchLinks(providers[organizationId], author);
        }
        await transaction.CommitAsync(cancellationToken);

        if (patron)
        {
            var reader = new PatronSnapshot(7, complete ? "00000000000000" : "1234", null, complete ? "Alex" : null,
                complete ? "Reader" : null, null, null, 3, 3, "Home Library", null);
            var request = new PatronEmailRequestValues(libraryId, libraryName, active && complete, system.StaffApplicationUrl,
                9007199254740993, new DateOnly(2026, 11, 5), PickupLocation: complete ? "North Branch" : null,
                AutoHold: complete, PreferredPickupLocation: complete ? "South Branch" : null,
                Identifier: complete ? "012345678X" : null, Publication: complete ? "Coming soon" : null);
            // Manual and timeout rejections trim the effective subject before optional author phrases are removed.
            var subject = draft.TemplateKey == "rejected"
                ? EffectiveRejectionTemplate.Clean(draft.Subject) ?? string.Empty
                : draft.Subject;
            return (PatronEmailTemplateRenderer.Render(new EffectiveEmailTemplate(draft.TemplateKey, subject, draft.Body),
                reader, "Example title", complete ? "Example creator" : null, "Video Game", reader.Barcode, request), null);
        }

        const string requestId = "9007199254740993", taskId = "9007199254740994";
        const string recipient = "Casey Staff";
        var template = new EffectiveStaffEmailTemplate(draft.TemplateKey, draft.Subject, draft.Body, false);
        if (draft.TemplateKey == StaffEmailTemplateCatalog.WeeklySummary)
        {
            var summary = new StaffEmailWeeklyValues(organizationId, system.StaffApplicationUrl, recipient, libraryName,
                new DateTime(2026, 11, 5), new DateTime(2026, 11, 12),
                complete ? 1 : 0, complete ? [new(requestId, libraryId, "Example title", author, null, false, RequestStatus.Suggestion)] : [],
                1, [new("9007199254740995", libraryId, "Example purchase", null, null, false, RequestStatus.OutstandingPurchase)],
                complete ? 1 : 0, complete ? [new(taskId, libraryId, "Example copy", null, "123456", true, "additional_copies")] : [],
                complete ? new(1, 0, 12) : new(0, 0, null), complete ? new(0, 1, 0) : new(0, 0, null));
            return (StaffEmailTemplateRenderer.RenderWeekly(template, summary), null);
        }

        var isTask = draft.TemplateKey is StaffEmailTemplateCatalog.AdditionalCopyReminder or StaffEmailTemplateCatalog.AdditionalCopyAssignment;
        var isReminder = draft.TemplateKey is StaffEmailTemplateCatalog.PurchaseReminder or StaffEmailTemplateCatalog.AdditionalCopyReminder;
        var created = new DateOnly(2026, 11, isTask ? 6 : 5);
        var notified = complete ? new DateOnly(2026, 11, 7) : created;
        var notice = new StaffEmailRequestValues(libraryId, system.StaffApplicationUrl,
            recipient, isReminder ? recipient : "Morgan Staff", recipient, libraryName,
            isTask && !complete ? null : requestId, isTask ? taskId : null,
            draft.TemplateKey == StaffEmailTemplateCatalog.PurchaseReminder ? RequestStatus.OutstandingPurchase : RequestStatus.Suggestion,
            isTask || complete ? "123456" : null, StaffEmailTemplateCatalog.ExampleTitle, author, "Print", links)
        {
            Identifier = StaffEmailTemplateCatalog.ExampleIdentifier,
            ExactPublicationDate = complete ? new DateOnly(2026, 10, 15) : null,
            CreatedDate = created,
            AssignmentDate = notified,
            NotificationDate = notified,
            AutoHold = complete,
            AssignmentStatus = (draft.AutoAssigned ?? complete, complete) switch
            {
                (false, _) => "Unclaimed",
                (true, false) => "Auto-assigned",
                (true, true) => "Auto-assigned to Casey Reed"
            },
            TrustedBibId = complete ? 123456 : null,
            LeapBibUrlPattern = system.LeapBibUrlPattern
        };
        return (StaffEmailTemplateRenderer.RenderRequest(template, notice), null);
    }
}
