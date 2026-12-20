using Microsoft.EntityFrameworkCore;
using Asap.Web.Infrastructure.Data;

namespace Asap.Web.Features.Patron;

public sealed record EffectiveFieldRule(string Mode, string Label);

public sealed record EffectiveCustomFieldRule(string Mode, string? Label);

public sealed record EffectiveFormatRule(
    long Id,
    string Code,
    string Label,
    int SortOrder,
    bool IsEnabled,
    string MessageBehavior,
    string? Message,
    EffectiveFieldRule Title,
    EffectiveFieldRule Author,
    EffectiveFieldRule Identifier,
    EffectiveFieldRule Publication,
    IReadOnlyDictionary<string, EffectiveCustomFieldRule> CustomFields);

public sealed record EffectiveCustomFieldOption(string Key, string Label, int SortOrder);

public sealed record EffectiveCustomField(
    long Id,
    string Key,
    string Type,
    string Label,
    string? HelpText,
    int SortOrder,
    IReadOnlyList<EffectiveCustomFieldOption> Options);

public sealed record EffectiveEmailConfiguration(
    string? FromAddress,
    string? FromName,
    string? ProtectedServerToken,
    string? StaffApplicationUrl);

public sealed record EffectiveEmailTemplate(
    string TemplateKey,
    string SubjectTemplate,
    string BodyTemplate);

public sealed record EffectiveBranding(
    byte[]? LogoData,
    string? LogoContentType,
    string? LogoFileName,
    string LogoAltText);

public sealed record EffectiveExternalSearchProvider(
    long Id,
    string Key,
    bool IsEnabled,
    string Label,
    string UrlTemplate,
    int SortOrder);

public sealed record EffectivePatronConfiguration(
    int OrganizationId,
    string OrganizationName,
    bool IsActive,
    int SuggestionLimit,
    string SuggestionLimitMessage,
    bool AllowAnyRegisteredCardLogin,
    bool AllowPatronAutoholdOptOut,
    bool PatronCodeEligibilityEnabled,
    string PatronCodeEligibilityMessage,
    IReadOnlySet<int> AllowedPatronCodeIds,
    string PageTitle,
    string BarcodeLabel,
    string PinLabel,
    string LoginPrompt,
    string LoginNote,
    string SuggestionFormNote,
    string NoEmailMessage,
    string SuccessTitle,
    string SuccessMessage,
    string AlreadySubmittedMessage,
    string SystemNotEnabledMessage,
    string MisconfiguredMessage,
    string EbookMessage,
    string EaudiobookMessage,
    IReadOnlyDictionary<string, string> DuplicateStatusLabels,
    IReadOnlyList<EffectiveExternalSearchProvider> ExternalSearchProviders,
    IReadOnlyList<string> PublicationOptions,
    IReadOnlyList<string> CommonCreators,
    string CommonCreatorsLabel,
    string CommonCreatorsHelp,
    string CommonCreatorsMessage,
    bool CommonCreatorsEnabled,
    IReadOnlyList<EffectiveFormatRule> Formats,
    IReadOnlyList<EffectiveCustomField> CustomFields,
    EffectiveEmailConfiguration Email,
    EffectiveEmailTemplate? SubmissionTemplate,
    bool HasLogo,
    string LogoAltText)
{
    internal bool AllowsPatronCode(int? code) =>
        !PatronCodeEligibilityEnabled || AllowedPatronCodeIds.Count == 0 ||
        !code.HasValue || AllowedPatronCodeIds.Contains(code.Value);
}

// One operation's already-read scalar rows. Administration uses the same rows for
// configured and effective views while retaining its serializable scope locks.
internal sealed record PatronConfigurationScalars(
    Organization Organization, SystemSettings SystemSettings,
    WorkflowSettings SystemWorkflow, WorkflowSettings? LibraryWorkflow,
    PatronSettings SystemPatron, PatronSettings? LibraryPatron,
    EmailSettings SystemEmail, EmailSettings? LibraryEmail);

public sealed class PatronConfigurationService(IDbContextFactory<AsapDbContext> contextFactory)
{
    internal async Task<EffectivePatronConfiguration> RequirePublicAdmissionAsync(
        PatronSnapshot patron, int? selectedLibraryId, PatronSessionContext? session,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await RequirePublicAdmissionAsync(context, patron, selectedLibraryId, session, cancellationToken);
    }

    internal async Task<EffectivePatronConfiguration> RequirePublicAdmissionAsync(
        AsapDbContext context, PatronSnapshot patron, int? selectedLibraryId, PatronSessionContext? session,
        CancellationToken cancellationToken)
    {
        // A generic visit follows the current home. An explicit visit never changes destination,
        // even for a session issued when the login endpoint could silently route home.
        var homeId = patron.HomeLibraryOrganizationId;
        var receivingId = selectedLibraryId ?? homeId;
        if (patron.PatronId <= 0 || string.IsNullOrWhiteSpace(patron.Barcode) ||
            session is not null && (patron.PatronId != session.NativePatronId ||
                !patron.KnownBarcodeAliases.Contains(session.Barcode, StringComparer.OrdinalIgnoreCase) ||
                session.HomeOrganizationId is null or <= 1 ||
                session.ExperienceOrganizationId != selectedLibraryId ||
                session.EffectiveOrganizationId != receivingId))
        {
            const string message = "Your session has expired. Please log in again.";
            throw new PatronFlowException(401, message, new { code = "patron_session_invalid", message });
        }

        if (homeId <= 1 || !await context.Organizations.AnyAsync(o =>
                o.Id == homeId && o.OrganizationCodeId == OrganizationAuthority.LibraryOrganizationCodeId, cancellationToken))
        {
            throw new PatronFlowException(403, "Your library could not be determined from Polaris.");
        }

        var receiving = receivingId > 1 ? await GetAsync(context, receivingId, cancellationToken) : null;
        if (receiving is not { IsActive: true })
        {
            throw new PatronFlowException(403, receiving?.SystemNotEnabledMessage ??
                "Your library does not currently participate in this suggestion service.");
        }
        if (homeId != receivingId && !receiving.AllowAnyRegisteredCardLogin)
        {
            var message = $"{receiving.OrganizationName} only accepts purchase suggestions from its own patrons. " +
                "Try another card or use your home library’s suggestion page if available.";
            throw new PatronFlowException(403, message, new { code = "patron_library_scope_changed", message });
        }
        if (!receiving.AllowsPatronCode(patron.PatronCodeId))
        {
            throw new PatronFlowException(403, receiving.PatronCodeEligibilityMessage,
                new { code = "patron_ineligible", message = receiving.PatronCodeEligibilityMessage });
        }
        return receiving;
    }

    public async Task<EffectivePatronConfiguration?> GetAsync(
        int organizationId,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await GetAsync(context, organizationId, cancellationToken);
    }

    public async Task<EffectivePatronConfiguration?> GetAsync(
        AsapDbContext context,
        int organizationId,
        CancellationToken cancellationToken)
    {
        var organization = await context.Organizations.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == organizationId, cancellationToken);
        if (organization is null)
        {
            return null;
        }
        if (organizationId != LibraryScope.SystemOrganizationId && !OrganizationAuthority.IsLibrary(organization))
        {
            return null;
        }

        var systemWorkflow = await context.WorkflowSettings.AsNoTracking()
            .SingleAsync(item => item.OrganizationId == LibraryScope.SystemOrganizationId, cancellationToken);
        var libraryWorkflow = organizationId == LibraryScope.SystemOrganizationId
            ? null
            : await context.WorkflowSettings.AsNoTracking()
                .SingleOrDefaultAsync(item => item.OrganizationId == organizationId, cancellationToken);
        var systemPatron = await context.PatronSettings.AsNoTracking()
            .SingleAsync(item => item.OrganizationId == LibraryScope.SystemOrganizationId, cancellationToken);
        var libraryPatron = organizationId == LibraryScope.SystemOrganizationId
            ? null
            : await context.PatronSettings.AsNoTracking()
                .SingleOrDefaultAsync(item => item.OrganizationId == organizationId, cancellationToken);
        var systemSettings = await context.SystemSettings.AsNoTracking()
            .SingleAsync(item => item.OrganizationId == LibraryScope.SystemOrganizationId, cancellationToken);
        var systemEmail = await context.EmailSettings.AsNoTracking()
            .SingleAsync(item => item.OrganizationId == LibraryScope.SystemOrganizationId, cancellationToken);
        var libraryEmail = organizationId == LibraryScope.SystemOrganizationId
            ? null
            : await context.EmailSettings.AsNoTracking()
                .SingleOrDefaultAsync(item => item.OrganizationId == organizationId, cancellationToken);
        return await GetAsync(context, new PatronConfigurationScalars(organization, systemSettings,
            systemWorkflow, libraryWorkflow, systemPatron, libraryPatron, systemEmail, libraryEmail), cancellationToken);
    }

    internal async Task<EffectivePatronConfiguration> GetAsync(
        AsapDbContext context,
        PatronConfigurationScalars scalars,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var (organization, systemSettings, systemWorkflow, libraryWorkflow, systemPatron, libraryPatron,
            systemEmail, libraryEmail) = scalars;
        var organizationId = organization.Id;

        var customFields = await LoadCustomFieldsAsync(context, organizationId, cancellationToken);
        var formats = await LoadFormatsAsync(context, organizationId, customFields, cancellationToken);
        var publicationOptions = await LoadPublicationOptionsAsync(context, organizationId, cancellationToken);
        var creators = await LoadCommonCreatorsAsync(context, organizationId, cancellationToken);
        var patronCodes = await LoadPatronCodesAsync(context, organizationId, cancellationToken);
        var email = new EffectiveEmailConfiguration(
            Inherit(libraryEmail?.FromAddress, systemEmail.FromAddress),
            Inherit(libraryEmail?.FromName, systemEmail.FromName),
            systemEmail.ProtectedServerToken,
            systemSettings.StaffApplicationUrl);
        var (template, _) = await LoadEmailTemplateAsync(context, organizationId, "suggestion_submitted", cancellationToken);
        var branding = await LoadBrandingAsync(context, organizationId, organization.DisplayName, cancellationToken);
        var externalSearchProviders = await LoadExternalSearchProvidersAsync(
            context,
            [organizationId],
            cancellationToken);
        var duplicateStatusLabels = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            [RequestStatus.Suggestion] = Pick(libraryPatron?.SuggestionStatusLabel, systemPatron.SuggestionStatusLabel, "Received"),
            [RequestStatus.OutstandingPurchase] = Pick(libraryPatron?.OutstandingPurchaseStatusLabel, systemPatron.OutstandingPurchaseStatusLabel, "Under review"),
            [RequestStatus.PendingHold] = Pick(libraryPatron?.PendingHoldStatusLabel, systemPatron.PendingHoldStatusLabel, "Being prepared"),
            [RequestStatus.HoldPlaced] = Pick(libraryPatron?.HoldPlacedStatusLabel, systemPatron.HoldPlacedStatusLabel, "Hold placed"),
            [RequestStatus.Closed] = Pick(libraryPatron?.ClosedStatusLabel, systemPatron.ClosedStatusLabel, "Completed"),
            ["rejected"] = Pick(libraryPatron?.RejectedStatusLabel, systemPatron.RejectedStatusLabel, "Not selected for purchase"),
            ["hold_completed"] = Pick(libraryPatron?.HoldCompletedStatusLabel, systemPatron.HoldCompletedStatusLabel, "Completed"),
            ["hold_not_picked_up"] = Pick(libraryPatron?.HoldNotPickedUpStatusLabel, systemPatron.HoldNotPickedUpStatusLabel, "Closed"),
            ["manual"] = Pick(libraryPatron?.ManualStatusLabel, systemPatron.ManualStatusLabel, "Closed"),
            ["silent"] = Pick(libraryPatron?.SilentStatusLabel, systemPatron.SilentStatusLabel, "Closed"),
            ["Silently Closed"] = Pick(libraryPatron?.SilentStatusLabel, systemPatron.SilentStatusLabel, "Closed")
        };

        return new EffectivePatronConfiguration(
            organization.Id,
            organization.DisplayName,
            organization.IsActive,
            libraryWorkflow?.SuggestionLimit ?? systemWorkflow.SuggestionLimit ?? 5,
            Pick(libraryWorkflow?.SuggestionLimitMessage, systemWorkflow.SuggestionLimitMessage,
                "Weekly suggestion limit reached. You can try again after {{next_available_date}}."),
            libraryWorkflow?.AllowAnyRegisteredCardLogin ?? systemWorkflow.AllowAnyRegisteredCardLogin ?? false,
            libraryWorkflow?.AllowPatronAutoholdOptOut ?? systemWorkflow.AllowPatronAutoholdOptOut ?? false,
            libraryWorkflow?.PatronCodeEligibilityEnabled ?? systemWorkflow.PatronCodeEligibilityEnabled ?? false,
            Pick(libraryWorkflow?.PatronCodeEligibilityMessage, systemWorkflow.PatronCodeEligibilityMessage,
                "Your library card is not eligible to use this suggestion service."),
            patronCodes,
            Pick(libraryPatron?.PageTitle, systemPatron.PageTitle, "Material Suggestion"),
            Pick(libraryPatron?.BarcodeLabel, systemPatron.BarcodeLabel, "Library Card"),
            Pick(libraryPatron?.PinLabel, systemPatron.PinLabel, "Pin"),
            Pick(libraryPatron?.LoginPrompt, systemPatron.LoginPrompt,
                "Please enter your information below to start the suggestion process."),
            Pick(libraryPatron?.LoginNote, systemPatron.LoginNote,
                "Use of this service requires a valid library card. Contact your library if you need assistance with your card or PIN."),
            Pick(libraryPatron?.SuggestionFormNote, systemPatron.SuggestionFormNote,
                "If the library approves your suggestion for purchase, we will email you while it is awaiting ordering and cataloging. Once the item is available in the catalog, we will automatically place a hold when possible and send another update."),
            Pick(libraryPatron?.NoEmailMessage, systemPatron.NoEmailMessage,
                "No email is specified on your library account, which means we won't be able to send you updates regarding your suggestion. Please contact the library to add an email address to your account if you would like to receive status updates."),
            Pick(libraryPatron?.SuccessTitle, systemPatron.SuccessTitle, "Suggestion Submitted"),
            PickMessage(libraryPatron?.SuccessMessage, systemPatron.SuccessMessage,
                "You have successfully submitted your material suggestion! Check your email inbox for status updates.\n\nThank you for using our suggestion service."),
            PickMessage(libraryPatron?.AlreadySubmittedMessage, systemPatron.AlreadySubmittedMessage,
                "This suggestion has already been submitted from your account. Your previous request was submitted on {{duplicate_date}} and is currently {{duplicate_status}}.\n\nThank you for using this library's suggestion service."),
            Pick(null, systemSettings.SystemNotEnabledMessage,
                    "{{library}} does not currently participate in this suggestion service.")
                .Replace("{{library}}", organization.DisplayName, StringComparison.Ordinal),
            Pick(null, systemSettings.MisconfiguredMessage,
                    "The {{library}} suggestion system is currently misconfigured. Please contact staff.")
                .Replace("{{library}}", organization.DisplayName, StringComparison.Ordinal),
            PickMessage(libraryPatron?.EbookMessage, systemPatron.EbookMessage,
                "This is an eBook suggestion, please use Libby to notify us of your interest.\n\nLearn how to suggest a purchase using Libby here:\nhttps://help.libbyapp.com/en-us/6260.htm"),
            PickMessage(libraryPatron?.EaudiobookMessage, systemPatron.EaudiobookMessage,
                "This is an eAudiobook suggestion, please use Libby to notify us of your interest.\n\nLearn how to suggest a purchase using Libby here:\nhttps://help.libbyapp.com/en-us/6260.htm"),
            duplicateStatusLabels,
            externalSearchProviders[organizationId],
            publicationOptions,
            creators,
            Pick(libraryWorkflow?.CommonAuthorsLabel, systemWorkflow.CommonAuthorsLabel, "Popular Creators"),
            Pick(
                libraryWorkflow?.CommonAuthorsHelp,
                systemWorkflow.CommonAuthorsHelp,
                "See if this is a creator we already collect."),
            Pick(
                libraryWorkflow?.CommonAuthorsMessage,
                systemWorkflow.CommonAuthorsMessage,
                "We automatically purchase all upcoming titles by this creator. Please check the catalog to place a hold on 'On Order' items."),
            libraryWorkflow?.CommonAuthorsEnabled ?? systemWorkflow.CommonAuthorsEnabled ?? false,
            formats,
            customFields,
            email,
            template,
            branding.LogoData is { Length: > 0 },
            branding.LogoAltText);
    }

    public async Task<EffectiveBranding?> GetBrandingAsync(
        int organizationId,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var organization = await context.Organizations.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == organizationId, cancellationToken);
        return organization is null || organizationId != LibraryScope.SystemOrganizationId &&
            !OrganizationAuthority.IsLibrary(organization)
            ? null
            : await LoadBrandingAsync(context, organizationId, organization.DisplayName, cancellationToken);
    }

    private static async Task<IReadOnlyList<EffectiveFormatRule>> LoadFormatsAsync(
        AsapDbContext context,
        int organizationId,
        IReadOnlyList<EffectiveCustomField> customFields,
        CancellationToken cancellationToken)
    {
        var formats = await context.MaterialFormats.AsNoTracking()
            .Where(item => item.OwnerOrganizationId == LibraryScope.SystemOrganizationId || item.OwnerOrganizationId == organizationId)
            .ToListAsync(cancellationToken);
        // A library custom format is a distinct owned identity. If legacy data ever
        // contains a colliding code, keep the selected library identity deterministic
        // so runtime validation cannot fail with SingleOrDefault on duplicate codes.
        formats = formats
            .GroupBy(item => item.Code, StringComparer.Ordinal)
            .Select(group => organizationId != LibraryScope.SystemOrganizationId
                ? group.OrderByDescending(item => item.OwnerOrganizationId == organizationId).ThenBy(item => item.Id).First()
                : group.OrderBy(item => item.Id).First())
            .ToList();
        var overrides = organizationId == LibraryScope.SystemOrganizationId
            ? []
            : await context.MaterialFormatOverrides.AsNoTracking()
                .Where(item => item.LibraryOrganizationId == organizationId)
                .ToListAsync(cancellationToken);
        var overrideByFormat = overrides.ToDictionary(item => item.MaterialFormatId);
        var customRules = organizationId == LibraryScope.SystemOrganizationId
            ? []
            : await context.MaterialFormatCustomFieldRules.AsNoTracking()
                .Where(item => item.LibraryOrganizationId == organizationId)
                .Join(
                    context.PatronCustomFields.AsNoTracking().Where(item => item.IsEnabled),
                    rule => rule.PatronCustomFieldId,
                    field => field.Id,
                    (rule, field) => new
                    {
                        rule.MaterialFormatId,
                        field.FieldKey,
                        rule.Mode,
                        rule.LabelOverride
                    })
                .ToListAsync(cancellationToken);

        var fieldsByKey = customFields.ToDictionary(item => item.Key, StringComparer.Ordinal);
        return formats.Select(format =>
            {
                overrideByFormat.TryGetValue(format.Id, out var value);
                return new EffectiveFormatRule(
                    format.Id,
                    format.Code,
                    value?.Label ?? format.Label,
                    value?.SortOrder ?? format.SortOrder,
                    value?.IsEnabled ?? format.IsEnabled,
                    value?.MessageBehavior ?? format.MessageBehavior ?? "none",
                    value?.Message ?? format.Message,
                    Field(value?.TitleMode ?? format.TitleMode ?? "required", value?.TitleLabel ?? format.TitleLabel, "Title"),
                    Field(value?.AuthorMode ?? format.AuthorMode ?? "optional", value?.AuthorLabel ?? format.AuthorLabel, "Author"),
                    Field(value?.IdentifierMode ?? format.IdentifierMode ?? "optional", value?.IdentifierLabel ?? format.IdentifierLabel, "Identifier number"),
                    Field(value?.PublicationMode ?? format.PublicationMode ?? "optional", value?.PublicationLabel ?? format.PublicationLabel, "Publication Timing"),
                    customRules
                        .Where(item => item.MaterialFormatId == format.Id)
                        .Where(item => fieldsByKey.ContainsKey(item.FieldKey))
                        .ToDictionary(item => item.FieldKey, item =>
                        {
                            var mode = item.Mode;
                            if (mode == "required" && fieldsByKey[item.FieldKey] is { Type: "select", Options.Count: 0 })
                            {
                                mode = "optional";
                            }
                            return new EffectiveCustomFieldRule(mode, item.LabelOverride);
                        }, StringComparer.Ordinal));
            })
            .OrderBy(item => item.SortOrder)
            .ThenBy(item => item.Id)
            .ToArray();
    }

    private static async Task<IReadOnlyList<EffectiveCustomField>> LoadCustomFieldsAsync(
        AsapDbContext context,
        int organizationId,
        CancellationToken cancellationToken)
    {
        if (organizationId == LibraryScope.SystemOrganizationId)
        {
            return [];
        }

        var fields = await context.PatronCustomFields.AsNoTracking()
            .Where(item => item.LibraryOrganizationId == organizationId && item.IsEnabled)
            .OrderBy(item => item.SortOrder)
            .ThenBy(item => item.Id)
            .ToListAsync(cancellationToken);
        var ids = fields.Select(item => item.Id).ToArray();
        var options = await context.PatronCustomFieldOptions.AsNoTracking()
            .Where(item => ids.Contains(item.PatronCustomFieldId) && item.IsEnabled)
            .OrderBy(item => item.SortOrder)
            .ThenBy(item => item.Id)
            .ToListAsync(cancellationToken);

        return fields.Select(field => new EffectiveCustomField(
                field.Id,
                field.FieldKey,
                field.FieldType,
                field.Label,
                field.HelpText,
                field.SortOrder,
                options.Where(item => item.PatronCustomFieldId == field.Id)
                    .Select(item => new EffectiveCustomFieldOption(item.OptionKey, item.Label, item.SortOrder))
                    .ToArray()))
            .ToArray();
    }

    private static async Task<IReadOnlyList<string>> LoadPublicationOptionsAsync(
        AsapDbContext context,
        int organizationId,
        CancellationToken cancellationToken)
    {
        var ownerId = organizationId != LibraryScope.SystemOrganizationId && await context.PublicationOptionSets.AsNoTracking()
            .AnyAsync(item => item.OrganizationId == organizationId, cancellationToken)
            ? organizationId
            : 1;
        return await context.PublicationOptions.AsNoTracking()
            .Where(item => item.OrganizationId == ownerId && item.IsEnabled)
            .OrderBy(item => item.SortOrder)
            .ThenBy(item => item.Id)
            .Select(item => item.Label)
            .ToListAsync(cancellationToken);
    }

    private static async Task<IReadOnlyList<string>> LoadCommonCreatorsAsync(
        AsapDbContext context,
        int organizationId,
        CancellationToken cancellationToken)
    {
        var ownerId = organizationId != LibraryScope.SystemOrganizationId && await context.CommonCreatorSets.AsNoTracking()
            .AnyAsync(item => item.OrganizationId == organizationId, cancellationToken)
            ? organizationId
            : 1;
        return await context.CommonCreatorTerms.AsNoTracking()
            .Where(item => item.OrganizationId == ownerId)
            .OrderBy(item => item.SortOrder)
            .ThenBy(item => item.Id)
            .Select(item => item.Value)
            .ToListAsync(cancellationToken);
    }

    private static async Task<IReadOnlySet<int>> LoadPatronCodesAsync(
        AsapDbContext context,
        int organizationId,
        CancellationToken cancellationToken)
    {
        var ownerId = organizationId != LibraryScope.SystemOrganizationId && await context.PatronCodeEligibilitySets.AsNoTracking()
            .AnyAsync(item => item.OrganizationId == organizationId, cancellationToken)
            ? organizationId
            : 1;
        var values = await context.PatronCodeEligibilityMembers.AsNoTracking()
            .Where(item => item.OrganizationId == ownerId)
            .Select(item => item.PatronCodeId)
            .ToListAsync(cancellationToken);
        return values.ToHashSet();
    }

    internal static async Task<(EffectiveEmailTemplate? Template, string? SuppressionReason)> LoadEmailTemplateAsync(
        AsapDbContext context,
        int organizationId,
        string templateKey,
        CancellationToken cancellationToken)
    {
        var system = await context.EmailTemplates.AsNoTracking()
            .SingleOrDefaultAsync(
                item => item.OrganizationId == LibraryScope.SystemOrganizationId && item.TemplateKey == templateKey,
                cancellationToken);
        if (system is null)
        {
            return (null, "template_unavailable");
        }

        var library = organizationId == LibraryScope.SystemOrganizationId
            ? null
            : await context.EmailTemplates.AsNoTracking()
                .SingleOrDefaultAsync(
                    item => item.OrganizationId == organizationId && item.SourceTemplateId == system.Id,
                    cancellationToken);
        var selected = library ?? system;
        if (system.IsHidden || selected.IsHidden)
        {
            return (null, "template_hidden");
        }

        var subject = Inherit(selected.SubjectTemplate, system.SubjectTemplate);
        var body = Inherit(selected.BodyTemplate, system.BodyTemplate);
        return subject is null || body is null
            ? (null, "template_blank")
            : (new EffectiveEmailTemplate(templateKey, subject, body), null);
    }

    private static async Task<EffectiveBranding> LoadBrandingAsync(
        AsapDbContext context,
        int organizationId,
        string organizationName,
        CancellationToken cancellationToken)
    {
        var system = await context.Branding.AsNoTracking()
            .SingleOrDefaultAsync(item => item.OrganizationId == LibraryScope.SystemOrganizationId, cancellationToken);
        var library = organizationId == LibraryScope.SystemOrganizationId
            ? null
            : await context.Branding.AsNoTracking()
                .SingleOrDefaultAsync(item => item.OrganizationId == organizationId, cancellationToken);
        var imageSource = library?.LogoData is { Length: > 0 } ? library : system;
        return new EffectiveBranding(
            imageSource?.LogoData,
            imageSource?.LogoContentType,
            imageSource?.LogoFileName,
            Pick(library?.LogoAltText, system?.LogoAltText, "Library Logo"));
    }

    internal static async Task<Dictionary<int, EffectiveExternalSearchProvider[]>> LoadExternalSearchProvidersAsync(
        AsapDbContext context,
        int[] organizationIds,
        CancellationToken cancellationToken)
    {
        var providers = await context.ExternalSearchProviders.AsNoTracking()
            .Where(item => item.OrganizationId == LibraryScope.SystemOrganizationId)
            .OrderBy(item => item.SortOrder)
            .ThenBy(item => item.Id)
            .ToListAsync(cancellationToken);
        var libraryIds = organizationIds.Where(id => id != LibraryScope.SystemOrganizationId).ToArray();
        var overrides = libraryIds.Length == 0
            ? []
            : await context.ExternalSearchProviderOverrides.AsNoTracking()
                .Where(item => libraryIds.Contains(item.LibraryOrganizationId))
                .ToListAsync(cancellationToken);
        var overridesByProvider = overrides.ToDictionary(item => (item.LibraryOrganizationId, item.ExternalSearchProviderId));

        return organizationIds.ToDictionary(id => id, id => providers.Select(provider =>
            {
                overridesByProvider.TryGetValue((id, provider.Id), out var value);
                return new EffectiveExternalSearchProvider(
                    provider.Id,
                    provider.ProviderKey,
                    value?.IsEnabled ?? provider.IsEnabled,
                    value?.Label ?? provider.Label,
                    value?.UrlTemplate ?? provider.UrlTemplate,
                    provider.SortOrder);
            })
            .ToArray());
    }

    private static EffectiveFieldRule Field(string mode, string? label, string fallbackLabel) =>
        new(mode, string.IsNullOrWhiteSpace(label) ? fallbackLabel : label);

    private static string PickMessage(string? library, string? system, string fallback) =>
        Pick(library, system, fallback);

    private static string Pick(string? library, string? system, string fallback) =>
        !string.IsNullOrWhiteSpace(library)
            ? library
            : !string.IsNullOrEmpty(system)
                ? system
                : fallback;

    private static string? Inherit(string? library, string? system) =>
        !string.IsNullOrWhiteSpace(library) ? library : system;
}
