using System.Data;
using System.Globalization;
using System.Text.Json;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Email;

public sealed record EmailOperationsQuery(
    LibraryScope Scope, string? Search = null, string? Status = null, string? Type = null,
    DateTimeOffset? FromUtc = null, DateTimeOffset? BeforeUtc = null,
    string Sort = "newest", int Page = 1, int PageSize = 25, string? Reference = null, bool PrivateSearch = false);

public sealed record EmailOperationFilterOption(string Value, string Label);
public sealed record EmailOperationLibraryOption(int Id, string Name);
public sealed record EmailOperationsPage(
    IReadOnlyList<EmailOperationItem> Items, long Count, int Page, int PageSize, string Scope,
    IReadOnlyList<EmailOperationLibraryOption> Libraries, bool LibrariesTruncated,
    IReadOnlyList<EmailOperationFilterOption> Types);

public sealed partial class EmailOperationsService
{
    private static readonly EmailOperationFilterOption[] HistoryTypes =
    [
        new("business_event", "Business event"),
        new("staff_authorization_sensitive", "Staff notification"),
        new("operational_test", "Operational test")
    ];

    // These are application-owned codes, never provider text. Unknown historical
    // values remain private and cannot affect search results or matching counts.
    private static readonly IReadOnlyDictionary<string, string> HistoryDetails = LoadHistoryDetails();

    private static Dictionary<string, string> LoadHistoryDetails()
    {
        using var resource = typeof(EmailOperationsService).Assembly.GetManifestResourceStream("Asap.EmailHistoryDetails.json")
            ?? throw new InvalidOperationException("Missing email history detail labels.");
        return JsonSerializer.Deserialize<Dictionary<string, string>>(resource)
            ?? throw new InvalidOperationException("Empty email history detail labels.");
    }

    public Task<EmailOperationResult> ListAsync(
        CurrentStaff actor, EmailOperationsQuery input, CancellationToken cancellationToken) =>
        HistoryAsync(actor, input, false, cancellationToken);

    public Task<EmailOperationResult> DetailAsync(
        CurrentStaff actor, LibraryScope scope, string id, CancellationToken cancellationToken) =>
        HistoryAsync(actor, new EmailOperationsQuery(scope, Reference: id), true, cancellationToken);

    private async Task<EmailOperationResult> HistoryAsync(
        CurrentStaff actor, EmailOperationsQuery input, bool detail, CancellationToken cancellationToken)
    {
        try
        {
            return await ReadHistoryAsync(actor, input, detail, cancellationToken);
        }
        catch (SqlException exception) when (cancellationToken.IsCancellationRequested && exception.Errors.Count > 0 &&
            exception.Errors.Cast<SqlError>().All(error => error.Number == 0 && error.Class == 11 && error.State == 0))
        {
            // SqlClient can report an interrupted blocked read with this error
            // tuple. Preserve unrelated SQL failures even if the caller cancels.
            throw new OperationCanceledException("Email history read was cancelled.", exception, cancellationToken);
        }
    }

    private async Task<EmailOperationResult> ReadHistoryAsync(
        CurrentStaff actor, EmailOperationsQuery input, bool detail, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!CanOperate(actor) || actor.Role != StaffRole.SuperAdmin &&
            (input.Scope.Kind != LibraryScopeKind.Library || input.Scope.OrganizationId != actor.OrganizationId))
        {
            return new EmailOperationResult("staff_scope_forbidden");
        }

        var search = input.Search?.Trim();
        var reference = 0L;
        if (search?.Length > (input.PrivateSearch ? 320 : 200) || input.Status is { Length: > 0 } &&
            input.Status is not ("pending" or "sending" or "sent" or "failed" or "suppressed") ||
            input.Type is { Length: > 0 } && !HistoryTypes.Any(item => item.Value == input.Type) ||
            input.Sort is not ("newest" or "oldest") || input.Page < 1 || input.PageSize is < 1 or > 100 ||
            (long)(input.Page - 1) * input.PageSize > int.MaxValue || input.FromUtc >= input.BeforeUtc ||
            input.Reference is not null && (!long.TryParse(input.Reference, NumberStyles.None, CultureInfo.InvariantCulture, out reference) ||
                reference <= 0 || reference.ToString(CultureInfo.InvariantCulture) != input.Reference))
        {
            return new EmailOperationResult("email_query_invalid");
        }

        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.Serializable, cancellationToken);
        var targetOrganizationId = input.Scope.OrganizationId ?? actor.OrganizationId;
        var lockedIds = new[] { LibraryScope.SystemOrganizationId, actor.OrganizationId, targetOrganizationId }.ToHashSet();
        if (!await StaffEligibilityService.LockOrganizationsAsync(context, lockedIds, cancellationToken))
        {
            return new EmailOperationResult("organization_not_found");
        }
        var target = context.Organizations.Local.Single(item => item.Id == targetOrganizationId);
        if (targetOrganizationId != LibraryScope.SystemOrganizationId && !OrganizationAuthority.IsLibrary(target))
        {
            return new EmailOperationResult("organization_not_found");
        }
        var locked = await staffEligibility.RevalidateLockedAsync(context, actor, targetOrganizationId,
            StaffRoleRequirement.Admin, requireActorParticipation: true, lockedIds, cancellationToken);
        if (locked.Outcome != StaffEligibilityOutcome.Allowed)
        {
            return new EmailOperationResult(locked.Code);
        }
        // A stale global ticket must not select a wider query or option set after
        // an otherwise valid demotion/rebinding to the requested library.
        if (locked.Staff!.Role != actor.Role || locked.Staff.OrganizationId != actor.OrganizationId)
        {
            return new EmailOperationResult("staff_session_invalid");
        }

        var query = context.EmailOutbox.AsNoTracking().Where(item => context.Organizations.Any(organization =>
            organization.Id == item.OrganizationId && (organization.Id == LibraryScope.SystemOrganizationId ||
                organization.OrganizationCodeId == OrganizationAuthority.LibraryOrganizationCodeId)));
        if (input.Scope.OrganizationId is { } organizationId)
        {
            query = query.Where(item => item.OrganizationId == organizationId);
        }
        if (input.Reference is not null)
        {
            query = query.Where(item => item.Id == reference);
        }
        if (!string.IsNullOrEmpty(input.Status))
        {
            query = query.Where(item => item.Status == input.Status);
        }
        if (!string.IsNullOrEmpty(input.Type))
        {
            query = query.Where(item => item.DeliveryClass == input.Type);
        }
        if (input.FromUtc is { } from)
        {
            query = query.Where(item => item.CreatedUtc >= from.UtcDateTime);
        }
        if (input.BeforeUtc is { } before)
        {
            query = query.Where(item => item.CreatedUtc < before.UtcDateTime);
        }

        // Match Activity's own-recipient, super-admin and local directory authority.
        // A business event can also be an old staff message without a trustworthy
        // recipient. Only positively identified patron messages bypass that check.
        var recipients = context.StaffUsers.Where(user => user.Id == actor.Id || actor.Role == StaffRole.SuperAdmin ||
            user.OrganizationId == actor.OrganizationId && user.Role != StaffRole.SuperAdmin);
        var requestKinds = RequestEmailEvidence.MessageKinds.Keys.ToArray();
        var history = from row in query
                      join org in context.Organizations on row.OrganizationId equals org.Id
                      let recipient = row.DeliveryClass == "operational_test" ? row.TestRequestedByStaffUserId : row.RecipientStaffUserId
                      let weekly = row.RecipientAddressKind != null && row.RecipientAddressKind.StartsWith("weekly_summary")
                      let authorized = row.DeliveryClass == "business_event"
                          ? row.MessageKind != null && PatronKinds.Contains(row.MessageKind)
                          : recipient != null && recipients.Any(user => user.Id == recipient)
                      let requestId = !weekly && row.TitleRequestId != null && row.MessageKind != null &&
                          requestKinds.Contains(row.MessageKind) && org.Id > LibraryScope.SystemOrganizationId &&
                          context.TitleRequests.Any(title => title.Id == row.TitleRequestId && title.LibraryOrganizationId == org.Id)
                          ? row.TitleRequestId : null
                      select new { Row = row, Organization = org, Authorized = authorized, RequestId = requestId, Weekly = weekly };

        if (!string.IsNullOrEmpty(search))
        {
            if (input.PrivateSearch && search.Contains('@'))
            {
                // Validate historical keys before admitting any address match to
                // results or counts. Unrecognized and legacy staff keys stay private.
                var matching = history.Where(item => item.Row.ToAddress != null &&
                    EF.Functions.Collate(item.Row.ToAddress, "Latin1_General_100_CI_AS") == search);
                var legacy = await matching.Where(item => item.Row.MessageKind == null && item.Row.DeliveryClass == "business_event" &&
                        item.Row.BusinessKey != null)
                    .Select(item => new { item.Row.Id, item.Row.BusinessKey }).ToListAsync(cancellationToken);
                var verified = legacy.Where(item => IsLegacyPatron(item.BusinessKey)).Select(item => item.Id).ToArray();
                history = matching.Where(item => item.Authorized || verified.Contains(item.Row.Id));
            }
            else
            {
                var number = search.StartsWith('#') ? search[1..] : search;
                var canonical = long.TryParse(number, NumberStyles.None, CultureInfo.InvariantCulture, out var id) &&
                    id > 0 && id.ToString(CultureInfo.InvariantCulture) == number;
                var searchId = canonical && number == search ? id : 0;
                var requestId = canonical && input.PrivateSearch ? id : 0;
                var legacyMatches = requestId > 0
                    ? await MatchingLegacyOperationsAsync(context, query, requestId, cancellationToken) : [];
                var matchingTypes = HistoryTypes.Where(item => item.Value.Contains(search, StringComparison.OrdinalIgnoreCase) ||
                    item.Label.Contains(search, StringComparison.OrdinalIgnoreCase)).Select(item => item.Value).ToArray();
                var matchingCodes = HistoryDetails.Where(item => item.Key.Contains(search, StringComparison.OrdinalIgnoreCase) ||
                    item.Value.Contains(search, StringComparison.OrdinalIgnoreCase)).Select(item => item.Key).ToArray();
                history = history.Where(item => item.Row.Id == searchId || item.RequestId == requestId || legacyMatches.Contains(item.Row.Id) ||
                    matchingTypes.Contains(item.Row.DeliveryClass) ||
                    item.Row.LastErrorCode != null && matchingCodes.Contains(EF.Functions.Collate(item.Row.LastErrorCode, "Latin1_General_100_BIN2")) ||
                    item.Row.SuppressionReason != null && matchingCodes.Contains(EF.Functions.Collate(item.Row.SuppressionReason, "Latin1_General_100_BIN2")));
            }
        }
        var count = detail ? 1 : await history.LongCountAsync(cancellationToken);
        var lastPage = count == 0 ? 1 : (count - 1) / input.PageSize + 1;
        var page = (int)Math.Min(input.Page, lastPage);
        var ordered = input.Sort == "oldest"
            ? history.OrderBy(item => item.Row.CreatedUtc).ThenBy(item => item.Row.Id)
            : history.OrderByDescending(item => item.Row.CreatedUtc).ThenByDescending(item => item.Row.Id);
        var rows = await ordered.Skip((page - 1) * input.PageSize).Take(input.PageSize)
            .Select(item => new
            {
                item.Row.Id, item.Row.OrganizationId, item.Row.Status, item.Row.DeliveryClass, item.Row.RecipientAddressKind,
                item.Organization.DisplayName, OrganizationIsActive = item.Organization.IsActive, OrganizationVersion = item.Organization.RowVersion,
                item.Row.AttemptCount, item.Row.LastErrorCode, item.Row.SuppressionReason, item.Row.CreatedUtc, item.Row.SentUtc,
                item.Row.RowVersion, item.Row.ProviderMessageId, item.Row.AttemptDeliveryMode,
                item.Row.SendingStartedUtc, item.Row.LeaseId, item.Row.LeaseExpiresUtc, item.Row.NextAttemptUtc,
                item.Authorized, Address = item.Authorized ? item.Row.ToAddress : null, item.Row.MessageKind, item.RequestId, item.Weekly,
                LegacyKey = !item.Weekly && item.Row.MessageKind == null && item.Row.DeliveryClass != "operational_test" ? item.Row.BusinessKey : null
            }).ToListAsync(cancellationToken);
        var legacyIds = rows.Where(item => item.DeliveryClass == "business_event" && IsLegacyPatron(item.LegacyKey))
            .Select(item => item.Id).ToArray();
        var addresses = legacyIds.Length == 0 ? new Dictionary<long, string?>() :
            await query.Where(item => legacyIds.Contains(item.Id)).Select(item => new { item.Id, item.ToAddress })
                .ToDictionaryAsync(item => item.Id, item => item.ToAddress, cancellationToken);
        var legacyLinks = await LegacyLinksAsync(context, rows.Where(item => item.LegacyKey != null)
            .Select(item => new LegacyRow(item.Id, item.OrganizationId, item.LegacyKey)).ToArray(), cancellationToken);
        var items = rows.Select(item => new EmailOperationItem(
            item.Id.ToString(CultureInfo.InvariantCulture), item.OrganizationId, item.Status, item.DeliveryClass,
            item.RecipientAddressKind, item.AttemptCount, SafeHistoryCode(item.LastErrorCode), SafeHistoryCode(item.SuppressionReason),
            DateTime.SpecifyKind(item.CreatedUtc, DateTimeKind.Utc), AsUtc(item.SentUtc),
            StaffVersion.Encode(item.RowVersion), StaffVersion.Encode(item.OrganizationVersion),
            item.OrganizationIsActive && IsCertifiedForRetry(item.Status, item.LastErrorCode, item.ProviderMessageId, item.SendingStartedUtc,
                item.LeaseId, item.LeaseExpiresUtc, item.NextAttemptUtc),
            HistoryDeliveryMode(item.AttemptDeliveryMode, item.ProviderMessageId),
            HistoryTypes.Single(type => type.Value == item.DeliveryClass).Label,
            HistoryDetailLabel(item.LastErrorCode, item.SuppressionReason),
            SearchableDetailLabels(item.LastErrorCode, item.SuppressionReason),
            item.OrganizationId == LibraryScope.SystemOrganizationId ? "System" : item.DisplayName,
            NotificationLabel(item.MessageKind, item.LegacyKey, item.DeliveryClass, item.Weekly, item.RecipientAddressKind),
            item.Address ?? addresses.GetValueOrDefault(item.Id), !item.Authorized && !addresses.ContainsKey(item.Id),
            item.RequestId?.ToString(CultureInfo.InvariantCulture) ?? legacyLinks.GetValueOrDefault(item.Id))).ToArray();
        if (detail)
        {
            if (items.Length == 0)
            {
                return new EmailOperationResult("not_found");
            }
            var message = await ReadMessageAsync(context, query, items.Single(), reference, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return new EmailOperationResult("ok", message);
        }
        var libraries = await context.Organizations.AsNoTracking()
            .Where(item => item.Id > LibraryScope.SystemOrganizationId &&
                item.OrganizationCodeId == OrganizationAuthority.LibraryOrganizationCodeId &&
                (actor.Role == StaffRole.SuperAdmin || item.Id == actor.OrganizationId))
            .OrderBy(item => item.Id != input.Scope.OrganizationId).ThenBy(item => item.DisplayName).ThenBy(item => item.Id)
            .Select(item => new EmailOperationLibraryOption(item.Id, item.DisplayName)).Take(501).ToListAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return new EmailOperationResult("ok", new EmailOperationsPage(items,
            count, page, input.PageSize, input.Scope.ToTransportValue(), libraries.Take(500).ToArray(), libraries.Count > 500, HistoryTypes));
    }

    private static readonly string[] PatronKinds = ["confirmation", "purchase_approved", "already_owned", "rejection", "hold_placed", "timeout"];

    private static bool IsLegacyPatron(string? key) =>
        RequestEmailEvidence.ParseLegacyKey(key) is { } identity && PatronKinds.Contains(identity.MessageKind);

    private static string NotificationLabel(string? kind, string? key, string category, bool weekly, string? addressKind)
    {
        if (weekly)
        {
            return "Weekly action summary";
        }
        kind ??= RequestEmailEvidence.ParseLegacyKey(key)?.MessageKind;
        if (kind is "automatic_assignment" or "new_patron_request" || addressKind is "automatic_assignment" or "new_request")
        {
            // The initial assignment and subscription can share a business-key prefix.
            // Only older subscription notices can lack a typed message kind.
            kind = (category, kind, addressKind) switch
            {
                ("staff_authorization_sensitive", "automatic_assignment", "automatic_assignment") => "automatic_assignment",
                ("staff_authorization_sensitive", "new_patron_request" or null, "new_request") => "new_patron_request",
                _ => null
            };
        }
        return kind is not null && RequestEmailEvidence.MessageKinds.TryGetValue(kind, out var label)
            ? label : HistoryTypes.Single(type => type.Value == category).Label;
    }

    private sealed record LegacyRow(long Id, int OrganizationId, string? Key);

    private static async Task<long[]> MatchingLegacyOperationsAsync(AsapDbContext context, IQueryable<EmailOutbox> query,
        long requestId, CancellationToken cancellationToken)
    {
        var library = await context.TitleRequests.Where(title => title.Id == requestId &&
                title.LibraryOrganizationId > LibraryScope.SystemOrganizationId &&
                query.Any(item => item.OrganizationId == title.LibraryOrganizationId))
            .Select(title => (int?)title.LibraryOrganizationId).SingleOrDefaultAsync(cancellationToken);
        if (library is null)
        {
            return [];
        }
        var suffix = ":" + requestId.ToString(CultureInfo.InvariantCulture);
        var segment = suffix + ":";
        var copies = await context.AdditionalCopyRequests.Where(copy => copy.SourceTitleRequestId == requestId &&
            copy.LibraryOrganizationId == library).Select(copy => copy.Id).ToArrayAsync(cancellationToken);
        var reminders = copies.Select(id => $"additional-copy-reminder:{id}").ToArray();
        var assignments = copies.Select(id => $"additional-copy-assignment:{id}:").ToArray();
        var candidates = await query.Where(item => item.OrganizationId == library && item.DeliveryClass != "operational_test" && item.MessageKind == null &&
                (item.RecipientAddressKind == null || !item.RecipientAddressKind.StartsWith("weekly_summary")) &&
                item.BusinessKey != null && (item.BusinessKey.EndsWith(suffix) || item.BusinessKey.Contains(segment) ||
                    reminders.Contains(item.BusinessKey) || assignments.Any(prefix => item.BusinessKey.StartsWith(prefix))))
            .Select(item => new { item.Id, item.BusinessKey }).ToArrayAsync(cancellationToken);
        return candidates.Where(item => RequestEmailEvidence.ParseLegacyKey(item.BusinessKey) is { } identity &&
            (identity.IsCopy ? copies.Contains(identity.Id) : identity.Id == requestId)).Select(item => item.Id).ToArray();
    }

    private static async Task<Dictionary<long, string>> LegacyLinksAsync(AsapDbContext context, LegacyRow[] candidates,
        CancellationToken cancellationToken)
    {
        // A copy ID alone is not a request ID. Verify both its explicit source
        // and the handling library, including for apparently well-formed old keys.
        var parsed = candidates.Select(item => (Row: item, Key: RequestEmailEvidence.ParseLegacyKey(item.Key)))
            .Where(item => item.Key != null && item.Row.OrganizationId > LibraryScope.SystemOrganizationId).ToArray();
        var scopes = parsed.Select(item => item.Row.OrganizationId).Distinct().ToArray();
        var copyIds = parsed.Where(item => item.Key!.IsCopy).Select(item => item.Key!.Id).ToArray();
        var copies = copyIds.Length == 0 ? [] : await context.AdditionalCopyRequests
            .Where(copy => copyIds.Contains(copy.Id) && scopes.Contains(copy.LibraryOrganizationId) && copy.SourceTitleRequestId != null)
            .Select(copy => new { copy.Id, copy.LibraryOrganizationId, copy.SourceTitleRequestId }).ToListAsync(cancellationToken);
        var targets = parsed.Select(item => new
        {
            item.Row,
            Id = item.Key!.IsCopy
                ? copies.FirstOrDefault(copy => copy.Id == item.Key.Id && copy.LibraryOrganizationId == item.Row.OrganizationId)?.SourceTitleRequestId
                : item.Key.Id
        }).Where(item => item.Id.HasValue).ToArray();
        var ids = targets.Select(item => item.Id!.Value).ToArray();
        if (ids.Length == 0)
        {
            return [];
        }
        var libraries = await context.TitleRequests.Where(request => ids.Contains(request.Id) && scopes.Contains(request.LibraryOrganizationId))
            .Select(request => new { request.Id, request.LibraryOrganizationId })
            .ToDictionaryAsync(request => request.Id, request => request.LibraryOrganizationId, cancellationToken);
        return targets.Where(item => libraries.GetValueOrDefault(item.Id!.Value) == item.Row.OrganizationId)
            .ToDictionary(item => item.Row.Id, item => item.Id!.Value.ToString(CultureInfo.InvariantCulture));
    }

    private static DateTime? AsUtc(DateTime? value) =>
        value.HasValue ? DateTime.SpecifyKind(value.Value, DateTimeKind.Utc) : null;

    private static async Task<object> ReadMessageAsync(AsapDbContext context, IQueryable<EmailOutbox> query,
        EmailOperationItem operation, long id, CancellationToken cancellationToken)
    {
        var visible = !operation.RecipientRestricted;
        var message = await query.Select(item => new
        {
            item.FromAddress, item.FromName, item.LastAttemptUtc, item.NextAttemptUtc, item.SuppressedUtc, item.ProviderMessageId,
            Subject = visible ? item.Subject : null, Preview = visible ? item.BodyText ?? item.BodyHtml : null
        }).SingleAsync(cancellationToken);
        var events = await context.EmailDeliveryEvents.Where(item => item.EmailOutboxId == id)
            .Select(item => new { item.LocalEventKey, item.EventType, item.ProviderMessageId, item.ReceivedUtc,
                item.ProviderEventId, item.DeliveryMode }).ToArrayAsync(cancellationToken);
        var provider = message.ProviderMessageId;
        var delivery = operation.Status == "sent" && operation.DeliveryMode == "postmark" &&
            !string.IsNullOrWhiteSpace(provider) && !provider.StartsWith("file:", StringComparison.OrdinalIgnoreCase)
            ? events.Where(item => item.EventType == "delivered" && !string.IsNullOrWhiteSpace(item.ProviderEventId) &&
                item.ProviderMessageId == provider && item.DeliveryMode is null or "postmark")
                .Min(item => (DateTime?)item.ReceivedUtc) : null;
        return new
        {
            operation, message.FromAddress, message.FromName, message.Subject, message.Preview,
            lastAttemptUtc = AsUtc(message.LastAttemptUtc), nextAttemptUtc = operation.Status == "pending" ? AsUtc(message.NextAttemptUtc) : null,
            suppressedUtc = AsUtc(message.SuppressedUtc), deliveredUtc = AsUtc(delivery),
            providerMessageId = provider?.All(ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_' or ':' or '.') == true ? provider : null,
            incompleteHistory = !events.Any(item => item.LocalEventKey == "initial") ||
                events.Any(item => item.LocalEventKey == "recorded-summary") ||
                operation.AttemptCount > events.Count(item => item.LocalEventKey != null && item.EventType == "claimed")
        };
    }

    private static string? SafeHistoryCode(string? code)
    {
        // SQL string equality pads trailing spaces, even with binary collation.
        var canonical = code?.TrimEnd(' ');
        return canonical is not null && HistoryDetails.ContainsKey(canonical) ? canonical : null;
    }

    private static string[] SearchableDetailLabels(string? error, string? suppression) =>
        new[] { SafeHistoryCode(error), SafeHistoryCode(suppression) }.Where(code => code is not null)
            .Select(code => HistoryDetails[code!]).Distinct().ToArray();

    internal static string? HistoryDetailLabel(string? error, string? suppression)
    {
        var labels = SearchableDetailLabels(error, suppression);
        return labels.Length > 0 ? string.Join("; ", labels) :
            error is not null || suppression is not null ? "Recorded detail unavailable" : null;
    }

    private static string HistoryDeliveryMode(string? mode, string? providerMessageId) => mode switch
    {
        "postmark" or "file" or "postmark_sandbox" or "non_delivery" => mode,
        null when providerMessageId?.StartsWith("file:", StringComparison.Ordinal) == true => "file",
        _ => "unknown"
    };
}
