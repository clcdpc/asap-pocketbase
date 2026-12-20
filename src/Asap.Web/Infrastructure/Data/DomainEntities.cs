using System.ComponentModel.DataAnnotations.Schema;
using Clc.Polaris.Api.Models;

namespace Asap.Web.Infrastructure.Data;

public sealed class Organization
{
    public int Id { get; set; }
    public required string DisplayName { get; set; }
    public string? Abbreviation { get; set; }
    public int? OrganizationCodeId { get; set; }
    public int? ParentOrganizationId { get; set; }
    public bool IsActive { get; set; }
    public DateTime? LastSyncedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public static class OrganizationAuthority
{
    public const int SystemOrganizationId = 1;
    public const int LibraryOrganizationCodeId = 2;

    public static bool IsLibrary(int organizationId, int? organizationCodeId) =>
        organizationId > SystemOrganizationId && organizationCodeId == LibraryOrganizationCodeId;

    public static bool IsLibrary(Organization organization) =>
        IsLibrary(organization.Id, organization.OrganizationCodeId);

    public static bool IsActiveLibrary(Organization organization) =>
        IsLibrary(organization) && organization.IsActive;

    public static bool IsActiveScope(Organization organization) =>
        organization.Id == SystemOrganizationId
            ? organization.IsActive
            : IsActiveLibrary(organization);
}

public sealed class StaffUser
{
    public long Id { get; set; }
    public Guid? EntraTenantId { get; set; }
    public Guid? EntraObjectId { get; set; }
    public string? UserPrincipalName { get; set; }
    public string? NormalizedUserPrincipalName { get; set; }
    public string? DisplayName { get; set; }
    public string? NotificationEmail { get; set; }
    public required string Role { get; set; }
    public int OrganizationId { get; set; }
    public bool IsActive { get; set; }
    public bool NewPatronRequestEmailEnabled { get; set; } = true;
    public bool AutomaticAssignmentEmailEnabled { get; set; } = true;
    public bool WeeklyActionSummaryEnabled { get; set; }
    public string? WeeklyActionSummaryEmail { get; set; }
    public bool PurchaseReminderDefault { get; set; }
    public bool AdditionalCopyReminderDefault { get; set; }
    public bool DefaultMineUnclaimedFilter { get; set; }
    public DateTime? LastLoginUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class SystemSettings
{
    public int OrganizationId { get; set; }
    public string? StaffApplicationUrl { get; set; }
    public string? LeapBibUrlPattern { get; set; }
    public string? LeapPatronUrlPattern { get; set; }
    public string? SystemNotEnabledMessage { get; set; }
    public string? MisconfiguredMessage { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class PatronEmbedAllowedOrigin
{
    public long Id { get; set; }
    public int OrganizationId { get; set; }
    public required string Origin { get; set; }
    public required string NormalizedOrigin { get; set; }
    public DateTime CreatedUtc { get; set; }
}

public sealed class PolarisSettings
{
    public int OrganizationId { get; set; }
    public string? Host { get; set; }
    public string? AccessId { get; set; }
    public string? ProtectedApiKey { get; set; }
    public string? StaffDomain { get; set; }
    public string? AdminUser { get; set; }
    public string? ProtectedAdminPassword { get; set; }
    public int? WorkstationId { get; set; }
    public int? SystemPolarisUserId { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class WorkflowSettings
{
    public int OrganizationId { get; set; }
    public int? SuggestionLimit { get; set; }
    public string? SuggestionLimitMessage { get; set; }
    public bool? OutstandingTimeoutEnabled { get; set; }
    public int? OutstandingTimeoutDays { get; set; }
    public bool? OutstandingTimeoutSendEmail { get; set; }
    public long? OutstandingTimeoutRejectionTemplateId { get; set; }
    public bool? HoldPickupTimeoutEnabled { get; set; }
    public int? HoldPickupTimeoutDays { get; set; }
    public bool? PendingHoldTimeoutEnabled { get; set; }
    public int? PendingHoldTimeoutDays { get; set; }
    public bool? AdditionalCopyTimeoutEnabled { get; set; }
    public int? AdditionalCopyTimeoutDays { get; set; }
    public bool? AutoPromote { get; set; }
    // NULL is the installation default. An empty string is an explicit empty selection.
    public string? ExcludedPromotionToms { get; set; }
    public string[] ReadExcludedPromotionToms() =>
        (ExcludedPromotionToms ?? "aeb,ebk") is { Length: > 0 } codes ? codes.Split(',') : [];
    public bool? CommonAuthorsEnabled { get; set; }
    public string? CommonAuthorsLabel { get; set; }
    public string? CommonAuthorsHelp { get; set; }
    public string? CommonAuthorsMessage { get; set; }
    public bool? AllowPatronAutoholdOptOut { get; set; }
    public bool? AllowAnyRegisteredCardLogin { get; set; }
    public bool? PatronCodeEligibilityEnabled { get; set; }
    public string? PatronCodeEligibilityMessage { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class PatronSettings
{
    public int OrganizationId { get; set; }
    public string? PageTitle { get; set; }
    public string? BarcodeLabel { get; set; }
    public string? PinLabel { get; set; }
    public string? LoginPrompt { get; set; }
    public string? LoginNote { get; set; }
    public string? SuggestionFormNote { get; set; }
    public string? NoEmailMessage { get; set; }
    public string? SuccessTitle { get; set; }
    public string? SuccessMessage { get; set; }
    public string? AlreadySubmittedMessage { get; set; }
    public string? EbookMessage { get; set; }
    public string? EaudiobookMessage { get; set; }
    public string? SuggestionStatusLabel { get; set; }
    public string? OutstandingPurchaseStatusLabel { get; set; }
    public string? PendingHoldStatusLabel { get; set; }
    public string? HoldPlacedStatusLabel { get; set; }
    public string? ClosedStatusLabel { get; set; }
    public string? RejectedStatusLabel { get; set; }
    public string? HoldCompletedStatusLabel { get; set; }
    public string? HoldNotPickedUpStatusLabel { get; set; }
    public string? ManualStatusLabel { get; set; }
    public string? SilentStatusLabel { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class EmailSettings
{
    public int OrganizationId { get; set; }
    public string? ProtectedServerToken { get; set; }
    public string? FromAddress { get; set; }
    public string? FromName { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class CommonCreatorSet
{
    public int OrganizationId { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class CommonCreatorTerm
{
    public long Id { get; set; }
    public int OrganizationId { get; set; }
    public required string Value { get; set; }
    public int SortOrder { get; set; }
}

public sealed class PatronCodeEligibilitySet
{
    public int OrganizationId { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class PatronCodeEligibilityMember
{
    public int OrganizationId { get; set; }
    public int PatronCodeId { get; set; }
}

public sealed class PublicationOptionSet
{
    public int OrganizationId { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class PublicationOption
{
    public long Id { get; set; }
    public int OrganizationId { get; set; }
    public required string OptionKey { get; set; }
    public required string Label { get; set; }
    public bool IsEnabled { get; set; }
    public int SortOrder { get; set; }
}

public sealed class ExternalSearchProvider
{
    public long Id { get; set; }
    public int OrganizationId { get; set; }
    public required string ProviderKey { get; set; }
    public bool IsEnabled { get; set; }
    public required string Label { get; set; }
    public required string UrlTemplate { get; set; }
    public int SortOrder { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class ExternalSearchProviderOverride
{
    public int LibraryOrganizationId { get; set; }
    public long ExternalSearchProviderId { get; set; }
    public bool? IsEnabled { get; set; }
    public string? Label { get; set; }
    public string? UrlTemplate { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class PatronCustomField
{
    public long Id { get; set; }
    public int LibraryOrganizationId { get; set; }
    public required string FieldKey { get; set; }
    public required string FieldType { get; set; }
    public required string Label { get; set; }
    public string? HelpText { get; set; }
    public bool IsEnabled { get; set; }
    public int SortOrder { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class PatronCustomFieldOption
{
    public long Id { get; set; }
    public long PatronCustomFieldId { get; set; }
    public required string OptionKey { get; set; }
    public required string Label { get; set; }
    public bool IsEnabled { get; set; }
    public int SortOrder { get; set; }
}

public sealed class Branding
{
    public int OrganizationId { get; set; }
    public byte[]? LogoData { get; set; }
    public string? LogoContentType { get; set; }
    public string? LogoFileName { get; set; }
    public string? LogoAltText { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class MaterialFormat
{
    public long Id { get; set; }
    public int OwnerOrganizationId { get; set; }
    public required string Code { get; set; }
    public required string Label { get; set; }
    public int SortOrder { get; set; }
    public bool IsEnabled { get; set; }
    public string? MessageBehavior { get; set; }
    public string? Message { get; set; }
    public string? TitleMode { get; set; }
    public string? TitleLabel { get; set; }
    public string? AuthorMode { get; set; }
    public string? AuthorLabel { get; set; }
    public string? IdentifierMode { get; set; }
    public string? IdentifierLabel { get; set; }
    public string? PublicationMode { get; set; }
    public string? PublicationLabel { get; set; }
    public DateTime CreatedUtc { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class MaterialFormatOverride
{
    public long Id { get; set; }
    public int LibraryOrganizationId { get; set; }
    public long MaterialFormatId { get; set; }
    public string? Label { get; set; }
    public int? SortOrder { get; set; }
    public bool? IsEnabled { get; set; }
    public string? MessageBehavior { get; set; }
    public string? Message { get; set; }
    public string? TitleMode { get; set; }
    public string? TitleLabel { get; set; }
    public string? AuthorMode { get; set; }
    public string? AuthorLabel { get; set; }
    public string? IdentifierMode { get; set; }
    public string? IdentifierLabel { get; set; }
    public string? PublicationMode { get; set; }
    public string? PublicationLabel { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class MaterialFormatCustomFieldRule
{
    public long Id { get; set; }
    public int LibraryOrganizationId { get; set; }
    public long MaterialFormatId { get; set; }
    public long PatronCustomFieldId { get; set; }
    public required string Mode { get; set; }
    public string? LabelOverride { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class FormatAutoClaimRule
{
    public long Id { get; set; }
    public int LibraryOrganizationId { get; set; }
    public long MaterialFormatId { get; set; }
    public long? StaffUserId { get; set; }
    public bool IsActive { get; set; }
    public DateTime CreatedUtc { get; set; }
    public DateTime? DeactivatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class PatronSession
{
    public long Id { get; set; }
    public byte[] TokenHash { get; set; } = [];
    public required string Barcode { get; set; }
    public int? NativePatronId { get; set; }
    public int? HomeOrganizationId { get; set; }
    public int? ExperienceOrganizationId { get; set; }
    public int EffectiveOrganizationId { get; set; }
    public DateTime CreatedUtc { get; set; }
    public DateTime ExpiresUtc { get; set; }
    public DateTime? RevokedUtc { get; set; }
}

public sealed class QueueProgress
{
    public required string QueueName { get; set; }
    public int ScopeOrganizationId { get; set; }
    public long? CycleMaxId { get; set; }
    public DateTime? LastCreatedUtc { get; set; }
    public long? LastItemId { get; set; }
    public long? LastOutcomeItemId { get; set; }
    public string? LastOutcomeCode { get; set; }
    public DateTime? LastOutcomeUtc { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class TitleRequest
{
    public long Id { get; set; }
    public int LibraryOrganizationId { get; set; }
    public int? PatronOrganizationId { get; set; }
    public int? StaffLibraryOrganizationIdCreatedBy { get; set; }
    public required string Barcode { get; set; }
    public int? PatronIdSnapshot { get; set; }
    public string? Email { get; set; }
    public string? NameFirst { get; set; }
    public string? NameLast { get; set; }
    public int? PatronCodeId { get; set; }
    public string? PatronCodeDescription { get; set; }
    public int? PreferredPickupBranchId { get; set; }
    public string? PreferredPickupBranchName { get; set; }
    public string? LibraryNameSnapshot { get; set; }
    public required string Title { get; set; }
    public string? Author { get; set; }
    public string? Identifier { get; set; }
    public string? Publication { get; set; }
    public DateOnly? ExactPublicationDate { get; set; }
    public string? CustomFieldsJson { get; set; }
    public bool AutoHold { get; set; }
    public long MaterialFormatId { get; set; }
    public required string Status { get; set; }
    public string? CloseReason { get; set; }
    public int? BibId { get; set; }
    public bool BibIdStaffVerified { get; set; }
    public int? AutoVerifiedBibId { get; set; }
    public string? AutoVerifiedIdentifier { get; set; }
    [DatabaseGenerated(DatabaseGeneratedOption.Computed)]
    public bool HasTrustedBib { get; internal set; }
    public string? Notes { get; set; }
    public long? ClaimedByStaffUserId { get; set; }
    public string? ClaimedByDisplayName { get; set; }
    public DateTime? ClaimedAtUtc { get; set; }
    public string? ClaimType { get; set; }
    public long? ClaimRuleId { get; set; }
    public DateTime? LastPromoterCheckUtc { get; set; }
    public string? LastPromoterResult { get; set; }
    public string? IsbnCheckStatus { get; set; }
    public string? IsbnCheckResult { get; set; }
    public int IsbnCheckRetryCount { get; set; }
    public string? IsbnCheckLastErrorCode { get; set; }
    public DateTime? LastCheckedUtc { get; set; }
    // Staff-selected BIB verification leaves the independent identifier check intact.
    internal bool PromotionSupersedesIdentifierCheck => !BibIdStaffVerified && LastPromoterCheckUtc.HasValue &&
        (LastCheckedUtc is null || LastCheckedUtc <= LastPromoterCheckUtc);

    internal void RetireCompletedIdentifierCheck()
    {
        // A blocked promotion match can have a checked timestamp and result without a status.
        if (IsbnCheckStatus is not (IdentifierCheckState.Found or IdentifierCheckState.NotFound) &&
            !(IsbnCheckStatus is null && LastCheckedUtc.HasValue))
        {
            return;
        }
        IsbnCheckStatus = null;
        IsbnCheckResult = null;
        IsbnCheckLastErrorCode = null;
        IsbnCheckRetryCount = 0;
        LastCheckedUtc = null;
    }
    public DateTime CreatedUtc { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class AdditionalCopyRequest
{
    public long Id { get; set; }
    public long? SourceTitleRequestId { get; set; }
    public int LibraryOrganizationId { get; set; }
    public string? LibraryNameSnapshot { get; set; }
    public int BibId { get; set; }
    public required string Title { get; set; }
    public string? Author { get; set; }
    public string? Identifier { get; set; }
    public string? Publication { get; set; }
    public DateOnly? ExactPublicationDate { get; set; }
    public int? TrustedBibId { get; set; }
    public long? MaterialFormatId { get; set; }
    public string? FormatSnapshot { get; set; }
    public required string Status { get; set; }
    public string? Notes { get; set; }
    public long? CreatedByStaffUserId { get; set; }
    public string? CreatedByDisplayName { get; set; }
    public DateTime CreatedUtc { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public long? ClaimedByStaffUserId { get; set; }
    public string? ClaimedByDisplayName { get; set; }
    public DateTime? ClaimedAtUtc { get; set; }
    public string? ClaimType { get; set; }
    public long? ClaimRuleId { get; set; }
    public long? ClosedByStaffUserId { get; set; }
    public string? ClosedByDisplayName { get; set; }
    public DateTime? ClosedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class TitleRequestEvent
{
    public long Id { get; set; }
    public long TitleRequestId { get; set; }
    public required string EventType { get; set; }
    public string? Status { get; set; }
    public string? CloseReason { get; set; }
    public required string ActorType { get; set; }
    public long? StaffUserId { get; set; }
    public string? ActorName { get; set; }
    public string? Message { get; set; }
    public string? MetadataJson { get; set; }
    public DateTime CreatedUtc { get; set; }
}

public sealed class WorkflowTag
{
    public long Id { get; set; }
    public required string Code { get; set; }
    public required string Label { get; set; }
    public int SortOrder { get; set; }
}

public sealed class TitleRequestWorkflowTag
{
    public long TitleRequestId { get; set; }
    public long WorkflowTagId { get; set; }
}

public sealed class EmailTemplate
{
    public long Id { get; set; }
    public int OrganizationId { get; set; }
    public required string TemplateKey { get; set; }
    public long? SourceTemplateId { get; set; }
    public string? DisplayName { get; set; }
    public string? SubjectTemplate { get; set; }
    public string? BodyTemplate { get; set; }
    public bool IsHidden { get; set; }
    public bool IsCustom { get; set; }
    public int SortOrder { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class EmailOutbox
{
    public long Id { get; set; }
    public int OrganizationId { get; set; }
    public string? BusinessKey { get; set; }
    public long? TitleRequestId { get; set; }
    public string? MessageKind { get; set; }
    public required string DeliveryClass { get; set; }
    public long? RecipientStaffUserId { get; set; }
    public string? RecipientAuthenticationEmail { get; set; }
    public int? AuthorizationOrganizationId { get; set; }
    public string? RecipientAddressKind { get; set; }
    public long? TestRequestedByStaffUserId { get; set; }
    public string? TestConfigurationVersion { get; set; }
    public string? IntendedDeliveryMode { get; set; }
    public string? AttemptDeliveryMode { get; set; }
    public string? ToAddress { get; set; }
    public string? FromAddress { get; set; }
    public string? FromName { get; set; }
    public string? Subject { get; set; }
    public string? BodyText { get; set; }
    public string? BodyHtml { get; set; }
    public required string Status { get; set; }
    public string? SuppressionReason { get; set; }
    public int AttemptCount { get; set; }
    public DateTime? NextAttemptUtc { get; set; }
    public DateTime? LastAttemptUtc { get; set; }
    public DateTime? SendingStartedUtc { get; set; }
    public Guid? LeaseId { get; set; }
    public DateTime? LeaseExpiresUtc { get; set; }
    public string? LastErrorCode { get; set; }
    public string? LastErrorDetail { get; set; }
    public string? ProviderMessageId { get; set; }
    public DateTime CreatedUtc { get; set; }
    public DateTime? SentUtc { get; set; }
    public DateTime? SuppressedUtc { get; set; }
    public byte[] RowVersion { get; set; } = [];
}

public sealed class EmailDeliveryEvent
{
    public long Id { get; set; }
    public long? EmailOutboxId { get; set; }
    public EmailOutbox? Outbox { get; set; }
    public string? ProviderMessageId { get; set; }
    public string? ProviderEventId { get; set; }
    public required string EventType { get; set; }
    public DateTime ReceivedUtc { get; set; }
    public string? MetadataJson { get; set; }
    public string? LocalEventKey { get; set; }
    public string? ReasonCode { get; set; }
    public string? DeliveryMode { get; set; }
    public string? TimestampKind { get; set; }
}

public sealed class DeletedRequestAudit
{
    public long Id { get; set; }
    public required string RequestType { get; set; }
    public required string OriginalRequestKey { get; set; }
    public int LibraryOrganizationId { get; set; }
    public string? Title { get; set; }
    public string? Author { get; set; }
    public string? Identifier { get; set; }
    public int? BibId { get; set; }
    public string? Status { get; set; }
    public string? CloseReason { get; set; }
    public string? MaskedBarcode { get; set; }
    public DateTime? CreatedUtc { get; set; }
    public DateTime DeletedUtc { get; set; }
    public long? DeletedByStaffUserId { get; set; }
    public string? DeletedByDisplayName { get; set; }
}

public sealed class AdministrativeAudit
{
    public long Id { get; set; }
    public long? ActorStaffUserId { get; set; }
    public string? ActorName { get; set; }
    public int? OrganizationId { get; set; }
    public required string Action { get; set; }
    public string? TargetType { get; set; }
    public string? TargetId { get; set; }
    public string? DetailsJson { get; set; }
    public DateTime CreatedUtc { get; set; }
}

public sealed class HoldPlacementOperation
{
    public long Id { get; set; }
    public long TitleRequestId { get; set; }
    public required string PatronBarcodeSnapshot { get; set; }
    public int? PatronIdSnapshot { get; set; }
    public int BibIdSnapshot { get; set; }
    public int? PickupBranchIdSnapshot { get; set; }
    public int? RequestingOrganizationIdSnapshot { get; set; }
    public int? WorkstationIdSnapshot { get; set; }
    public int? PolarisUserIdSnapshot { get; set; }
    public int AttemptNumber { get; set; }
    public required string State { get; set; }
    public required string Phase { get; set; }
    public Guid? OwnerToken { get; set; }
    public long ExecutionEpoch { get; set; }
    public DateTime? LeaseExpiresUtc { get; set; }
    public DateTime RequestStartedUtc { get; set; }
    public DateTime? CreateStartedUtc { get; set; }
    public DateTime? CreateResponseObservedUtc { get; set; }
    public DateTime? ReplyStartedUtc { get; set; }
    public DateTime? ReplyResponseObservedUtc { get; set; }
    public DateTime? CompletedUtc { get; set; }
    public Guid? PolarisRequestGuid { get; set; }
    public int? PolarisHoldId { get; set; }
    public string? TxnGroupQualifier { get; set; }
    public string? TxnQualifier { get; set; }
    public HoldRequestReplyAnswer? ReplyAnswer { get; set; }
    public HoldRequestReplyState? ReplyState { get; set; }
    public int? ProviderStatusType { get; set; }
    public int? ProviderStatusValue { get; set; }
    public string? ResultCode { get; set; }
    public string? OutcomeEvidenceKind { get; set; }
    public int RecoveryAttemptCount { get; set; }
    public DateTime? LastRecoveryUtc { get; set; }
    public string? LastErrorCode { get; set; }
    public string? DetailJson { get; set; }
    public byte[] RowVersion { get; set; } = [];
}
