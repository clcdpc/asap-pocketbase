using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Administration;

public sealed partial class AdministrationService
{
    private static async Task<object> LoadSettingsCustomizationsAsync(
        AsapDbContext context,
        CurrentStaff actor,
        int organizationId,
        CancellationToken cancellationToken)
    {
        var canSelectLibraries = actor.Role == StaffRole.SuperAdmin;
        // A lineage row whose last override was reset can still exist. Visibility
        // is stored as a library hide flag, independent of the source's visibility.
        var customizedTemplates = context.EmailTemplates.Where(item =>
            item.IsCustom || item.IsHidden || item.DisplayName != null ||
            item.SubjectTemplate != null || item.BodyTemplate != null);

        var groupsByLibrary = await (
            from library in context.Organizations.AsNoTracking()
            where library.Id > LibraryScope.SystemOrganizationId &&
                  library.OrganizationCodeId == OrganizationAuthority.LibraryOrganizationCodeId &&
                  (canSelectLibraries || library.Id == actor.OrganizationId)
            join workflow in context.WorkflowSettings on library.Id equals workflow.OrganizationId into workflows
            from workflow in workflows.DefaultIfEmpty()
            select new
            {
                library.Id,
                Sender = context.EmailSettings.Any(item => item.OrganizationId == library.Id &&
                    (item.FromAddress != null || item.FromName != null)),
                Suggestions = workflow.SuggestionLimit != null || workflow.SuggestionLimitMessage != null ||
                    workflow.AllowAnyRegisteredCardLogin != null || workflow.AllowPatronAutoholdOptOut != null ||
                    workflow.AutoPromote != null,
                PatronCodes = workflow.PatronCodeEligibilityEnabled != null || workflow.PatronCodeEligibilityMessage != null ||
                    context.PatronCodeEligibilitySets.Any(item => item.OrganizationId == library.Id),
                Timeouts = workflow.OutstandingTimeoutEnabled != null || workflow.OutstandingTimeoutDays != null ||
                    workflow.OutstandingTimeoutSendEmail != null || workflow.OutstandingTimeoutRejectionTemplateId != null ||
                    workflow.HoldPickupTimeoutEnabled != null || workflow.HoldPickupTimeoutDays != null ||
                    workflow.PendingHoldTimeoutEnabled != null || workflow.PendingHoldTimeoutDays != null ||
                    workflow.AdditionalCopyTimeoutEnabled != null || workflow.AdditionalCopyTimeoutDays != null,
                CommonCreators = workflow.CommonAuthorsEnabled != null || workflow.CommonAuthorsLabel != null ||
                    workflow.CommonAuthorsHelp != null || workflow.CommonAuthorsMessage != null ||
                    context.CommonCreatorSets.Any(item => item.OrganizationId == library.Id),
                Providers = context.ExternalSearchProviderOverrides.Any(item => item.LibraryOrganizationId == library.Id &&
                    (item.Label != null || item.UrlTemplate != null || item.IsEnabled != null)),
                Branding = context.Branding.Any(item => item.OrganizationId == library.Id &&
                    (item.LogoAltText != null || EF.Functions.DataLength(item.LogoData) > 0)),
                PatronText = context.PatronSettings.Any(item => item.OrganizationId == library.Id &&
                    (item.PageTitle != null || item.BarcodeLabel != null || item.PinLabel != null ||
                     item.LoginPrompt != null || item.LoginNote != null || item.SuggestionFormNote != null ||
                     item.NoEmailMessage != null || item.SuccessTitle != null || item.SuccessMessage != null ||
                     item.AlreadySubmittedMessage != null || item.EbookMessage != null || item.EaudiobookMessage != null ||
                     item.SuggestionStatusLabel != null || item.OutstandingPurchaseStatusLabel != null ||
                     item.PendingHoldStatusLabel != null || item.HoldPlacedStatusLabel != null ||
                     item.ClosedStatusLabel != null || item.RejectedStatusLabel != null ||
                     item.HoldCompletedStatusLabel != null || item.HoldNotPickedUpStatusLabel != null ||
                     item.ManualStatusLabel != null || item.SilentStatusLabel != null)),
                PublicationAndFormats = context.PublicationOptionSets.Any(item => item.OrganizationId == library.Id) ||
                    context.MaterialFormats.Any(item => item.OwnerOrganizationId == library.Id) ||
                    context.MaterialFormatOverrides.Any(item => item.LibraryOrganizationId == library.Id &&
                        (item.Label != null || item.SortOrder != null || item.IsEnabled != null ||
                         item.MessageBehavior != null || item.Message != null || item.TitleMode != null ||
                         item.TitleLabel != null || item.AuthorMode != null || item.AuthorLabel != null ||
                         item.IdentifierMode != null || item.IdentifierLabel != null ||
                         item.PublicationMode != null || item.PublicationLabel != null)) ||
                    context.PatronCustomFields.Any(item => item.LibraryOrganizationId == library.Id) ||
                    context.MaterialFormatCustomFieldRules.Any(item => item.LibraryOrganizationId == library.Id) ||
                    context.FormatAutoClaimRules.Any(item => item.LibraryOrganizationId == library.Id && item.IsActive),
                Templates = customizedTemplates.Any(item => item.OrganizationId == library.Id)
            }).TagWith("Settings customization groups").ToArrayAsync(cancellationToken);

        var sectionsByLibrary = new Dictionary<int, string[]>();
        string[] selectedGroups = [];
        foreach (var row in groupsByLibrary)
        {
            (string Section, string Group, bool Customized)[] groups =
            [
                ("smtp", "sender", row.Sender),
                ("workflow", "suggestions", row.Suggestions),
                ("workflow", "patronCodes", row.PatronCodes),
                ("workflow", "timeouts", row.Timeouts),
                ("workflow", "commonCreators", row.CommonCreators),
                ("workflow", "providers", row.Providers),
                ("patron", "branding", row.Branding),
                ("patron", "patronText", row.PatronText),
                ("patron", "publicationAndFormats", row.PublicationAndFormats),
                ("templates", "sender", row.Sender),
                ("templates", "templates", row.Templates)
            ];
            var customized = groups.Where(item => item.Customized).ToArray();
            if (customized.Length > 0)
            {
                sectionsByLibrary.Add(row.Id, customized.Select(item => item.Section).Distinct().ToArray());
            }
            if (row.Id == organizationId)
            {
                selectedGroups = customized.Select(item => item.Group).Distinct().ToArray();
            }
        }

        var selectedTemplateIds = selectedGroups.Contains("templates")
            ? await customizedTemplates.Where(item => item.OrganizationId == organizationId)
                .Select(item => item.Id.ToString()).ToArrayAsync(cancellationToken)
            : [];
        return new { sectionsByLibrary, selectedGroups, selectedTemplateIds };
    }
}
