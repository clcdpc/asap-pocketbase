using System.Data;
using System.Text.Json;
using System.Text.Json.Serialization;
using Asap.Web.Infrastructure.Configuration;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;

namespace Asap.Web.Features.Staff;

public sealed record StaffCreateInput(
    string? Email,
    string? Role,
    int? OrganizationId);

public sealed record StaffMetadataInput(
    [property: JsonRequired] string? Version,
    [property: JsonRequired] string? Email,
    [property: JsonRequired] string? DisplayName,
    [property: JsonRequired] string? NotificationEmail);

public sealed record StaffRoleInput(string? Version, string? Role, int? OrganizationId);
public sealed record StaffDeactivateInput(string? Version);
public sealed record StaffUpdateInput(
    [property: JsonRequired] string? Version,
    [property: JsonRequired] string? Email,
    [property: JsonRequired] string? DisplayName,
    [property: JsonRequired] string? Role,
    [property: JsonRequired] int? OrganizationId);

public sealed record StaffLifecycleResult(
    string Code,
    StaffUser? User = null,
    int RulesDeactivated = 0,
    int OpenTitleClaimsCleared = 0,
    int OpenAdditionalCopyClaimsCleared = 0);
public sealed record StaffAssignmentCandidate(long Id, string DisplayName);

public sealed class StaffLifecycleService(
    IDbContextFactory<AsapDbContext> contextFactory,
    StaffEligibilityService staffEligibility,
    TimeProvider timeProvider)
{

    public async Task<IReadOnlyList<StaffUser>> ListAsync(
        CurrentStaff actor,
        int? organizationId,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var query = context.StaffUsers.AsNoTracking();
        if (actor.Role != StaffRole.SuperAdmin)
        {
            query = query.Where(item => item.OrganizationId == actor.OrganizationId && item.Role != StaffRole.SuperAdmin);
        }
        else if (organizationId.HasValue)
        {
            query = query.Where(item => item.OrganizationId == organizationId.Value);
        }

        return await (from staff in query
                      join organization in context.Organizations.AsNoTracking()
                          on staff.OrganizationId equals organization.Id
                      where (staff.Role == StaffRole.SuperAdmin && organization.Id == LibraryScope.SystemOrganizationId) ||
                            (staff.Role != StaffRole.SuperAdmin && organization.Id > LibraryScope.SystemOrganizationId &&
                             organization.OrganizationCodeId == OrganizationAuthority.LibraryOrganizationCodeId)
                      select staff)
            .OrderBy(item => item.DisplayName)
            .ThenBy(item => item.UserPrincipalName)
            .ThenBy(item => item.Id)
            .ToListAsync(cancellationToken);
    }

    public async Task<IReadOnlyList<StaffAssignmentCandidate>> ListAssignmentCandidatesAsync(
        int libraryOrganizationId,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var libraryIsActive = await context.Organizations.AsNoTracking().AnyAsync(
            item => item.Id == libraryOrganizationId && item.Id > LibraryScope.SystemOrganizationId &&
                    item.OrganizationCodeId == OrganizationAuthority.LibraryOrganizationCodeId && item.IsActive,
            cancellationToken);
        if (!libraryIsActive)
        {
            return [];
        }

        var rows = await (from staff in context.StaffUsers.AsNoTracking()
                          join owner in context.Organizations.AsNoTracking()
                              on staff.OrganizationId equals owner.Id
                          where staff.IsActive &&
                              ((owner.Id == LibraryScope.SystemOrganizationId && staff.Role == StaffRole.SuperAdmin && owner.IsActive) ||
                               (owner.Id > LibraryScope.SystemOrganizationId &&
                                owner.OrganizationCodeId == OrganizationAuthority.LibraryOrganizationCodeId &&
                                owner.IsActive && staff.Role != StaffRole.SuperAdmin)) &&
                              (staff.OrganizationId == libraryOrganizationId ||
                               staff.OrganizationId == LibraryScope.SystemOrganizationId)
                          select staff)
            .OrderBy(item => item.DisplayName)
            .ThenBy(item => item.UserPrincipalName)
            .ThenBy(item => item.Id)
            .ToListAsync(cancellationToken);

        return rows.Where(item => StaffEligibilityService.IsAssignmentEligible(item, libraryOrganizationId))
            .Select(item => new StaffAssignmentCandidate(
                item.Id,
                item.DisplayName ?? item.UserPrincipalName ?? $"Staff {item.Id}"))
            .ToArray();
    }

    public async Task<StaffLifecycleResult> CreateAsync(
        CurrentStaff actor,
        StaffCreateInput input,
        CancellationToken cancellationToken)
    {
        if (!StaffEmail.TryNormalizeAuthenticationEmail(
                input.Email,
                out var email,
                out var normalizedEmail) ||
            !TryNormalizeRoleOrganization(input.Role, input.OrganizationId, out var role, out var organizationId) ||
            email is null || normalizedEmail is null || email.Length > 320)
        {
            return new StaffLifecycleResult("invalid_staff_user");
        }

        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken);
        if (!await AcquireLifecycleLockAsync(context, cancellationToken))
        {
            return new StaffLifecycleResult("staff_invariant_busy");
        }

        var actorSnapshot = await context.StaffUsers.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == actor.Id, cancellationToken);
        if (actorSnapshot is null)
        {
            return new StaffLifecycleResult("staff_session_invalid");
        }

        var existingSnapshot = await context.StaffUsers.AsNoTracking().SingleOrDefaultAsync(
            item => item.NormalizedUserPrincipalName == normalizedEmail, cancellationToken);
        var organizationIds = new[] { actorSnapshot.OrganizationId, organizationId, existingSnapshot?.OrganizationId ?? organizationId }
            .Distinct().Order().ToArray();
        var organizations = new Dictionary<int, Organization>();
        foreach (var id in organizationIds)
        {
            var organization = await LockOrganizationAsync(context, id, cancellationToken);
            if (organization is null)
            {
                return new StaffLifecycleResult("organization_not_found");
            }
            organizations[id] = organization;
        }

        var locked = new Dictionary<long, StaffUser>();
        foreach (var id in new[] { actor.Id, existingSnapshot?.Id ?? actor.Id }.Distinct().Order())
        {
            var row = await LockStaffAsync(context, id, cancellationToken);
            if (row is null)
            {
                return new StaffLifecycleResult("staff_session_invalid");
            }

            locked[id] = row;
        }
        var lockedActor = locked[actor.Id];
        if (role != StaffRole.SuperAdmin && !OrganizationAuthority.IsLibrary(organizations[organizationId]))
        {
            return new StaffLifecycleResult("organization_not_library");
        }
        if (!CanManage(
                actor,
                lockedActor,
                organizations.GetValueOrDefault(lockedActor?.OrganizationId ?? 0),
                organizationId,
                role,
                organizations.GetValueOrDefault(organizationId)))
        {
            return new StaffLifecycleResult("staff_scope_forbidden");
        }
        if (role != StaffRole.SuperAdmin && !OrganizationAuthority.IsActiveLibrary(organizations[organizationId]))
        {
            return new StaffLifecycleResult("organization_inactive");
        }

        // All provisioning and identity-metadata writers share the lifecycle application lock.
        var existing = existingSnapshot is null ? null : locked[existingSnapshot.Id];
        if (existing is not null)
        {
            if (existing.IsActive)
            {
                return new StaffLifecycleResult("identity_already_exists");
            }
            if (!CanManage(
                    actor,
                    lockedActor,
                    organizations.GetValueOrDefault(lockedActor?.OrganizationId ?? 0),
                    existing.OrganizationId,
                    existing.Role,
                    organizations.GetValueOrDefault(existing.OrganizationId)))
            {
                return new StaffLifecycleResult("staff_scope_forbidden");
            }

            existing.IsActive = true;
            existing.Role = role;
            existing.OrganizationId = organizationId;
            existing.UserPrincipalName = email;
            existing.NormalizedUserPrincipalName = normalizedEmail;
            existing.NotificationEmail = email;
            AddAudit(context, actor, existing.Id, organizationId, "staff_reactivated", new { role });
            await context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return new StaffLifecycleResult("created", existing);
        }

        var user = new StaffUser
        {
            UserPrincipalName = email,
            NormalizedUserPrincipalName = normalizedEmail,
            NotificationEmail = email,
            Role = role,
            OrganizationId = organizationId,
            IsActive = true,
            NewPatronRequestEmailEnabled = true,
            AutomaticAssignmentEmailEnabled = true
        };
        context.StaffUsers.Add(user);
        await context.SaveChangesAsync(cancellationToken);
        AddAudit(context, actor, user.Id, organizationId, "staff_created", new { role });
        await context.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return new StaffLifecycleResult("created", user);
    }

    public async Task<StaffLifecycleResult> UpdateMetadataAsync(
        CurrentStaff actor,
        long targetId,
        StaffMetadataInput input,
        CancellationToken cancellationToken)
    {
        if (!StaffVersion.TryDecode(input.Version, out var expectedVersion) ||
            !StaffEmail.TryNormalizeAuthenticationEmail(
                input.Email,
                out var email,
                out var normalizedEmail) ||
            !StaffEmail.TryNormalize(input.NotificationEmail, out var notificationEmail))
        {
            return new StaffLifecycleResult("invalid_staff_user");
        }

        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken);
        if (!await AcquireLifecycleLockAsync(context, cancellationToken))
        {
            return new StaffLifecycleResult("staff_invariant_busy");
        }

        var targetSnapshot = await context.StaffUsers.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == targetId, cancellationToken);
        if (targetSnapshot is null)
        {
            return new StaffLifecycleResult("not_found");
        }
        var actorSnapshot = await context.StaffUsers.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == actor.Id, cancellationToken);
        if (actorSnapshot is null)
        {
            return new StaffLifecycleResult("staff_scope_forbidden");
        }

        var organizations = new Dictionary<int, Organization>();
        foreach (var id in new[] { actorSnapshot.OrganizationId, targetSnapshot.OrganizationId }.Distinct().Order())
        {
            var organization = await LockOrganizationAsync(context, id, cancellationToken);
            if (organization is null)
            {
                return new StaffLifecycleResult("organization_not_found");
            }
            organizations[id] = organization;
        }

        var locked = new Dictionary<long, StaffUser>();
        foreach (var id in new[] { actor.Id, targetId }.Distinct().Order())
        {
            var row = await LockStaffAsync(context, id, cancellationToken);
            if (row is null)
            {
                return new StaffLifecycleResult(id == targetId ? "not_found" : "staff_scope_forbidden");
            }
            locked[id] = row;
        }

        var lockedActor = locked[actor.Id];
        var target = locked[targetId];
        if (!CanManage(
                actor,
                lockedActor,
                organizations.GetValueOrDefault(lockedActor.OrganizationId),
                target.OrganizationId,
                target.Role,
                organizations.GetValueOrDefault(target.OrganizationId)))
        {
            return new StaffLifecycleResult("staff_scope_forbidden");
        }
        if (!target.RowVersion.SequenceEqual(expectedVersion))
        {
            return new StaffLifecycleResult("stale_version");
        }

        if (await context.StaffUsers.AsNoTracking().AnyAsync(
                item => item.Id != targetId &&
                        item.NormalizedUserPrincipalName == normalizedEmail,
                cancellationToken))
        {
            return new StaffLifecycleResult("identity_already_exists");
        }

        var previousAuthenticationEmail = target.UserPrincipalName;
        var authenticationIdentityChanged = !string.Equals(
            target.NormalizedUserPrincipalName,
            normalizedEmail,
            StringComparison.Ordinal);
        if (authenticationIdentityChanged)
        {
            target.EntraTenantId = null;
            target.EntraObjectId = null;
            target.LastLoginUtc = null;
        }
        target.UserPrincipalName = email;
        target.NormalizedUserPrincipalName = normalizedEmail;
        target.DisplayName = Clean(input.DisplayName);
        target.NotificationEmail = notificationEmail;
        AddAudit(context, actor, target.Id, target.OrganizationId, "staff_metadata_updated", new
        {
            previousAuthenticationEmail,
            authenticationEmail = email
        });
        try
        {
            await context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return new StaffLifecycleResult("updated", target);
        }
        catch (DbUpdateConcurrencyException)
        {
            return new StaffLifecycleResult("stale_version");
        }
    }

    public Task<StaffLifecycleResult> ChangeRoleAsync(
        CurrentStaff actor,
        long targetId,
        StaffRoleInput input,
        CancellationToken cancellationToken) =>
        ChangeLifecycleAsync(actor, targetId, input.Version, null, input.Role, input.OrganizationId, cancellationToken);

    public Task<StaffLifecycleResult> UpdateAsync(
        CurrentStaff actor,
        long targetId,
        StaffUpdateInput input,
        CancellationToken cancellationToken) =>
        ChangeLifecycleAsync(actor, targetId, input.Version, null, input.Role, input.OrganizationId, cancellationToken, input);

    public Task<StaffLifecycleResult> ReactivateAsync(
        CurrentStaff actor,
        long targetId,
        StaffDeactivateInput input,
        CancellationToken cancellationToken) =>
        ChangeLifecycleAsync(actor, targetId, input.Version, true, null, null, cancellationToken);

    public Task<StaffLifecycleResult> DeactivateAsync(
        CurrentStaff actor,
        long targetId,
        StaffDeactivateInput input,
        CancellationToken cancellationToken) =>
        ChangeLifecycleAsync(actor, targetId, input.Version, false, null, null, cancellationToken);

    private async Task<StaffLifecycleResult> ChangeLifecycleAsync(
        CurrentStaff actor,
        long targetId,
        string? encodedVersion,
        bool? requestedActive,
        string? requestedRole,
        int? requestedOrganizationId,
        CancellationToken cancellationToken,
        StaffUpdateInput? update = null)
    {
        if (!StaffVersion.TryDecode(encodedVersion, out var expectedVersion))
        {
            return new StaffLifecycleResult("invalid_version");
        }
        string? email = null;
        string? normalizedEmail = null;
        if (update is not null &&
            (string.IsNullOrWhiteSpace(update.Role) || !update.OrganizationId.HasValue ||
             !StaffEmail.TryNormalizeAuthenticationEmail(update.Email, out email, out normalizedEmail) ||
             !TryNormalizeRoleOrganization(update.Role, update.OrganizationId, out _, out _) ||
             email is null || normalizedEmail is null || email.Length > 320 || (Clean(update.DisplayName)?.Length ?? 0) > 256))
        {
            return new StaffLifecycleResult("invalid_staff_user");
        }

        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken);
        if (!await AcquireLifecycleLockAsync(context, cancellationToken))
        {
            return new StaffLifecycleResult("staff_invariant_busy");
        }

        var actorSnapshot = await context.StaffUsers.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == actor.Id, cancellationToken);
        if (actorSnapshot is null)
        {
            return new StaffLifecycleResult("staff_scope_forbidden");
        }
        var targetSnapshot = await context.StaffUsers.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == targetId, cancellationToken);
        if (targetSnapshot is null)
        {
            return new StaffLifecycleResult("not_found");
        }
        var role = requestedRole is null ? targetSnapshot.Role : requestedRole.Trim().ToLowerInvariant();
        var organizationId = requestedOrganizationId ??
            (role == StaffRole.SuperAdmin ? LibraryScope.SystemOrganizationId : targetSnapshot.OrganizationId);
        if (!TryNormalizeRoleOrganization(role, organizationId, out role, out organizationId))
        {
            return new StaffLifecycleResult("invalid_role_scope");
        }

        var organizations = new Dictionary<int, Organization>();
        foreach (var id in new[] { actorSnapshot.OrganizationId, targetSnapshot.OrganizationId, organizationId }.Distinct().Order())
        {
            var organization = await LockOrganizationAsync(context, id, cancellationToken);
            if (organization is null)
            {
                return new StaffLifecycleResult("organization_not_found");
            }
            organizations[id] = organization;
        }

        var locked = new Dictionary<long, StaffUser>();
        foreach (var id in new[] { actor.Id, targetId }.Distinct().Order())
        {
            var row = await LockStaffAsync(context, id, cancellationToken);
            if (row is null)
            {
                return new StaffLifecycleResult("not_found");
            }
            locked[id] = row;
        }
        var lockedActor = locked[actor.Id];
        var target = locked[targetId];
        if (role != StaffRole.SuperAdmin && !OrganizationAuthority.IsLibrary(organizations[organizationId]))
        {
            return new StaffLifecycleResult("organization_not_library");
        }
        if (!CanManage(
                actor,
                lockedActor,
                organizations.GetValueOrDefault(lockedActor.OrganizationId),
                target.OrganizationId,
                target.Role,
                organizations.GetValueOrDefault(target.OrganizationId)) ||
            !CanManage(actor, lockedActor, organizations.GetValueOrDefault(lockedActor.OrganizationId), organizationId, role,
                organizations.GetValueOrDefault(organizationId)))
        {
            return new StaffLifecycleResult("staff_scope_forbidden");
        }
        if (!target.RowVersion.SequenceEqual(expectedVersion))
        {
            return new StaffLifecycleResult("stale_version");
        }

        if (requestedActive == true && target.IsActive)
        {
            return new StaffLifecycleResult("identity_already_exists");
        }
        var newActive = requestedActive ?? target.IsActive;
        if (requestedActive == true && !StaffEmail.IsValidAuthenticationEmail(target))
        {
            return new StaffLifecycleResult("invalid_staff_user");
        }
        var accessChanged = role != target.Role || organizationId != target.OrganizationId;
        // Editing metadata on an unchanged inactive library remains allowed. An
        // access transition or reactivation must still select an active library.
        if (newActive && role != StaffRole.SuperAdmin &&
            (update is null || accessChanged) && !OrganizationAuthority.IsActiveLibrary(organizations[organizationId]))
        {
            return new StaffLifecycleResult("organization_inactive");
        }
        if (update is not null && await context.StaffUsers.AsNoTracking().AnyAsync(
                item => item.Id != targetId && item.NormalizedUserPrincipalName == normalizedEmail,
                cancellationToken))
        {
            return new StaffLifecycleResult("identity_already_exists");
        }

        var targetWillBeUsableSuperAdmin = newActive && role == StaffRole.SuperAdmin && organizationId == LibraryScope.SystemOrganizationId &&
                                           (update is not null || StaffEmail.IsValidAuthenticationEmail(target));
        var otherSuperAdmins = await context.StaffUsers.AsNoTracking()
            .Where(
            item => item.Id != target.Id && item.IsActive && item.Role == StaffRole.SuperAdmin &&
                    item.OrganizationId == LibraryScope.SystemOrganizationId && item.NormalizedUserPrincipalName != null)
            .Select(item => new { item.UserPrincipalName, item.NormalizedUserPrincipalName })
            .ToListAsync(cancellationToken);
        var hasOtherUsableSuperAdmin = otherSuperAdmins.Any(item =>
            StaffEmail.TryNormalizeAuthenticationEmail(item.UserPrincipalName, out _, out var otherNormalizedEmail) &&
            string.Equals(otherNormalizedEmail, item.NormalizedUserPrincipalName, StringComparison.Ordinal));
        if (!targetWillBeUsableSuperAdmin && !hasOtherUsableSuperAdmin)
        {
            return new StaffLifecycleResult("active_super_admin_required");
        }

        var scopeContracts = target.IsActive &&
                             (!newActive || target.Role == StaffRole.SuperAdmin && role != StaffRole.SuperAdmin ||
                              target.Role != StaffRole.SuperAdmin &&
                              (role == StaffRole.SuperAdmin ? false : target.OrganizationId != organizationId));
        var rulesDeactivated = 0;
        var titleClaimsCleared = 0;
        var additionalCopyClaimsCleared = 0;
        if (scopeContracts)
        {
            var cleanupUtc = timeProvider.GetUtcNow().UtcDateTime;
            var rules = await context.FormatAutoClaimRules
                .Where(item => item.IsActive && item.StaffUserId == target.Id &&
                               (!newActive || role != StaffRole.SuperAdmin && item.LibraryOrganizationId != organizationId))
                .OrderBy(item => item.Id)
                .ToListAsync(cancellationToken);
            foreach (var rule in rules)
            {
                rule.IsActive = false;
                rule.DeactivatedUtc = cleanupUtc;
            }
            rulesDeactivated = rules.Count;

            var requests = !newActive
                ? await context.TitleRequests.FromSqlInterpolated(
                        $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [ClaimedByStaffUserId] = {target.Id} AND [Status] <> N'closed' ORDER BY [Id]")
                    .ToListAsync(cancellationToken)
                : await context.TitleRequests.FromSqlInterpolated(
                        $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [ClaimedByStaffUserId] = {target.Id} AND [Status] <> N'closed' AND [LibraryOrganizationId] <> {organizationId} ORDER BY [Id]")
                    .ToListAsync(cancellationToken);
            foreach (var request in requests)
            {
                request.ClaimedByStaffUserId = null;
                request.ClaimedByDisplayName = null;
                request.ClaimedAtUtc = null;
                request.ClaimType = null;
                request.ClaimRuleId = null;
                request.UpdatedUtc = cleanupUtc;
                context.TitleRequestEvents.Add(new TitleRequestEvent
                {
                    TitleRequestId = request.Id,
                    EventType = "claim_cleared",
                    Status = request.Status,
                    ActorType = "system",
                    StaffUserId = actor.Id,
                    ActorName = actor.DisplayName,
                    Message = "Claim cleared because the assignee's staff access changed.",
                    MetadataJson = JsonSerializer.Serialize(new { reason = "staff_scope_contracted", targetStaffUserId = target.Id }),
                    CreatedUtc = cleanupUtc
                });
            }
            titleClaimsCleared = requests.Count;

            var additionalCopies = !newActive
                ? await context.AdditionalCopyRequests.FromSqlInterpolated(
                        $"SELECT * FROM [asap].[AdditionalCopyRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [ClaimedByStaffUserId] = {target.Id} AND [Status] = N'open' ORDER BY [Id]")
                    .ToListAsync(cancellationToken)
                : await context.AdditionalCopyRequests.FromSqlInterpolated(
                        $"SELECT * FROM [asap].[AdditionalCopyRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [ClaimedByStaffUserId] = {target.Id} AND [Status] = N'open' AND [LibraryOrganizationId] <> {organizationId} ORDER BY [Id]")
                    .ToListAsync(cancellationToken);
            foreach (var request in additionalCopies)
            {
                request.Notes = AdditionalCopyService.AppendNote(
                    request.Notes,
                    AdditionalCopyService.LifecycleClaimNote(request, cleanupUtc));
                request.ClaimedByStaffUserId = null;
                request.ClaimedByDisplayName = null;
                request.ClaimedAtUtc = null;
                request.ClaimType = null;
                request.ClaimRuleId = null;
                request.UpdatedUtc = cleanupUtc;
            }
            additionalCopyClaimsCleared = additionalCopies.Count;
        }

        target.IsActive = newActive;
        target.Role = role;
        target.OrganizationId = organizationId;
        if (update is not null)
        {
            var previousAuthenticationEmail = target.UserPrincipalName;
            var metadataChanged = target.UserPrincipalName != email || target.NormalizedUserPrincipalName != normalizedEmail ||
                                  target.NotificationEmail != email || target.DisplayName != Clean(update.DisplayName);
            if (!string.Equals(target.NormalizedUserPrincipalName, normalizedEmail, StringComparison.Ordinal))
            {
                target.EntraTenantId = null;
                target.EntraObjectId = null;
                target.LastLoginUtc = null;
            }
            target.UserPrincipalName = email;
            target.NormalizedUserPrincipalName = normalizedEmail;
            target.NotificationEmail = email;
            target.DisplayName = Clean(update.DisplayName);
            if (metadataChanged)
            {
                AddAudit(context, actor, target.Id, organizationId, "staff_metadata_updated", new
                {
                    previousAuthenticationEmail,
                    authenticationEmail = email
                });
            }
        }
        if (update is null || accessChanged)
        {
            var action = requestedActive switch
            {
                true => "staff_reactivated",
                false => "staff_deactivated",
                null => "staff_lifecycle_updated"
            };
            AddAudit(context, actor, target.Id, organizationId, action, new
            {
                role,
                rulesDeactivated,
                openTitleClaimsCleared = titleClaimsCleared,
                openAdditionalCopyClaimsCleared = additionalCopyClaimsCleared
            });
        }
        try
        {
            await context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            return new StaffLifecycleResult("stale_version");
        }
        return new StaffLifecycleResult(
            "updated",
            target,
            rulesDeactivated,
            titleClaimsCleared,
            additionalCopyClaimsCleared);
    }

    private bool CanManage(
        CurrentStaff ticketActor,
        StaffUser? lockedActor,
        Organization? lockedActorOrganization,
        int targetOrganizationId,
        string targetRole,
        Organization? targetOrganization) =>
        lockedActor is not null && lockedActorOrganization is not null &&
        lockedActor.Role == ticketActor.Role && lockedActor.OrganizationId == ticketActor.OrganizationId &&
        OrganizationAuthority.IsActiveScope(lockedActorOrganization) &&
        (lockedActor.Role == StaffRole.SuperAdmin
            ? lockedActorOrganization.Id == LibraryScope.SystemOrganizationId
            : OrganizationAuthority.IsActiveLibrary(lockedActorOrganization)) &&
        lockedActorOrganization.Id == lockedActor.OrganizationId &&
        (lockedActor.Role == StaffRole.SuperAdmin || targetOrganizationId == LibraryScope.SystemOrganizationId ||
         targetOrganization is not null && OrganizationAuthority.IsLibrary(targetOrganization)) &&
        staffEligibility.IsCurrentAndEligible(ticketActor, lockedActor, targetOrganizationId, StaffRoleRequirement.Admin) &&
        (lockedActor.Role == StaffRole.SuperAdmin || targetRole != StaffRole.SuperAdmin);

    private static bool TryNormalizeRoleOrganization(
        string? roleValue,
        int? organizationIdValue,
        out string role,
        out int organizationId)
    {
        role = roleValue?.Trim().ToLowerInvariant() ?? StaffRole.Staff;
        organizationId = organizationIdValue ?? 0;
        if (role == StaffRole.SuperAdmin)
        {
            organizationId = LibraryScope.SystemOrganizationId;
        }
        return StaffEligibilityService.IsValidRoleOrganization(role, organizationId);
    }

    private static async Task<bool> AcquireLifecycleLockAsync(
        AsapDbContext context,
        CancellationToken cancellationToken)
    {
        var connection = context.Database.GetDbConnection();
        await using var command = connection.CreateCommand();
        command.Transaction = context.Database.CurrentTransaction!.GetDbTransaction();
        command.CommandText =
            "DECLARE @result int; EXEC @result = sys.sp_getapplock @Resource=N'ASAP:ActiveSuperAdminInvariant', @LockMode=N'Exclusive', @LockOwner=N'Transaction', @LockTimeout=10000; SELECT @result;";
        return Convert.ToInt32(await command.ExecuteScalarAsync(cancellationToken)) >= 0;
    }

    private static Task<Organization?> LockOrganizationAsync(
        AsapDbContext context,
        int id,
        CancellationToken cancellationToken) =>
        context.Organizations.FromSqlInterpolated(
                $"SELECT * FROM [asap].[Organization] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {id}")
            .SingleOrDefaultAsync(cancellationToken);

    private static Task<StaffUser?> LockStaffAsync(
        AsapDbContext context,
        long id,
        CancellationToken cancellationToken) =>
        context.StaffUsers.FromSqlInterpolated(
                $"SELECT * FROM [asap].[StaffUser] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {id}")
            .SingleOrDefaultAsync(cancellationToken);

    private void AddAudit(
        AsapDbContext context,
        CurrentStaff actor,
        long targetId,
        int organizationId,
        string action,
        object details) =>
        context.AdministrativeAudits.Add(new AdministrativeAudit
        {
            ActorStaffUserId = actor.Id,
            ActorName = actor.DisplayName,
            OrganizationId = organizationId,
            Action = action,
            TargetType = "StaffUser",
            TargetId = targetId.ToString(),
            DetailsJson = JsonSerializer.Serialize(details),
            CreatedUtc = timeProvider.GetUtcNow().UtcDateTime
        });

    private static string? Clean(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}
