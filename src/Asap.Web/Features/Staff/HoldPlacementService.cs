using System.Data;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Clc.Polaris.Api.Models;
using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Infrastructure.Configuration;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Jobs;
using Asap.Web.Infrastructure.Security;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Data.SqlClient;

namespace Asap.Web.Features.Staff;

public sealed record HoldPlacementResult(string Code, long? OperationId = null,
    string? FinalStatus = null, string? NotificationStatus = null, string? NotificationReason = null,
    bool ProviderOutcomeRecorded = false, TitleRequestDuplicateConflict? Duplicate = null);

public sealed record ResolveHoldOperationInput(
    string? Version,
    string? RequestVersion,
    string? Outcome,
    string? Reason,
    string? EvidenceKind,
    string? EvidenceReference,
    bool OperationSpecificProofAttested,
    string? ProofSource,
    string? CausalConnection,
    [property: JsonNumberHandling(JsonNumberHandling.AllowReadingFromString)] int? ProvenFinalHoldId,
    bool OriginalExecutorExcluded,
    bool ExecutorExclusionAttested,
    string? ExecutorExclusionReference,
    string? ExecutorExclusionExplanation);

internal sealed record ProvenHoldIdentityEvidence(
    int HoldRequestId,
    string EvidenceReference);

public sealed class HoldPlacementService(
    IDbContextFactory<AsapDbContext> contextFactory,
    IPatronProvider patronProvider,
    IStaffPolarisProvider staffPolarisProvider,
    ExternalConfiguration configuration,
    IEmailSender emailSender,
    RecipientDomainPolicy recipientDomainPolicy,
    IEmailOutboxDispatcher outboxDispatcher,
    WorkflowProcessingGuard workflowProcessingGuard,
    TimeProvider timeProvider,
    ILogger<HoldPlacementService> logger,
    StaffEligibilityService staffEligibility)
{
    private static readonly TimeSpan LeaseDuration = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan HeartbeatInterval = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan ProviderTimeout = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan ProviderOutcomePersistenceTimeout = TimeSpan.FromSeconds(5);
    private readonly TimeZoneInfo businessTimeZone = TimeZoneInfo.FindSystemTimeZoneById(
        configuration.Application.BusinessTimeZone!);

    public async Task<HoldPlacementResult> PlaceAsync(
        CurrentStaff actor,
        long requestId,
        VersionInput input,
        CancellationToken cancellationToken)
    {
        if (!StaffVersion.TryDecode(input.Version, out var expectedVersion))
        {
            return new HoldPlacementResult("invalid_version");
        }

        var acquisition = await AcquireAsync(
            actor,
            requestId,
            expectedVersion,
            queueName: null,
            queueScope: null,
            expectedQueueVersion: null,
            cancellationToken);
        if (acquisition.Code != HoldOperationPhase.Acquired)
        {
            return new HoldPlacementResult(acquisition.Code, acquisition.OperationId, Duplicate: acquisition.Duplicate);
        }
        return await ExecuteOwnedAsync(acquisition.Owner!, actor, null, cancellationToken);
    }

    public async Task<HoldPlacementResult> PlaceBackgroundAsync(
        long requestId,
        byte[] expectedVersion,
        CancellationToken cancellationToken,
        StaffIdentityEvidence? manualActorEvidence = null)
    {
        var acquisition = await AcquireAsync(
            null,
            requestId,
            expectedVersion,
            queueName: null,
            queueScope: null,
            expectedQueueVersion: null,
            cancellationToken,
            manualActorEvidence);
        if (acquisition.Code != HoldOperationPhase.Acquired)
        {
            return new HoldPlacementResult(acquisition.Code, acquisition.OperationId, Duplicate: acquisition.Duplicate);
        }
        return await ExecuteOwnedAsync(acquisition.Owner!, null, manualActorEvidence, cancellationToken);
    }

    public async Task<HoldPlacementResult> PlaceBackgroundAsync(
        long requestId,
        byte[] expectedVersion,
        string queueName,
        int queueScope,
        byte[] expectedQueueVersion,
        CancellationToken cancellationToken,
        StaffIdentityEvidence? manualActorEvidence = null)
    {
        var acquisition = await AcquireAsync(
            null,
            requestId,
            expectedVersion,
            queueName,
            queueScope,
            expectedQueueVersion,
            cancellationToken,
            manualActorEvidence);
        if (acquisition.Code != HoldOperationPhase.Acquired)
        {
            return new HoldPlacementResult(acquisition.Code, acquisition.OperationId, Duplicate: acquisition.Duplicate);
        }
        return await ExecuteOwnedAsync(acquisition.Owner!, null, manualActorEvidence, cancellationToken);
    }

    public async Task<int> RecoverBackgroundAsync(CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var operationIds = await context.HoldPlacementOperations.AsNoTracking()
            .Where(item => item.CompletedUtc == null && item.State != HoldOperationState.OperatorRequired)
            .OrderBy(item => item.RequestStartedUtc)
            .ThenBy(item => item.Id)
            .Select(item => item.Id)
            .Take(100)
            .ToListAsync(cancellationToken);
        var recovered = 0;
        foreach (var operationId in operationIds)
        {
            var result = await RecoverBackgroundOperationAsync(operationId, scopeOrganizationId: null, cancellationToken);
            if (result.Code is "updated" or "hold_operator_required")
            {
                recovered++;
            }
        }
        return recovered;
    }

    public async Task<HoldPlacementResult> RecoverBackgroundOperationAsync(
        long operationId,
        int? scopeOrganizationId,
        CancellationToken cancellationToken)
    {
        var scope = QueueProgressService.NormalizeScope(scopeOrganizationId);
        await using (var preContext = await contextFactory.CreateDbContextAsync(cancellationToken))
        {
            var operationSnapshot = await preContext.HoldPlacementOperations.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == operationId, cancellationToken);
            var request = operationSnapshot is null
                ? null
                : await preContext.TitleRequests.AsNoTracking()
                    .SingleOrDefaultAsync(item => item.Id == operationSnapshot.TitleRequestId, cancellationToken);
            if (request is null || scope != 1 && request.LibraryOrganizationId != scope)
            {
                return new HoldPlacementResult("recovery_scope_changed", operationId);
            }
        }

        OwnedOperation owner;
        string phase;
        await using (var context = await contextFactory.CreateDbContextAsync(cancellationToken))
        await using (var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken))
        {
            var operationSnapshot = await context.HoldPlacementOperations.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == operationId, cancellationToken);
            var requestSnapshot = operationSnapshot is null
                ? null
                : await context.TitleRequests.AsNoTracking()
                    .SingleOrDefaultAsync(item => item.Id == operationSnapshot.TitleRequestId, cancellationToken);
            if (requestSnapshot is null || scope != 1 && requestSnapshot.LibraryOrganizationId != scope)
            {
                return new HoldPlacementResult("recovery_scope_changed", operationId);
            }
            _ = await context.Organizations.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[Organization] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {requestSnapshot.LibraryOrganizationId}")
                .SingleOrDefaultAsync(cancellationToken);
            _ = await context.TitleRequests.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {requestSnapshot.Id}")
                .SingleOrDefaultAsync(cancellationToken);
            var operation = await context.HoldPlacementOperations.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[HoldPlacementOperation] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {operationId}")
                .SingleOrDefaultAsync(cancellationToken);
            if (operation is null || operation.CompletedUtc.HasValue)
            {
                return new HoldPlacementResult("not_found", operationId);
            }

            if (operation.State == HoldOperationState.OperatorRequired)
            {
                return new HoldPlacementResult("hold_operator_required", operationId);
            }

            var now = await SqlClockAsync(context, cancellationToken);
            if (operation.OwnerToken.HasValue && operation.LeaseExpiresUtc > now)
            {
                return new HoldPlacementResult("hold_operation_owned", operationId);
            }
            operation.OwnerToken = Guid.NewGuid();
            operation.ExecutionEpoch++;
            operation.LeaseExpiresUtc = now.Add(LeaseDuration);
            operation.State = operation.Phase is HoldOperationPhase.Acquired or HoldOperationPhase.ReplyReady or HoldOperationPhase.ResultRecorded
                ? HoldOperationState.InProgress
                : HoldOperationState.Ambiguous;
            owner = new OwnedOperation(operation.Id, operation.OwnerToken.Value, operation.ExecutionEpoch, IsRecovery: true);
            phase = operation.Phase;
            await context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }

        return phase is HoldOperationPhase.CreateStarted or HoldOperationPhase.ReplyStarted
            ? await ObserveMarkedAmbiguityAsync(owner, cancellationToken)
            : await ExecuteOwnedAsync(owner, null, null, cancellationToken);
    }

    public async Task<HoldPlacementResult> ReconcileAsync(
        CurrentStaff actor,
        long operationId,
        VersionInput input,
        CancellationToken cancellationToken)
    {
        if (actor.Role != StaffRole.SuperAdmin)
        {
            return new HoldPlacementResult("hold_resolution_forbidden", operationId);
        }

        if (!StaffVersion.TryDecode(input.Version, out var expectedVersion))
        {
            return new HoldPlacementResult("invalid_version", operationId);
        }

        using var workflowLease = workflowProcessingGuard.TryAcquire(cancellationToken);
        if (workflowLease is null)
        {
            return new HoldPlacementResult("workflow_processing_busy", operationId);
        }

        HoldPlacementOperation? preOperation;
        await using (var preContext = await contextFactory.CreateDbContextAsync(cancellationToken))
        {
            preOperation = await preContext.HoldPlacementOperations.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == operationId, cancellationToken);
        }
        if (preOperation is null)
        {
            return new HoldPlacementResult("not_found", operationId);
        }
        if (preOperation.CompletedUtc.HasValue)
        {
            return new HoldPlacementResult("hold_operation_completed", operationId);
        }

        OwnedOperation owner;
        string phase;
        await using (var context = await contextFactory.CreateDbContextAsync(cancellationToken))
        await using (var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken))
        {
            var snapshot = await context.HoldPlacementOperations.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == operationId, cancellationToken);
            if (snapshot is null)
            {
                return new HoldPlacementResult("not_found", operationId);
            }

            var requestSnapshot = await context.TitleRequests.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == snapshot.TitleRequestId, cancellationToken);
            if (requestSnapshot is null)
            {
                return new HoldPlacementResult("not_found", operationId);
            }

            if (!await LockAuthorityOrganizationsAsync(
                    context, true, requestSnapshot.LibraryOrganizationId, cancellationToken) ||
                context.Organizations.Local.Single(item => item.Id == 1).IsActive == false)
            {
                return new HoldPlacementResult("hold_resolution_forbidden", operationId);
            }
            var staff = await context.StaffUsers.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[StaffUser] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {actor.Id}")
                .SingleOrDefaultAsync(cancellationToken);
            if (staff is null || !IsCurrentSuperAdmin(actor, staff))
            {
                return new HoldPlacementResult("hold_resolution_forbidden", operationId);
            }
            _ = await context.TitleRequests.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {snapshot.TitleRequestId}")
                .SingleAsync(cancellationToken);
            var operation = await context.HoldPlacementOperations.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[HoldPlacementOperation] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {operationId}")
                .SingleAsync(cancellationToken);
            var now = await SqlClockAsync(context, cancellationToken);
            if (!operation.RowVersion.SequenceEqual(expectedVersion))
            {
                return new HoldPlacementResult("stale_version", operationId);
            }
            if (operation.CompletedUtc.HasValue)
            {
                return new HoldPlacementResult("hold_operation_completed", operationId);
            }

            if (operation.OwnerToken.HasValue && operation.LeaseExpiresUtc > now)
            {
                return new HoldPlacementResult("hold_operation_owned", operationId);
            }
            operation.OwnerToken = Guid.NewGuid();
            operation.ExecutionEpoch++;
            operation.LeaseExpiresUtc = now.Add(LeaseDuration);
            operation.State = operation.Phase is HoldOperationPhase.Acquired or HoldOperationPhase.ReplyReady or HoldOperationPhase.ResultRecorded
                ? HoldOperationState.InProgress
                : HoldOperationState.Ambiguous;
            owner = new OwnedOperation(operation.Id, operation.OwnerToken.Value, operation.ExecutionEpoch, IsRecovery: true);
            phase = operation.Phase;
            await context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }

        return phase is HoldOperationPhase.CreateStarted or HoldOperationPhase.ReplyStarted
            ? await ObserveMarkedAmbiguityAsync(owner, cancellationToken)
            : await ExecuteOwnedAsync(owner, actor, null, cancellationToken);
    }

    public async Task<HoldPlacementResult> ResolveAsync(
        CurrentStaff actor,
        long operationId,
        ResolveHoldOperationInput input,
        CancellationToken cancellationToken)
    {
        var outcome = Clean(input.Outcome)?.ToLowerInvariant();
        var reason = Clean(input.Reason);
        var evidenceKind = Clean(input.EvidenceKind)?.ToLowerInvariant();
        var evidenceReference = Clean(input.EvidenceReference);
        var proofSource = Clean(input.ProofSource);
        var causalConnection = Clean(input.CausalConnection);
        var provenFinalHoldId = input.ProvenFinalHoldId;
        var exclusionReference = Clean(input.ExecutorExclusionReference);
        var exclusionExplanation = Clean(input.ExecutorExclusionExplanation);
        if (actor.Role != StaffRole.SuperAdmin)
        {
            return new HoldPlacementResult("hold_resolution_forbidden", operationId);
        }

        if (!StaffVersion.TryDecode(input.Version, out var expectedVersion) ||
            !StaffVersion.TryDecode(input.RequestVersion, out var expectedRequestVersion) ||
            outcome is not (HoldOperationState.Succeeded or "not_performed") ||
            reason is null or { Length: > 2000 })
        {
            return new HoldPlacementResult("invalid_resolution", operationId);
        }
        var succeededEvidence = evidenceKind is "provider_final_success" or "authoritative_correlated_hold";
        var noEffectEvidence = evidenceKind is "provider_final_no_effect" or "fenced_never_dispatched";
        if (outcome == HoldOperationState.Succeeded && !succeededEvidence || outcome == "not_performed" && !noEffectEvidence)
        {
            return new HoldPlacementResult("unsupported_resolution_evidence", operationId);
        }
        var serverFencedNeverDispatched = evidenceKind == "fenced_never_dispatched";
        if (!serverFencedNeverDispatched &&
            (evidenceReference is null or { Length: > 1000 } ||
             proofSource is null or { Length: > 500 } ||
             causalConnection is null or { Length: > 2000 } ||
             !input.OperationSpecificProofAttested))
        {
            return new HoldPlacementResult("invalid_resolution", operationId);
        }
        if (serverFencedNeverDispatched && evidenceReference is { Length: > 1000 })
        {
            return new HoldPlacementResult("invalid_resolution", operationId);
        }
        if (provenFinalHoldId is <= 0)
        {
            return new HoldPlacementResult("invalid_resolution", operationId);
        }
        if (evidenceKind == "authoritative_correlated_hold")
        {
            if (provenFinalHoldId is null)
            {
                return new HoldPlacementResult("unsupported_resolution_evidence", operationId);
            }
        }
        else if (provenFinalHoldId is not null)
        {
            return new HoldPlacementResult("unsupported_resolution_evidence", operationId);
        }

        using var workflowLease = workflowProcessingGuard.TryAcquire(cancellationToken);
        if (workflowLease is null)
        {
            return new HoldPlacementResult("workflow_processing_busy", operationId);
        }

        HoldPlacementOperation? preOperation;
        TitleRequest? preRequest;
        await using (var preContext = await contextFactory.CreateDbContextAsync(cancellationToken))
        {
            preOperation = await preContext.HoldPlacementOperations.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == operationId, cancellationToken);
            preRequest = preOperation is null
                ? null
                : await preContext.TitleRequests.AsNoTracking()
                    .SingleOrDefaultAsync(item => item.Id == preOperation.TitleRequestId, cancellationToken);
            if (preOperation is null || preRequest is null)
            {
                return new HoldPlacementResult("not_found", operationId);
            }
            var currentStaff = await preContext.StaffUsers.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == actor.Id, cancellationToken);
            var systemActive = await preContext.Organizations.AsNoTracking()
                .AnyAsync(item => item.Id == 1 && item.IsActive, cancellationToken);
            if (currentStaff is null || !systemActive || !IsCurrentSuperAdmin(actor, currentStaff))
            {
                return new HoldPlacementResult("hold_resolution_forbidden", operationId);
            }
            if (!preOperation.RowVersion.SequenceEqual(expectedVersion) ||
                !preRequest.RowVersion.SequenceEqual(expectedRequestVersion))
            {
                return new HoldPlacementResult("stale_version", operationId);
            }
        }
        var markedMutation = preOperation.Phase is HoldOperationPhase.CreateStarted or HoldOperationPhase.ReplyStarted;
        if (markedMutation &&
            (!input.OriginalExecutorExcluded || !input.ExecutorExclusionAttested ||
             exclusionReference is null or { Length: > 1000 } ||
             exclusionExplanation is null or { Length: > 2000 }))
        {
            return new HoldPlacementResult("original_executor_not_excluded", operationId);
        }
        if (serverFencedNeverDispatched &&
            (preOperation.Phase != HoldOperationPhase.Acquired || preOperation.CreateStartedUtc.HasValue || preOperation.ReplyStartedUtc.HasValue))
        {
            return new HoldPlacementResult("unsupported_resolution_evidence", operationId);
        }
        if (!serverFencedNeverDispatched && preOperation.Phase == HoldOperationPhase.Acquired)
        {
            return new HoldPlacementResult("unsupported_resolution_evidence", operationId);
        }

        PatronSnapshot? patron = null;
        EmailTransportReadiness readiness = EmailTransportReadiness.NotConfigured;
        if (outcome == HoldOperationState.Succeeded)
        {
            try
            {
                patron = await TryRefreshPatronAsync(preOperation.PatronBarcodeSnapshot, preRequest.LibraryOrganizationId, cancellationToken);
                readiness = await emailSender.CheckReadinessAsync(preRequest.LibraryOrganizationId, cancellationToken);
                cancellationToken.ThrowIfCancellationRequested();
            }
            catch (Exception exception) when (exception is System.Data.Common.DbException or EmailOperationalException ||
            exception is OperationCanceledException && !cancellationToken.IsCancellationRequested)
            {
                return new HoldPlacementResult("hold_resolution_dependency_unavailable", operationId);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
        }

        long? outboxId = null;
        EmailOutbox? pendingOutbox = null;
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken);
        var organizations = new Dictionary<int, Organization>();
        foreach (var organizationId in new[] { 1, preRequest.LibraryOrganizationId }.Distinct().OrderBy(value => value))
        {
            var organization = await context.Organizations.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[Organization] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {organizationId}")
                .SingleOrDefaultAsync(cancellationToken);
            if (organization is null)
            {
                return new HoldPlacementResult("not_found", operationId);
            }

            organizations.Add(organizationId, organization);
        }
        var staff = await context.StaffUsers.FromSqlInterpolated(
                $"SELECT * FROM [asap].[StaffUser] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {actor.Id}")
            .SingleOrDefaultAsync(cancellationToken);
        if (staff is null || !organizations[1].IsActive || !IsCurrentSuperAdmin(actor, staff))
        {
            return new HoldPlacementResult("hold_resolution_forbidden", operationId);
        }
        var request = await context.TitleRequests.FromSqlInterpolated(
                $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {preOperation.TitleRequestId}")
            .SingleAsync(cancellationToken);
        var operation = await context.HoldPlacementOperations.FromSqlInterpolated(
                $"SELECT * FROM [asap].[HoldPlacementOperation] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {operationId}")
            .SingleAsync(cancellationToken);
        var now = await SqlClockAsync(context, cancellationToken);
        if (!operation.RowVersion.SequenceEqual(expectedVersion) ||
            !request.RowVersion.SequenceEqual(expectedRequestVersion))
        {
            return new HoldPlacementResult("stale_version", operationId);
        }
        if (request.Id != preRequest.Id || request.LibraryOrganizationId != preRequest.LibraryOrganizationId ||
            operation.TitleRequestId != request.Id || request.Status != RequestStatus.PendingHold ||
            !string.Equals(request.Barcode, operation.PatronBarcodeSnapshot, StringComparison.Ordinal) ||
            !SameBibIdentity(request.BibId, operation.BibIdSnapshot))
        {
            return new HoldPlacementResult("request_state_conflict", operationId);
        }
        if (operation.State != HoldOperationState.OperatorRequired || operation.CompletedUtc.HasValue)
        {
            return new HoldPlacementResult("hold_resolution_not_allowed", operationId);
        }
        if (operation.OwnerToken.HasValue && operation.LeaseExpiresUtc > now)
        {
            return new HoldPlacementResult("hold_operation_owned", operationId);
        }
        var finalMarkedMutation = operation.Phase is HoldOperationPhase.CreateStarted or HoldOperationPhase.ReplyStarted;
        if (finalMarkedMutation &&
            (!input.OriginalExecutorExcluded || !input.ExecutorExclusionAttested ||
             exclusionReference is null or { Length: > 1000 } ||
             exclusionExplanation is null or { Length: > 2000 }))
        {
            return new HoldPlacementResult("original_executor_not_excluded", operationId);
        }
        if (serverFencedNeverDispatched &&
            (operation.Phase != HoldOperationPhase.Acquired || operation.CreateStartedUtc.HasValue || operation.ReplyStartedUtc.HasValue))
        {
            return new HoldPlacementResult("unsupported_resolution_evidence", operationId);
        }
        if (!serverFencedNeverDispatched && operation.Phase == HoldOperationPhase.Acquired ||
            outcome == "not_performed" && operation.PolarisHoldId is not null)
        {
            return new HoldPlacementResult("unsupported_resolution_evidence", operationId);
        }
        if (provenFinalHoldId is not null && operation.PolarisHoldId is not null &&
            provenFinalHoldId != operation.PolarisHoldId)
        {
            return new HoldPlacementResult("hold_identity_conflict", operationId);
        }

        var epochBefore = operation.ExecutionEpoch;
        var epochAfter = checked(epochBefore + 1);
        var resolutionOwnerToken = Guid.NewGuid();
        var beforeState = new
        {
            operation.State,
            operation.Phase,
            operation.ResultCode,
            operation.OutcomeEvidenceKind,
            operation.LastErrorCode,
            operation.PolarisHoldId,
            ownerToken = operation.OwnerToken?.ToString(),
            operation.LeaseExpiresUtc
        };
        var afterState = outcome == HoldOperationState.Succeeded ? HoldOperationState.Succeeded : HoldOperationState.NoHold;
        var afterPhase = outcome == HoldOperationState.Succeeded ? HoldOperationPhase.ResultRecorded : operation.Phase;
        var outcomeEvidenceKind = serverFencedNeverDispatched
            ? "server_verified:fenced_never_dispatched"
            : $"operator_verified:{evidenceKind}";
        var details = AddOperatorResolution(
            operation.DetailJson,
            JsonSerializer.SerializeToNode(new
            {
                operationId = operation.Id,
                titleRequestId = request.Id,
                attemptNumber = operation.AttemptNumber,
                phase = operation.Phase,
                frozenPatronBarcodeSha256 = Fingerprint(operation.PatronBarcodeSnapshot),
                frozenBibId = operation.BibIdSnapshot,
                operationVersion = input.Version,
                requestVersion = input.RequestVersion,
                executionEpochBefore = epochBefore,
                executionEpochAfter = epochAfter,
                resolutionOwnerToken,
                verification = serverFencedNeverDispatched ? "server_journal_fence" : "operator_attested_external_evidence",
                outcome,
                reason,
                evidenceKind,
                evidenceReference,
                operationSpecificProofAttested = !serverFencedNeverDispatched && input.OperationSpecificProofAttested,
                proofSource = serverFencedNeverDispatched ? null : proofSource,
                causalConnection = serverFencedNeverDispatched ? null : causalConnection,
                provenFinalHoldId,
                originalExecutorExcluded = finalMarkedMutation && input.OriginalExecutorExcluded,
                executorExclusionAttested = finalMarkedMutation && input.ExecutorExclusionAttested,
                executorExclusionReference = finalMarkedMutation ? exclusionReference : null,
                executorExclusionExplanation = finalMarkedMutation ? exclusionExplanation : null,
                resolvedByStaffUserId = actor.Id,
                resolvedBy = actor.DisplayName ?? actor.UserPrincipalName,
                resolvedUtc = now,
                before = beforeState,
                after = new
                {
                    state = afterState,
                    phase = afterPhase,
                    resultCode = outcome == HoldOperationState.Succeeded ? "success" : "definitive_no_effect",
                    outcomeEvidenceKind,
                    polarisHoldId = provenFinalHoldId ?? operation.PolarisHoldId,
                    ownerToken = (string?)null,
                    leaseExpiresUtc = (DateTime?)null,
                    completedUtc = now
                }
            })!.AsObject());
        operation.ExecutionEpoch = epochAfter;
        operation.OwnerToken = resolutionOwnerToken;
        operation.LeaseExpiresUtc = now.Add(LeaseDuration);
        await context.SaveChangesAsync(cancellationToken);

        operation.DetailJson = details;
        operation.OutcomeEvidenceKind = outcomeEvidenceKind;
        operation.LastErrorCode = null;
        operation.OwnerToken = null;
        operation.LeaseExpiresUtc = null;
        operation.CompletedUtc = now;

        if (outcome == HoldOperationState.Succeeded)
        {
            if (provenFinalHoldId is not null)
            {
                operation.PolarisHoldId = provenFinalHoldId;
            }

            operation.State = HoldOperationState.Succeeded;
            operation.Phase = HoldOperationPhase.ResultRecorded;
            operation.ResultCode = "success";
            operation.LastErrorCode = operation.PolarisHoldId is null ? "hold_identity_unavailable" : null;
            request.Status = RequestStatus.HoldPlaced;
            request.CloseReason = null;
            request.UpdatedUtc = now;
            const string note = "Hold placement confirmed by operator resolution.";
            request.Notes = AppendNote(request.Notes, note);
            context.TitleRequestEvents.Add(new TitleRequestEvent
            {
                TitleRequestId = request.Id,
                EventType = RequestStatus.HoldPlaced,
                Status = RequestStatus.HoldPlaced,
                ActorType = StaffRole.Staff,
                StaffUserId = actor.Id,
                ActorName = actor.DisplayName ?? actor.UserPrincipalName,
                Message = note,
                MetadataJson = details,
                CreatedUtc = now
            });
            pendingOutbox = await AddPatronHoldOutboxAsync(
                context,
                request,
                operation,
                patron,
                readiness.IsConfigured,
                now,
                cancellationToken);
        }
        else
        {
            operation.State = HoldOperationState.NoHold;
            operation.ResultCode = "definitive_no_effect";
            context.TitleRequestEvents.Add(new TitleRequestEvent
            {
                TitleRequestId = request.Id,
                EventType = "hold_operation_resolved_not_performed",
                Status = request.Status,
                ActorType = StaffRole.Staff,
                StaffUserId = actor.Id,
                ActorName = actor.DisplayName ?? actor.UserPrincipalName,
                Message = "Hold operation resolved as not performed.",
                MetadataJson = details,
                CreatedUtc = now
            });
        }
        context.AdministrativeAudits.Add(new AdministrativeAudit
        {
            ActorStaffUserId = actor.Id,
            ActorName = actor.DisplayName ?? actor.UserPrincipalName,
            OrganizationId = request.LibraryOrganizationId,
            Action = outcome == HoldOperationState.Succeeded ? "hold_operation_resolved_succeeded" : "hold_operation_resolved_not_performed",
            TargetType = "hold_placement_operation",
            TargetId = operation.Id.ToString(),
            DetailsJson = details,
            CreatedUtc = now
        });
        await context.SaveChangesAsync(cancellationToken);
        outboxId = pendingOutbox?.Status == "pending" ? pendingOutbox.Id : null;
        await transaction.CommitAsync(cancellationToken);
        var notificationStatus = pendingOutbox is null ? "not_applicable" :
            pendingOutbox.Status == "pending" ? "queued" : "suppressed";
        var notificationReason = pendingOutbox?.SuppressionReason;
        if (outboxId.HasValue && !DispatchCommittedOutbox(outboxId.Value, request.Id, cancellationToken))
        {
            notificationStatus = "dispatch_failed";
            notificationReason = "queue_unavailable";
        }
        return new HoldPlacementResult("resolved", operationId, request.Status,
            notificationStatus, notificationReason);
    }

    internal async Task<HoldPlacementResult> RecordCompletedIdentityAsync(
        long operationId,
        byte[] expectedRequestVersion,
        byte[] expectedOperationVersion,
        ProvenHoldIdentityEvidence evidence,
        CancellationToken cancellationToken)
    {
        var holdRequestId = evidence.HoldRequestId;
        var evidenceReference = Clean(evidence.EvidenceReference);
        if (expectedRequestVersion.Length == 0 || expectedOperationVersion.Length == 0 ||
            holdRequestId <= 0 ||
            evidenceReference is null or { Length: > 1000 })
        {
            return new HoldPlacementResult("invalid_identity_evidence", operationId);
        }

        HoldPlacementOperation? preOperation;
        TitleRequest? preRequest;
        await using (var preContext = await contextFactory.CreateDbContextAsync(cancellationToken))
        {
            preOperation = await preContext.HoldPlacementOperations.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == operationId, cancellationToken);
            preRequest = preOperation is null
                ? null
                : await preContext.TitleRequests.AsNoTracking()
                    .SingleOrDefaultAsync(item => item.Id == preOperation.TitleRequestId, cancellationToken);
        }
        if (preOperation is null || preRequest is null)
        {
            return new HoldPlacementResult("not_found", operationId);
        }

        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(
            IsolationLevel.ReadCommitted,
            cancellationToken);
        var organization = await context.Organizations.FromSqlInterpolated(
                $"SELECT * FROM [asap].[Organization] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {preRequest.LibraryOrganizationId}")
            .SingleOrDefaultAsync(cancellationToken);
        if (organization is null || !OrganizationAuthority.IsActiveLibrary(organization))
        {
            return new HoldPlacementResult("organization_inactive", operationId);
        }
        var request = await context.TitleRequests.FromSqlInterpolated(
                $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {preRequest.Id}")
            .SingleOrDefaultAsync(cancellationToken);
        if (request is null || request.LibraryOrganizationId != organization.Id)
        {
            return new HoldPlacementResult("hold_identity_association_changed", operationId);
        }
        var operation = await context.HoldPlacementOperations.FromSqlInterpolated(
                $"SELECT * FROM [asap].[HoldPlacementOperation] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {operationId}")
            .SingleOrDefaultAsync(cancellationToken);
        if (operation is null || operation.TitleRequestId != request.Id)
        {
            return new HoldPlacementResult("hold_identity_association_changed", operationId);
        }
        if (!request.RowVersion.SequenceEqual(expectedRequestVersion) ||
            !operation.RowVersion.SequenceEqual(expectedOperationVersion))
        {
            return new HoldPlacementResult("stale_version", operationId);
        }
        if (operation.PolarisHoldId is not null)
        {
            return new HoldPlacementResult("hold_identity_already_recorded", operationId);
        }

        var latestSucceededAttempt = await context.HoldPlacementOperations
            .Where(item => item.TitleRequestId == request.Id && item.State == HoldOperationState.Succeeded)
            .Select(item => (int?)item.AttemptNumber)
            .MaxAsync(cancellationToken);
        if (operation.State != HoldOperationState.Succeeded || operation.Phase != HoldOperationPhase.ResultRecorded ||
            operation.ResultCode != "success" || !operation.CompletedUtc.HasValue ||
            operation.OwnerToken.HasValue || operation.LeaseExpiresUtc.HasValue ||
            latestSucceededAttempt != operation.AttemptNumber)
        {
            return new HoldPlacementResult("hold_identity_not_enrichable", operationId);
        }
        if (request.Status != RequestStatus.HoldPlaced ||
            request.Barcode != operation.PatronBarcodeSnapshot ||
            !SameBibIdentity(request.BibId, operation.BibIdSnapshot))
        {
            return new HoldPlacementResult("hold_identity_association_changed", operationId);
        }

        operation.PolarisHoldId = holdRequestId;
        operation.OutcomeEvidenceKind = "authoritative_provider_operation_correlation";
        operation.LastErrorCode = null;
        operation.DetailJson = AddIdentityEvidence(operation.DetailJson, evidenceReference);
        try
        {
            await context.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateConcurrencyException)
        {
            return new HoldPlacementResult("stale_version", operationId);
        }
        await transaction.CommitAsync(cancellationToken);
        return new HoldPlacementResult("updated", operationId);
    }

    private async Task<AcquisitionResult> AcquireAsync(
        CurrentStaff? actor,
        long requestId,
        byte[] expectedVersion,
        string? queueName,
        int? queueScope,
        byte[]? expectedQueueVersion,
        CancellationToken cancellationToken,
        StaffIdentityEvidence? manualActorEvidence = null)
    {
        TitleRequest? snapshot;
        await using (var preflightContext = await contextFactory.CreateDbContextAsync(cancellationToken))
        {
            snapshot = await preflightContext.TitleRequests.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == requestId, cancellationToken);
        }

        if (snapshot is null || actor is not null && !TitleRequestViewService.CanAccess(actor, snapshot.LibraryOrganizationId))
        {
            return new AcquisitionResult("not_found");
        }

        PatronSnapshot verifiedPatron;
        try
        {
            verifiedPatron = await patronProvider.RefreshAsync(
                snapshot.Barcode, snapshot.LibraryOrganizationId, cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (PolarisOperationalException)
        {
            return new AcquisitionResult("hold_provider_error");
        }

        var barcodeAliases = verifiedPatron.KnownBarcodeAliases;
        if (verifiedPatron.PatronId <= 0 || barcodeAliases.Count == 0 ||
            !barcodeAliases.Contains(snapshot.Barcode, StringComparer.OrdinalIgnoreCase) ||
            snapshot.PatronIdSnapshot is > 0 && snapshot.PatronIdSnapshot.Value != verifiedPatron.PatronId)
        {
            return new AcquisitionResult("patron_identity_changed");
        }

        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken);
        if (!await PatronMutationLock.TryAcquireAsync(
                (SqlConnection)context.Database.GetDbConnection(), (SqlTransaction)transaction.GetDbTransaction(),
                verifiedPatron.PatronId, barcodeAliases, cancellationToken))
        {
            return new AcquisitionResult("hold_operation_incomplete");
        }
        if (!await LockAuthorityOrganizationsAsync(
                context,
                true,
                snapshot.LibraryOrganizationId,
                cancellationToken,
                [verifiedPatron.HomeLibraryOrganizationId]))
        {
            return new AcquisitionResult("patron_scope_changed");
        }
        var organization = await context.Organizations.FromSqlInterpolated(
                $"SELECT * FROM [asap].[Organization] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {snapshot.LibraryOrganizationId}")
            .SingleOrDefaultAsync(cancellationToken);
        if (organization is null || !OrganizationAuthority.IsActiveLibrary(organization))
        {
            return new AcquisitionResult("organization_inactive");
        }

        var staff = actor is null
            ? null
            : await context.StaffUsers.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[StaffUser] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {actor.Id}")
                .SingleOrDefaultAsync(cancellationToken);
        if (actor is not null && (staff is null || !IsCurrentAndEligible(actor, staff, snapshot.LibraryOrganizationId) ||
                                  !IsLockedActorOrganizationActive(context, staff)))
        {
            return new AcquisitionResult("staff_scope_forbidden");
        }
        if (manualActorEvidence is not null)
        {
            var manualStaff = await context.StaffUsers.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[StaffUser] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {manualActorEvidence.StaffUserId}")
                .SingleOrDefaultAsync(cancellationToken);
            var permitted = manualStaff is not null &&
                IsManualEvidenceEligible(manualActorEvidence, manualStaff, snapshot.LibraryOrganizationId) &&
                IsLockedActorOrganizationActive(context, manualStaff);
            if (!permitted)
            {
                return new AcquisitionResult("staff_scope_forbidden");
            }
        }
        var request = await context.TitleRequests.FromSqlInterpolated(
                $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {requestId}")
            .SingleOrDefaultAsync(cancellationToken);
        if (request is null || request.LibraryOrganizationId != snapshot.LibraryOrganizationId ||
            request.Barcode != snapshot.Barcode || request.PatronIdSnapshot != snapshot.PatronIdSnapshot)
        {
            return new AcquisitionResult("not_found");
        }
        if (request.PatronIdSnapshot is > 0 &&
            request.PatronIdSnapshot != verifiedPatron.PatronId)
        {
            return new AcquisitionResult("patron_identity_changed");
        }
        if (!request.RowVersion.SequenceEqual(expectedVersion))
        {
            return new AcquisitionResult("stale_version");
        }

        if (request.Status != RequestStatus.PendingHold || !request.AutoHold)
        {
            return new AcquisitionResult("hold_not_eligible");
        }

        if (await context.HoldPlacementOperations.AnyAsync(item =>
                item.TitleRequestId == request.Id && item.State == HoldOperationState.Succeeded, cancellationToken))
        {
            return new AcquisitionResult("hold_history_retained");
        }

        if (!await IsPatronEligibleForRequestLibraryAsync(
                context,
                request.LibraryOrganizationId,
                verifiedPatron,
                allowInactiveAcquiredRecovery: false,
                request.PatronOrganizationId,
                cancellationToken))
        {
            return new AcquisitionResult("patron_scope_changed");
        }

        if (request.BibId is not > 0)
        {
            return new AcquisitionResult("bib_required");
        }
        var bibId = request.BibId.Value;
        if (!request.HasTrustedBib)
        {
            return new AcquisitionResult("bib_unverified");
        }

        if (string.IsNullOrWhiteSpace(request.Barcode))
        {
            return new AcquisitionResult("patron_barcode_missing");
        }

        var barcodeAliasesJson = JsonSerializer.Serialize(barcodeAliases);
        var pickupPending = await context.Database.SqlQuery<int>($"""
            SELECT COUNT(*) AS [Value] FROM [asap].[PickupPreferenceOperation]
            WHERE ([PatronId] = {verifiedPatron.PatronId} OR [Barcode] IN
                (SELECT [value] FROM OPENJSON({barcodeAliasesJson})))
              AND [CompletedUtc] IS NULL
            """).SingleAsync(cancellationToken);
        if (pickupPending != 0)
        {
            return new AcquisitionResult("pickup_reconciliation_required");
        }

        var existing = await context.HoldPlacementOperations.FromSqlInterpolated(
                $"SELECT * FROM [asap].[HoldPlacementOperation] WITH (UPDLOCK,HOLDLOCK) WHERE [TitleRequestId] = {requestId} AND [CompletedUtc] IS NULL")
            .SingleOrDefaultAsync(cancellationToken);
        if (existing is not null)
        {
            return new AcquisitionResult("hold_operation_incomplete", existing.Id);
        }

        var otherActiveRequests = await context.TitleRequests.AsNoTracking()
            .Where(item => item.LibraryOrganizationId == request.LibraryOrganizationId &&
                (item.PatronIdSnapshot == verifiedPatron.PatronId ||
                 item.PatronIdSnapshot == null && barcodeAliases.Contains(item.Barcode)) && item.Id != request.Id &&
                (item.Status == RequestStatus.PendingHold || item.Status == RequestStatus.HoldPlaced) && item.BibId != null)
            .OrderBy(item => item.Id)
            .Select(item => new { item.Id, item.Title, item.Status, item.BibId })
            .ToListAsync(cancellationToken);
        var duplicate = otherActiveRequests.FirstOrDefault(other => SameBibIdentity(other.BibId, request.BibId.Value));
        if (duplicate is not null)
        {
            return new AcquisitionResult("duplicate_open_request", Duplicate:
                new TitleRequestDuplicateConflict(duplicate.Id, duplicate.Title, duplicate.Status,
                    duplicate.BibId!.Value, "bibid"));
        }
        var attempt = await context.HoldPlacementOperations
            .Where(item => item.TitleRequestId == requestId)
            .Select(item => (int?)item.AttemptNumber)
            .MaxAsync(cancellationToken) ?? 0;
        var settings = await EffectiveWorkflowAsync(context, request.LibraryOrganizationId, cancellationToken);
        if (settings.PendingHoldTimeoutEnabled == true && settings.PendingHoldTimeoutDays.HasValue &&
            TimeoutSemantics.IsExpired(
                request.UpdatedUtc,
                timeProvider.GetUtcNow(),
                businessTimeZone,
                settings.PendingHoldTimeoutDays.Value))
        {
            return new AcquisitionResult("hold_timeout_due");
        }

        if (queueName is not null)
        {
            var progress = await context.QueueProgress.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[QueueProgress] WITH (UPDLOCK,HOLDLOCK) WHERE [QueueName] = {queueName} AND [ScopeOrganizationId] = {QueueProgressService.NormalizeScope(queueScope)}")
                .SingleOrDefaultAsync(cancellationToken);
            if (progress is null || expectedQueueVersion is null ||
                !progress.RowVersion.SequenceEqual(expectedQueueVersion))
            {
                return new AcquisitionResult("stale_progress_fence");
            }
        }

        var now = await SqlClockAsync(context, cancellationToken);
        var token = Guid.NewGuid();
        var operation = new HoldPlacementOperation
        {
            TitleRequestId = request.Id,
            PatronBarcodeSnapshot = request.Barcode,
            PatronIdSnapshot = request.PatronIdSnapshot ?? verifiedPatron.PatronId,
            BibIdSnapshot = bibId,
            RequestingOrganizationIdSnapshot = verifiedPatron.PatronOrganizationId,
            AttemptNumber = checked(attempt + 1),
            State = HoldOperationState.InProgress,
            Phase = HoldOperationPhase.Acquired,
            OwnerToken = token,
            ExecutionEpoch = 1,
            LeaseExpiresUtc = now.Add(LeaseDuration),
            RequestStartedUtc = now
        };
        context.HoldPlacementOperations.Add(operation);
        await context.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return new AcquisitionResult(HoldOperationPhase.Acquired, operation.Id, new OwnedOperation(operation.Id, token, 1));
    }

    private async Task<HoldPlacementResult> ExecuteOwnedAsync(
        OwnedOperation owner,
        CurrentStaff? actor,
        StaffIdentityEvidence? manualActorEvidence,
        CancellationToken cancellationToken)
    {
        var operation = await LoadOperationAsync(owner.Id, cancellationToken);
        if (operation is null || operation.CompletedUtc.HasValue)
        {
            return new HoldPlacementResult("operation_not_available", owner.Id);
        }

        if (operation.Phase == HoldOperationPhase.ResultRecorded)
        {
            return await CompleteRecordedResultAsync(owner, actor, null, cancellationToken, manualActorEvidence);
        }
        if (operation.Phase == HoldOperationPhase.ReplyReady)
        {
            return await ExecuteReplyAsync(owner, actor, null, cancellationToken, manualActorEvidence);
        }
        if (operation.Phase is HoldOperationPhase.CreateStarted or HoldOperationPhase.ReplyStarted)
        {
            return await ObserveMarkedAmbiguityAsync(owner, cancellationToken);
        }
        if (operation.Phase != HoldOperationPhase.Acquired)
        {
            return new HoldPlacementResult("operation_phase_invalid", owner.Id);
        }

        var sourceError = await AcquiredSourceErrorAsync(operation, cancellationToken);
        if (sourceError is not null)
        {
            return await RequireOperatorAsync(owner, sourceError, cancellationToken)
                ? new HoldPlacementResult(sourceError, owner.Id)
                : new HoldPlacementResult("operation_ownership_lost", owner.Id);
        }

        var organizationId = await RequestOrganizationAsync(operation.TitleRequestId, cancellationToken);
        PatronSnapshot patron;
        IReadOnlyList<PolarisHoldSnapshot> holds;
        try
        {
            patron = await CallWithLeaseAsync(owner, token => patronProvider.RefreshAsync(operation.PatronBarcodeSnapshot, organizationId, token), cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            if (operation.PatronIdSnapshot is > 0 && patron.PatronId != operation.PatronIdSnapshot.Value)
            {
                await RequireOperatorAsync(owner, "patron_identity_changed", cancellationToken);
                return new HoldPlacementResult("patron_identity_changed", owner.Id);
            }
            holds = await CallWithLeaseAsync(owner, token => staffPolarisProvider.GetPatronHoldsAsync(operation.PatronBarcodeSnapshot, organizationId, token), cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
        }
        catch (OwnershipLostException)
        {
            return new HoldPlacementResult("operation_ownership_lost", owner.Id);
        }
        catch (Exception exception) when (exception is PolarisOperationalException or ProviderCallTimeoutException)
        {
            using var outcomePersistenceTimeout = new CancellationTokenSource(ProviderOutcomePersistenceTimeout);
            await FinishWithoutDispatchAsync(
                owner,
                "failed",
                "provider_precheck_failed",
                exception is ProviderCallTimeoutException ? "provider_timeout" : "provider_read_error",
                outcomePersistenceTimeout.Token);
            return new HoldPlacementResult("hold_provider_error", owner.Id);
        }

        var activeSameBib = ActiveSameBibHolds(holds, operation.BibIdSnapshot);
        if (activeSameBib.Count == 1)
        {
            if (!await RecordAdoptionAsync(owner, patron, activeSameBib[0], cancellationToken))
            {
                return new HoldPlacementResult("operation_ownership_lost", owner.Id);
            }
            return await CompleteRecordedResultAsync(owner, actor, patron, cancellationToken, manualActorEvidence);
        }
        if (activeSameBib.Count > 1)
        {
            await RequireOperatorAsync(owner, "existing_hold_identity_ambiguous", cancellationToken);
            return new HoldPlacementResult("hold_identity_ambiguous", owner.Id);
        }

        IReadOnlyList<PickupBranch> eligiblePickupBranches;
        try
        {
            // Hold routing is resolved from the last live patron read immediately
            // before the durable create marker. The earlier read is for identity
            // verification before inspecting existing holds.
            patron = await CallWithLeaseAsync(
                owner,
                token => patronProvider.RefreshAsync(operation.PatronBarcodeSnapshot, organizationId, token),
                cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            if (patron.PatronId <= 0 ||
                operation.PatronIdSnapshot is > 0 && patron.PatronId != operation.PatronIdSnapshot.Value)
            {
                await FinishWithoutDispatchAsync(owner, "failed", "patron_identity_changed", "patron_identity_changed", cancellationToken);
                return new HoldPlacementResult("patron_identity_changed", owner.Id);
            }
            eligiblePickupBranches = await CallWithLeaseAsync(
                owner,
                token => patronProvider.GetPickupBranchesAsync(patron, organizationId, token),
                cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
        }
        catch (OwnershipLostException)
        {
            return new HoldPlacementResult("operation_ownership_lost", owner.Id);
        }
        catch (Exception exception) when (exception is PolarisOperationalException or ProviderCallTimeoutException)
        {
            using var outcomePersistenceTimeout = new CancellationTokenSource(ProviderOutcomePersistenceTimeout);
            await FinishWithoutDispatchAsync(
                owner,
                "failed",
                "provider_precheck_failed",
                exception is ProviderCallTimeoutException ? "provider_timeout" : "provider_read_error",
                outcomePersistenceTimeout.Token);
            return new HoldPlacementResult("hold_provider_error", owner.Id);
        }

        var pickup = ResolveHoldPickup(patron, eligiblePickupBranches);
        if (pickup.BranchId is not > PolarisConfigurationValidation.SystemOrganizationId)
        {
            await FinishWithoutDispatchAsync(
                owner,
                HoldOperationState.NoHold,
                pickup.ErrorCode!,
                pickup.ErrorCode,
                cancellationToken);
            return new HoldPlacementResult(pickup.ErrorCode!, owner.Id);
        }

        PolarisSettings? settings;
        await using (var context = await contextFactory.CreateDbContextAsync(cancellationToken))
        {
            settings = await context.PolarisSettings.AsNoTracking()
                .SingleOrDefaultAsync(item => item.OrganizationId == 1, cancellationToken);
        }
        if (settings?.WorkstationId is not > 0 ||
            settings.SystemPolarisUserId is not > 0)
        {
            await FinishWithoutDispatchAsync(owner, "failed", "polaris_mutation_settings_missing", "polaris_settings_missing", cancellationToken);
            return new HoldPlacementResult("polaris_settings_missing", owner.Id);
        }

        var createStart = await MarkCreateStartedAsync(
            owner, actor, manualActorEvidence, patron, pickup.BranchId.Value,
            eligiblePickupBranches.FirstOrDefault(branch => branch.Id == pickup.BranchId.Value)?.Label,
            organizationId, settings, activeSameBib, cancellationToken);
        if (createStart != "started")
        {
            return new HoldPlacementResult(createStart, owner.Id);
        }

        HoldProviderResult createResult;
        var createOutcomeRecorded = false;
        var createProviderFailureObserved = false;
        try
        {
            createResult = await CallWithLeaseAsync(
                owner,
                async token =>
                {
                    var result = await staffPolarisProvider.CreateHoldAsync(new HoldCreateCommand(
                        patron.PatronId,
                        operation.BibIdSnapshot,
                        pickup.BranchId.Value,
                        patron.PatronOrganizationId,
                        settings.WorkstationId.Value,
                        settings.SystemPolarisUserId.Value), token);
                    if (!await PersistCreateResultAsync(owner, result))
                    {
                        throw new OwnershipLostException();
                    }
                    createOutcomeRecorded = true;
                    return result;
                },
                cancellationToken,
                markerRenewedLease: true);
        }
        catch (OwnershipLostException)
        {
            return new HoldPlacementResult("operation_ownership_lost", owner.Id,
                ProviderOutcomeRecorded: createOutcomeRecorded);
        }
        catch (ProviderCallTimeoutException) when (!createOutcomeRecorded)
        {
            createResult = AmbiguousResult("create_provider_timeout", "provider_timeout");
            createProviderFailureObserved = true;
        }
        catch (PolarisMutationNotDispatchedException exception) when (!createOutcomeRecorded)
        {
            return await FinishLocalFailureAsync(owner, exception, HoldOperationPhase.CreateStarted);
        }
        catch (PolarisOperationalException exception) when (!createOutcomeRecorded)
        {
            createResult = AmbiguousResult("create_provider_exception", SafeProviderErrorCode(exception));
            createProviderFailureObserved = true;
        }

        if (!createOutcomeRecorded)
        {
            if (!await PersistCreateResultAsync(owner, createResult))
            {
                return new HoldPlacementResult("operation_ownership_lost", owner.Id);
            }
            createOutcomeRecorded = true;
        }

        if (createProviderFailureObserved && cancellationToken.IsCancellationRequested)
        {
            using var outcomeResolutionTimeout = new CancellationTokenSource(ProviderOutcomePersistenceTimeout);
            return await ObserveMarkedAmbiguityAsync(owner, outcomeResolutionTimeout.Token);
        }
        cancellationToken.ThrowIfCancellationRequested();

        return createResult.Outcome switch
        {
            HoldProviderOutcome.ReplyRequired => await ExecuteReplyAsync(owner, actor, patron, cancellationToken, manualActorEvidence),
            HoldProviderOutcome.FinalSuccess or HoldProviderOutcome.DefinitiveNoEffect =>
                await CompleteRecordedResultAsync(owner, actor, patron, cancellationToken, manualActorEvidence),
            _ => await ObserveMarkedAmbiguityAsync(owner, cancellationToken)
        };
    }

    private async Task<string?> AcquiredSourceErrorAsync(
        HoldPlacementOperation operation,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var request = await context.TitleRequests.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == operation.TitleRequestId, cancellationToken);
        if (request is null || request.Status != RequestStatus.PendingHold || !request.AutoHold ||
            !SameBibIdentity(request.BibId, operation.BibIdSnapshot) || request.Barcode != operation.PatronBarcodeSnapshot)
        {
            return "hold_not_eligible";
        }
        if (request.PatronIdSnapshot is > 0 && request.PatronIdSnapshot != operation.PatronIdSnapshot)
        {
            return "patron_identity_changed";
        }
        if (await context.HoldPlacementOperations.AnyAsync(item =>
                item.TitleRequestId == request.Id && item.State == HoldOperationState.Succeeded, cancellationToken))
        {
            return "hold_history_retained";
        }
        return request.HasTrustedBib ? null : "bib_unverified";
    }

    private async Task<HoldPlacementResult> ExecuteReplyAsync(
        OwnedOperation owner,
        CurrentStaff? actor,
        PatronSnapshot? patron,
        CancellationToken cancellationToken,
        StaffIdentityEvidence? manualActorEvidence = null)
    {
        var operation = await LoadOperationAsync(owner.Id, cancellationToken);
        if (operation is null || operation.Phase != HoldOperationPhase.ReplyReady ||
            operation.PolarisRequestGuid is null || operation.PolarisRequestGuid == Guid.Empty ||
            string.IsNullOrWhiteSpace(operation.TxnGroupQualifier) ||
            string.IsNullOrWhiteSpace(operation.TxnQualifier) ||
            operation.RequestingOrganizationIdSnapshot is not > PolarisConfigurationValidation.SystemOrganizationId)
        {
            await RequireOperatorAsync(owner, "reply_context_missing", cancellationToken);
            return new HoldPlacementResult("hold_operator_required", owner.Id);
        }
        var replyStart = await MarkReplyStartedAsync(owner, actor, manualActorEvidence, cancellationToken);
        if (replyStart != "started")
        {
            return new HoldPlacementResult(replyStart, owner.Id, ProviderOutcomeRecorded: true);
        }

        HoldProviderResult replyResult;
        var replyOutcomeRecorded = false;
        var replyProviderFailureObserved = false;
        try
        {
            replyResult = await CallWithLeaseAsync(
                owner,
                async token =>
                {
                    var result = await staffPolarisProvider.ReplyToHoldAsync(new HoldReplyCommand(
                        operation.PolarisRequestGuid.Value,
                        operation.TxnGroupQualifier,
                        operation.TxnQualifier,
                        operation.RequestingOrganizationIdSnapshot.Value), token);
                    if (!await PersistReplyResultAsync(owner, result))
                    {
                        throw new OwnershipLostException();
                    }
                    replyOutcomeRecorded = true;
                    return result;
                },
                cancellationToken,
                markerRenewedLease: true);
        }
        catch (OwnershipLostException)
        {
            return new HoldPlacementResult("operation_ownership_lost", owner.Id,
                ProviderOutcomeRecorded: replyOutcomeRecorded);
        }
        catch (ProviderCallTimeoutException) when (!replyOutcomeRecorded)
        {
            replyResult = AmbiguousResult("reply_provider_timeout", "provider_timeout") with
            {
                RequestGuid = operation.PolarisRequestGuid,
                TxnGroupQualifier = operation.TxnGroupQualifier,
                TxnQualifier = operation.TxnQualifier
            };
            replyProviderFailureObserved = true;
        }
        catch (PolarisOperationalException exception) when (!replyOutcomeRecorded)
        {
            replyResult = AmbiguousResult("reply_provider_exception", SafeProviderErrorCode(exception)) with
            {
                RequestGuid = operation.PolarisRequestGuid,
                TxnGroupQualifier = operation.TxnGroupQualifier,
                TxnQualifier = operation.TxnQualifier
            };
            replyProviderFailureObserved = true;
        }
        catch (PolarisMutationNotDispatchedException exception) when (!replyOutcomeRecorded)
        {
            return await FinishLocalFailureAsync(owner, exception, HoldOperationPhase.ReplyStarted);
        }

        if (!replyOutcomeRecorded)
        {
            if (!await PersistReplyResultAsync(owner, replyResult))
            {
                return new HoldPlacementResult("operation_ownership_lost", owner.Id);
            }
            replyOutcomeRecorded = true;
        }

        if (replyProviderFailureObserved && cancellationToken.IsCancellationRequested)
        {
            using var outcomeResolutionTimeout = new CancellationTokenSource(ProviderOutcomePersistenceTimeout);
            return await ObserveMarkedAmbiguityAsync(owner, outcomeResolutionTimeout.Token);
        }
        cancellationToken.ThrowIfCancellationRequested();
        return replyResult.Outcome switch
        {
            HoldProviderOutcome.FinalSuccess or HoldProviderOutcome.DefinitiveNoEffect =>
                await CompleteRecordedResultAsync(owner, actor, patron, cancellationToken, manualActorEvidence),
            _ => await ObserveMarkedAmbiguityAsync(owner, cancellationToken)
        };
    }

    private async Task<string> MarkCreateStartedAsync(
        OwnedOperation owner,
        CurrentStaff? actor,
        StaffIdentityEvidence? manualActorEvidence,
        PatronSnapshot patron,
        int pickupBranchId,
        string? pickupBranchName,
        int organizationId,
        PolarisSettings settings,
        IReadOnlyList<PolarisHoldSnapshot> baseline,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var detail = JsonSerializer.Serialize(new
        {
            preexistingHoldIds = baseline.Select(item => item.HoldRequestId).Order().ToArray(),
            pickupBranchId,
            pickupBranchName = Clean(pickupBranchName)
        });
        return await MarkProviderStartedAsync(
            context, owner, actor, manualActorEvidence, HoldOperationPhase.Acquired,
            async () => await context.Database.ExecuteSqlInterpolatedAsync(
            $"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [Phase] = N'create_started', [CreateStartedUtc] = SYSUTCDATETIME(),
                [LeaseExpiresUtc] = DATEADD(minute, 2, SYSUTCDATETIME()),
                [PatronIdSnapshot] = {patron.PatronId},
                [PickupBranchIdSnapshot] = {pickupBranchId},
                [RequestingOrganizationIdSnapshot] = {patron.PatronOrganizationId},
                [WorkstationIdSnapshot] = {settings.WorkstationId},
                [PolarisUserIdSnapshot] = {settings.SystemPolarisUserId},
                [DetailJson] = {detail}
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [State] = N'in_progress' AND [Phase] = N'acquired'
              AND EXISTS (SELECT 1 FROM [asap].[TitleRequest] AS request
                  WHERE request.[Id] = [TitleRequestId] AND request.[Status] = N'pending_hold'
                    AND request.[AutoHold] = 1 AND request.[HasTrustedBib] = 1
                    AND request.[LibraryOrganizationId] = {organizationId}
                    AND (request.[PatronIdSnapshot] IS NULL OR request.[PatronIdSnapshot] = {patron.PatronId})
                    AND NOT EXISTS (SELECT 1 FROM [asap].[HoldPlacementOperation] AS successful
                        WHERE successful.[TitleRequestId] = request.[Id] AND successful.[State] = N'succeeded')
                    AND request.[BibId] = [BibIdSnapshot])
              AND [LeaseExpiresUtc] > SYSUTCDATETIME();
            """,
            cancellationToken),
            cancellationToken,
            additionalOrganizationIds: [patron.HomeLibraryOrganizationId],
            validateBeforeMarkAsync: async (lockedContext, lockedRequest) =>
                await IsPatronEligibleForRequestLibraryAsync(
                    lockedContext,
                    organizationId,
                    patron,
                    owner.IsRecovery,
                    lockedRequest.PatronOrganizationId,
                    cancellationToken)
                    ? null
                    : "patron_scope_changed");
    }

    private async Task<bool> PersistCreateResultAsync(
        OwnedOperation owner,
        HoldProviderResult result)
    {
        using var outcomePersistenceTimeout = new CancellationTokenSource(ProviderOutcomePersistenceTimeout);
        var cancellationToken = outcomePersistenceTimeout.Token;
        var phase = result.Outcome == HoldProviderOutcome.ReplyRequired ? HoldOperationPhase.ReplyReady :
            result.Outcome is HoldProviderOutcome.FinalSuccess or HoldProviderOutcome.DefinitiveNoEffect
                ? HoldOperationPhase.ResultRecorded
                : HoldOperationPhase.CreateStarted;
        var state = result.Outcome == HoldProviderOutcome.Ambiguous ? HoldOperationState.Ambiguous : HoldOperationState.InProgress;
        var resultCode = ResultCode(result);
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var changed = await context.Database.ExecuteSqlInterpolatedAsync(
            $"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [Phase] = {phase}, [State] = {state}, [CreateResponseObservedUtc] = SYSUTCDATETIME(),
                [PolarisRequestGuid] = {result.RequestGuid}, [PolarisHoldId] = {result.HoldRequestId},
                [TxnGroupQualifier] = {Clean(result.TxnGroupQualifier)}, [TxnQualifier] = {Clean(result.TxnQualifier)},
                [ReplyAnswer] = CASE WHEN {phase} = N'reply_ready' THEN {(int)HoldRequestReplyAnswer.Yes} ELSE [ReplyAnswer] END,
                [ReplyState] = CASE WHEN {phase} = N'reply_ready' THEN {(int)HoldRequestReplyState.AcceptEvenWithExistingHolds} ELSE [ReplyState] END,
                [ProviderStatusType] = {result.StatusType}, [ProviderStatusValue] = {result.StatusValue},
                [ResultCode] = {resultCode}, [OutcomeEvidenceKind] = {result.EvidenceKind},
                [LastErrorCode] = {result.SafeErrorCode}
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [State] = N'in_progress' AND [Phase] = N'create_started' AND [CompletedUtc] IS NULL
              AND [LeaseExpiresUtc] > SYSUTCDATETIME();
            """,
            cancellationToken);
        return changed == 1;
    }

    private async Task<string> MarkReplyStartedAsync(
        OwnedOperation owner,
        CurrentStaff? actor,
        StaffIdentityEvidence? manualActorEvidence,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await MarkProviderStartedAsync(
            context, owner, actor, manualActorEvidence, HoldOperationPhase.ReplyReady,
            async () => await context.Database.ExecuteSqlInterpolatedAsync(
            $"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [Phase] = N'reply_started', [ReplyStartedUtc] = SYSUTCDATETIME(),
                [LeaseExpiresUtc] = DATEADD(minute, 2, SYSUTCDATETIME())
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [State] = N'in_progress' AND [Phase] = N'reply_ready'
              AND [PolarisRequestGuid] IS NOT NULL AND [TxnGroupQualifier] IS NOT NULL AND [TxnQualifier] IS NOT NULL
              AND [ReplyAnswer] = {(int)HoldRequestReplyAnswer.Yes} AND [ReplyState] = {(int)HoldRequestReplyState.AcceptEvenWithExistingHolds} AND [LeaseExpiresUtc] > SYSUTCDATETIME()
              AND EXISTS (SELECT 1 FROM [asap].[TitleRequest] AS request
                  WHERE request.[Id] = [TitleRequestId] AND request.[Status] = N'pending_hold'
                    AND request.[AutoHold] = 1 AND request.[HasTrustedBib] = 1
                    AND NOT EXISTS (SELECT 1 FROM [asap].[HoldPlacementOperation] AS successful
                        WHERE successful.[TitleRequestId] = request.[Id] AND successful.[State] = N'succeeded')
                    AND request.[BibId] = [BibIdSnapshot]);
            """,
            cancellationToken), cancellationToken);
    }

    // The staff row stays locked through the durable dispatch marker and lease renewal.
    // The owner is rechecked after the marker, then Polaris is called without another SQL round trip.
    // An authority failure leaves the phase and provider evidence intact.
    private async Task<string> MarkProviderStartedAsync(
        AsapDbContext context,
        OwnedOperation owner,
        CurrentStaff? actor,
        StaffIdentityEvidence? manualActorEvidence,
        string expectedPhase,
        Func<Task<int>> mark,
        CancellationToken cancellationToken,
        IReadOnlyCollection<int>? additionalOrganizationIds = null,
        Func<AsapDbContext, TitleRequest, Task<string?>>? validateBeforeMarkAsync = null)
    {
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken);
        var operationSnapshot = await context.HoldPlacementOperations.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == owner.Id, cancellationToken);
        var requestSnapshot = operationSnapshot is null
            ? null
            : await context.TitleRequests.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Id == operationSnapshot.TitleRequestId, cancellationToken);
        if (requestSnapshot is null)
        {
            return "operation_ownership_lost";
        }

        var organizationsPresent = await LockAuthorityOrganizationsAsync(
            context,
            true,
            requestSnapshot.LibraryOrganizationId,
            cancellationToken,
            additionalOrganizationIds);
        if (!organizationsPresent && validateBeforeMarkAsync is null)
        {
            return "operation_ownership_lost";
        }

        if (actor is not null || manualActorEvidence is not null)
        {
            var staffId = actor?.Id ?? manualActorEvidence!.StaffUserId;
            var staff = await context.StaffUsers.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[StaffUser] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {staffId}")
                .SingleOrDefaultAsync(cancellationToken);
            var permitted = organizationsPresent && staff is not null &&
                IsLockedActorOrganizationActive(context, staff) &&
                (owner.IsRecovery || OrganizationAuthority.IsActiveLibrary(context.Organizations.Local
                    .Single(item => item.Id == requestSnapshot.LibraryOrganizationId))) &&
                (actor is not null
                    ? owner.IsRecovery
                        ? IsCurrentSuperAdmin(actor, staff)
                        : IsCurrentAndEligible(actor, staff, requestSnapshot.LibraryOrganizationId)
                    : IsManualEvidenceEligible(manualActorEvidence!, staff, requestSnapshot.LibraryOrganizationId));
            if (!permitted)
            {
                var released = await ReleaseOwnedOperationAsync(
                    context, owner, expectedPhase, cancellationToken,
                    fenceAcquiredAuthorityRejection: expectedPhase == HoldOperationPhase.Acquired);
                await transaction.CommitAsync(cancellationToken);
                return released
                    ? actor is not null && owner.IsRecovery ? "hold_resolution_forbidden" : "staff_scope_forbidden"
                    : "operation_ownership_lost";
            }
        }

        var request = await context.TitleRequests.FromSqlInterpolated(
                $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {requestSnapshot.Id}")
            .SingleOrDefaultAsync(cancellationToken);
        if (request?.LibraryOrganizationId != requestSnapshot.LibraryOrganizationId)
        {
            return "operation_ownership_lost";
        }

        if (await context.HoldPlacementOperations.AnyAsync(item =>
                item.TitleRequestId == request.Id && item.State == HoldOperationState.Succeeded, cancellationToken))
        {
            return "hold_history_retained";
        }

        var validationFailure = !organizationsPresent
            ? "patron_scope_changed"
            : validateBeforeMarkAsync is null
                ? null
                : await validateBeforeMarkAsync(context, request);
        if (validationFailure is not null)
        {
            var completed = await context.Database.ExecuteSqlInterpolatedAsync(
                $"""
                UPDATE [asap].[HoldPlacementOperation]
                SET [State] = {HoldOperationState.NoHold}, [ResultCode] = {validationFailure},
                    [LastErrorCode] = {validationFailure}, [CompletedUtc] = SYSUTCDATETIME(),
                    [OwnerToken] = NULL, [LeaseExpiresUtc] = NULL,
                    [RecoveryAttemptCount] = [RecoveryAttemptCount] + CASE WHEN {owner.IsRecovery} = CAST(1 AS bit) THEN 1 ELSE 0 END,
                    [LastRecoveryUtc] = CASE WHEN {owner.IsRecovery} = CAST(1 AS bit) THEN SYSUTCDATETIME() ELSE [LastRecoveryUtc] END
                WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
                  AND [State] = N'in_progress' AND [Phase] = {expectedPhase} AND [CompletedUtc] IS NULL
                  AND [LeaseExpiresUtc] > SYSUTCDATETIME();
                """,
                cancellationToken);
            if (completed != 1)
            {
                return "operation_ownership_lost";
            }

            await transaction.CommitAsync(cancellationToken);
            return validationFailure;
        }

        var changed = await mark();
        if (changed != 1)
        {
            return "operation_ownership_lost";
        }
        var marked = await context.HoldPlacementOperations.FromSqlInterpolated(
                $"SELECT * FROM [asap].[HoldPlacementOperation] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {owner.Id}")
            .AsNoTracking()
            .SingleOrDefaultAsync(cancellationToken);
        var now = await SqlClockAsync(context, cancellationToken);
        var startedPhase = expectedPhase == HoldOperationPhase.Acquired ? HoldOperationPhase.CreateStarted : HoldOperationPhase.ReplyStarted;
        if (marked is null || marked.OwnerToken != owner.Token || marked.ExecutionEpoch != owner.Epoch ||
            marked.State != HoldOperationState.InProgress || marked.Phase != startedPhase ||
            marked.LeaseExpiresUtc is null || marked.LeaseExpiresUtc <= now)
        {
            await transaction.CommitAsync(cancellationToken);
            return "operation_ownership_lost";
        }
        await transaction.CommitAsync(cancellationToken);
        return "started";
    }

    private static async Task<bool> ReleaseOwnedOperationAsync(
        AsapDbContext context,
        OwnedOperation owner,
        string expectedPhase,
        CancellationToken cancellationToken,
        bool fenceAcquiredAuthorityRejection = false) =>
        await context.Database.ExecuteSqlInterpolatedAsync(
            $"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [State] = CASE WHEN {fenceAcquiredAuthorityRejection} = CAST(1 AS bit)
                    THEN N'operator_required' ELSE [State] END,
                [LastErrorCode] = CASE WHEN {fenceAcquiredAuthorityRejection} = CAST(1 AS bit)
                    THEN N'staff_authority_changed_before_dispatch' ELSE [LastErrorCode] END,
                [OwnerToken] = NULL, [LeaseExpiresUtc] = NULL
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [State] = N'in_progress' AND [Phase] = {expectedPhase} AND [CompletedUtc] IS NULL
              AND [LeaseExpiresUtc] > SYSUTCDATETIME();
            """,
            cancellationToken) == 1;

    private async Task<bool> PersistReplyResultAsync(
        OwnedOperation owner,
        HoldProviderResult result)
    {
        using var outcomePersistenceTimeout = new CancellationTokenSource(ProviderOutcomePersistenceTimeout);
        var cancellationToken = outcomePersistenceTimeout.Token;
        var final = result.Outcome is HoldProviderOutcome.FinalSuccess or HoldProviderOutcome.DefinitiveNoEffect;
        var phase = final ? HoldOperationPhase.ResultRecorded : HoldOperationPhase.ReplyStarted;
        var state = final ? HoldOperationState.InProgress : HoldOperationState.Ambiguous;
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await context.Database.ExecuteSqlInterpolatedAsync(
            $"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [Phase] = {phase}, [State] = {state}, [ReplyResponseObservedUtc] = SYSUTCDATETIME(),
                [PolarisHoldId] = COALESCE({result.HoldRequestId}, [PolarisHoldId]),
                [ProviderStatusType] = {result.StatusType}, [ProviderStatusValue] = {result.StatusValue},
                [ResultCode] = {ResultCode(result)}, [OutcomeEvidenceKind] = {result.EvidenceKind},
                [LastErrorCode] = {result.SafeErrorCode}
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [State] = N'in_progress' AND [Phase] = N'reply_started' AND [CompletedUtc] IS NULL
              AND [LeaseExpiresUtc] > SYSUTCDATETIME();
            """,
            cancellationToken) == 1;
    }

    private async Task<bool> RecordAdoptionAsync(
        OwnedOperation owner,
        PatronSnapshot patron,
        PolarisHoldSnapshot hold,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await context.Database.ExecuteSqlInterpolatedAsync(
            $"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [Phase] = N'result_recorded', [PatronIdSnapshot] = {patron.PatronId},
                [PickupBranchIdSnapshot] = {hold.PickupBranchId}, [RequestingOrganizationIdSnapshot] = NULL,
                [PolarisHoldId] = {hold.HoldRequestId},
                [ResultCode] = N'success', [OutcomeEvidenceKind] = N'existing_hold_adoption',
                [ProviderStatusType] = NULL, [ProviderStatusValue] = NULL,
                [DetailJson] = {JsonSerializer.Serialize(new { adoptedHoldStatusId = hold.StatusId, adoptedHoldStatusDescription = hold.StatusDescription })}
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [State] = N'in_progress' AND [Phase] = N'acquired'
              AND EXISTS (SELECT 1 FROM [asap].[TitleRequest] AS request
                  WHERE request.[Id] = [TitleRequestId] AND request.[Status] = N'pending_hold'
                    AND request.[AutoHold] = 1 AND request.[HasTrustedBib] = 1
                    AND NOT EXISTS (SELECT 1 FROM [asap].[HoldPlacementOperation] AS successful
                        WHERE successful.[TitleRequestId] = request.[Id] AND successful.[State] = N'succeeded')
                    AND request.[BibId] = [BibIdSnapshot])
              AND [LeaseExpiresUtc] > SYSUTCDATETIME();
            """,
            cancellationToken) == 1;
    }

    private async Task<HoldPlacementResult> CompleteRecordedResultAsync(
        OwnedOperation owner,
        CurrentStaff? actor,
        PatronSnapshot? patron,
        CancellationToken cancellationToken,
        StaffIdentityEvidence? manualActorEvidence = null)
    {
        var snapshot = await LoadOperationAsync(owner.Id, cancellationToken);
        if (snapshot is null)
        {
            return new HoldPlacementResult("operation_not_available", owner.Id);
        }

        if (snapshot.ResultCode != "success")
        {
            var terminal = snapshot.ResultCode == "definitive_no_effect" ? HoldOperationState.NoHold : "failed";
            await FinishWithoutDispatchAsync(owner, terminal, snapshot.ResultCode ?? "hold_failed", snapshot.LastErrorCode, cancellationToken);
            return new HoldPlacementResult(terminal == HoldOperationState.NoHold ? "hold_not_placed" : "hold_failed", owner.Id);
        }

        long? outboxId = null;
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var requestSnapshot = await context.TitleRequests.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == snapshot.TitleRequestId, cancellationToken);
        if (requestSnapshot is null)
        {
            return new HoldPlacementResult("not_found", owner.Id, ProviderOutcomeRecorded: true);
        }
        patron ??= await TryRefreshPatronAsync(snapshot.PatronBarcodeSnapshot, requestSnapshot.LibraryOrganizationId, cancellationToken);
        EmailTransportReadiness readiness;
        try
        {
            readiness = await emailSender.CheckReadinessAsync(requestSnapshot.LibraryOrganizationId, cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
        }
        catch (Exception exception) when (exception is System.Data.Common.DbException or EmailOperationalException ||
            exception is OperationCanceledException && !cancellationToken.IsCancellationRequested)
        {
            return new HoldPlacementResult("hold_resolution_dependency_unavailable", owner.Id,
                ProviderOutcomeRecorded: true);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, cancellationToken);
        if (!await LockAuthorityOrganizationsAsync(
                context,
                actor is not null || manualActorEvidence is not null,
                requestSnapshot.LibraryOrganizationId,
                cancellationToken))
        {
            await ReleaseOwnedOperationAsync(context, owner, HoldOperationPhase.ResultRecorded, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return new HoldPlacementResult("staff_scope_forbidden", owner.Id, ProviderOutcomeRecorded: true);
        }
        _ = await context.Organizations.FromSqlInterpolated(
                $"SELECT * FROM [asap].[Organization] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {requestSnapshot.LibraryOrganizationId}")
            .SingleAsync(cancellationToken);
        StaffUser? manualStaff = null;
        if (actor is not null || manualActorEvidence is not null)
        {
            var staffId = actor?.Id ?? manualActorEvidence!.StaffUserId;
            manualStaff = await context.StaffUsers.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[StaffUser] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {staffId}")
                .SingleOrDefaultAsync(cancellationToken);
            var permitted = manualStaff is not null &&
                IsLockedActorOrganizationActive(context, manualStaff) &&
                (actor is not null
                    ? owner.IsRecovery
                        ? IsCurrentSuperAdmin(actor, manualStaff)
                        : IsCurrentAndEligible(actor, manualStaff, requestSnapshot.LibraryOrganizationId)
                    : IsManualEvidenceEligible(manualActorEvidence!, manualStaff, requestSnapshot.LibraryOrganizationId));
            if (!permitted)
            {
                await ReleaseOwnedOperationAsync(context, owner, HoldOperationPhase.ResultRecorded, cancellationToken);
                await transaction.CommitAsync(cancellationToken);
                return new HoldPlacementResult(actor is not null && owner.IsRecovery
                    ? "hold_resolution_forbidden" : "staff_scope_forbidden", owner.Id,
                    ProviderOutcomeRecorded: true);
            }
        }
        var request = await context.TitleRequests.FromSqlInterpolated(
                $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {snapshot.TitleRequestId}")
            .SingleAsync(cancellationToken);
        var operation = await context.HoldPlacementOperations.FromSqlInterpolated(
                $"SELECT * FROM [asap].[HoldPlacementOperation] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {owner.Id}")
            .SingleAsync(cancellationToken);
        var now = await SqlClockAsync(context, cancellationToken);
        if (operation.OwnerToken != owner.Token || operation.ExecutionEpoch != owner.Epoch ||
            operation.LeaseExpiresUtc <= now || operation.Phase != HoldOperationPhase.ResultRecorded || operation.ResultCode != "success")
        {
            return new HoldPlacementResult("operation_ownership_lost", owner.Id,
                ProviderOutcomeRecorded: true);
        }
        var timeoutSettings = await EffectiveWorkflowAsync(context, request.LibraryOrganizationId, cancellationToken);
        if (timeoutSettings.PendingHoldTimeoutEnabled == true && timeoutSettings.PendingHoldTimeoutDays.HasValue &&
            TimeoutSemantics.IsExpired(
                request.UpdatedUtc,
                timeProvider.GetUtcNow(),
                businessTimeZone,
                timeoutSettings.PendingHoldTimeoutDays.Value))
        {
            await RequireOperatorInTransactionAsync(operation, now, "hold_timeout_due");
            await context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return new HoldPlacementResult("hold_timeout_due", owner.Id, ProviderOutcomeRecorded: true);
        }
        if (request.LibraryOrganizationId != requestSnapshot.LibraryOrganizationId ||
            !SameBibIdentity(request.BibId, operation.BibIdSnapshot) || request.Status != RequestStatus.PendingHold)
        {
            await RequireOperatorInTransactionAsync(operation, now, "request_state_conflict");
            await context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            return new HoldPlacementResult("hold_operator_required", owner.Id,
                ProviderOutcomeRecorded: true);
        }

        request.Status = RequestStatus.HoldPlaced;
        request.CloseReason = null;
        request.UpdatedUtc = now;
        var actorName = manualStaff?.DisplayName ?? manualStaff?.UserPrincipalName;
        var note = "Hold placed in Polaris.";
        request.Notes = AppendNote(request.Notes, note);
        context.TitleRequestEvents.Add(new TitleRequestEvent
        {
            TitleRequestId = request.Id,
            EventType = RequestStatus.HoldPlaced,
            Status = RequestStatus.HoldPlaced,
            ActorType = actor is null && manualStaff is null ? "system" : StaffRole.Staff,
            StaffUserId = manualStaff?.Id,
            ActorName = actorName,
            Message = note,
            MetadataJson = JsonSerializer.Serialize(new
            {
                operationId = operation.Id,
                attemptNumber = operation.AttemptNumber,
                evidenceKind = operation.OutcomeEvidenceKind,
                holdIdentityAvailable = operation.PolarisHoldId is not null
            }),
            CreatedUtc = now
        });
        operation.State = HoldOperationState.Succeeded;
        operation.CompletedUtc = now;
        operation.OwnerToken = null;
        operation.LeaseExpiresUtc = null;
        operation.LastErrorCode = operation.PolarisHoldId is null ? "hold_identity_unavailable" : null;
        if (owner.IsRecovery)
        {
            operation.RecoveryAttemptCount++;
            operation.LastRecoveryUtc = now;
        }

        var outbox = await AddPatronHoldOutboxAsync(context, request, operation, patron, readiness.IsConfigured, now, cancellationToken);
        await context.SaveChangesAsync(cancellationToken);
        outboxId = outbox?.Status == "pending" ? outbox.Id : null;
        await transaction.CommitAsync(cancellationToken);
        var notificationStatus = outbox is null ? "not_applicable" :
            outbox.Status == "pending" ? "queued" : "suppressed";
        var notificationReason = outbox?.SuppressionReason;
        if (outboxId.HasValue && !DispatchCommittedOutbox(outboxId.Value, request.Id, cancellationToken))
        {
            notificationStatus = "dispatch_failed";
            notificationReason = "queue_unavailable";
        }
        return new HoldPlacementResult("updated", owner.Id, request.Status,
            notificationStatus, notificationReason);
    }

    private bool DispatchCommittedOutbox(long outboxId, long requestId, CancellationToken cancellationToken)
    {
        if (cancellationToken.IsCancellationRequested)
        {
            logger.LogDebug("Hold notification dispatch for request {RequestId} was deferred after commit because the caller canceled.", requestId);
            return true;
        }

        try
        {
            outboxDispatcher.Enqueue(outboxId);
            return true;
        }
        // Hold completion and its outbox are committed; delivery is recoverable by the scheduled sweep.
        catch (Exception exception)
        {
            logger.LogError(exception, "Hold notification dispatch failed after request {RequestId} committed", requestId);
            return false;
        }
    }

    private async Task<EmailOutbox?> AddPatronHoldOutboxAsync(
        AsapDbContext context,
        TitleRequest request,
        HoldPlacementOperation operation,
        PatronSnapshot? patron,
        bool transportConfigured,
        DateTime now,
        CancellationToken cancellationToken)
    {
        var system = await context.EmailSettings.AsNoTracking()
            .SingleOrDefaultAsync(item => item.OrganizationId == 1, cancellationToken);
        var library = await context.EmailSettings.AsNoTracking()
            .SingleOrDefaultAsync(item => item.OrganizationId == request.LibraryOrganizationId, cancellationToken);
        var from = Clean(library?.FromAddress) ?? Clean(system?.FromAddress);
        var fromName = Clean(library?.FromName) ?? Clean(system?.FromName);
        var identitySuppression = PatronNotificationIdentity.SuppressionReason(patron, request, operation);
        var suppression = identitySuppression;
        var to = suppression is null && StaffEmail.TryNormalize(patron?.Email, out var normalized) ? normalized : null;
        if (suppression is null && to is null)
        {
            suppression = "recipient_missing_or_invalid";
        }
        else if (suppression is null && !recipientDomainPolicy.IsAllowed(to!))
        {
            suppression = "recipient_domain_not_allowed";
        }
        else if (suppression is null && from is null)
        {
            suppression = "sender_missing";
        }
        else if (suppression is null && !transportConfigured)
        {
            suppression = "mail_not_configured";
        }

        var pickupName = FrozenPickupName(operation);
        if (pickupName is null && operation.PickupBranchIdSnapshot.HasValue)
        {
            pickupName = Clean(await context.Organizations.AsNoTracking()
                .Where(item => item.Id == operation.PickupBranchIdSnapshot.Value)
                .Select(item => item.DisplayName)
                .SingleOrDefaultAsync(cancellationToken));
        }
        var (template, templateSuppression) = await PatronConfigurationService.LoadEmailTemplateAsync(
            context, request.LibraryOrganizationId, "hold_placed", cancellationToken);
        suppression ??= templateSuppression;
        var rendered = template is null ? null : await PatronEmailTemplateRenderer.RenderRequestAsync(
            context, template, request, identitySuppression is null ? patron : null,
            businessTimeZone, cancellationToken, pickupName);
        if (string.IsNullOrWhiteSpace(rendered?.Subject) || string.IsNullOrWhiteSpace(rendered.BodyText))
        {
            suppression ??= "template_blank";
            rendered = null;
        }

        var outbox = new EmailOutbox
        {
            OrganizationId = request.LibraryOrganizationId,
            BusinessKey = $"title-hold-placed:{request.Id}:{operation.AttemptNumber}",
            TitleRequestId = request.Id,
            MessageKind = "hold_placed",
            DeliveryClass = "business_event",
            ToAddress = to,
            FromAddress = from,
            FromName = fromName,
            Subject = rendered?.Subject,
            BodyText = rendered?.BodyText,
            BodyHtml = rendered?.BodyHtml,
            Status = suppression is null ? "pending" : "suppressed",
            SuppressionReason = suppression,
            NextAttemptUtc = suppression is null ? now : null,
            CreatedUtc = now,
            SuppressedUtc = suppression is null ? null : now
        };
        context.EmailOutbox.Add(outbox);
        RequestEmailEvidence.AddInitial(context, outbox);
        return outbox;
    }

    private static string? FrozenPickupName(HoldPlacementOperation operation)
    {
        if (!operation.PickupBranchIdSnapshot.HasValue || string.IsNullOrWhiteSpace(operation.DetailJson))
        {
            return null;
        }
        try
        {
            using var detail = JsonDocument.Parse(operation.DetailJson);
            if (detail.RootElement.ValueKind == JsonValueKind.Object &&
                detail.RootElement.TryGetProperty("pickupBranchId", out var id) &&
                id.ValueKind == JsonValueKind.Number && id.TryGetInt32(out var pickupBranchId) &&
                pickupBranchId == operation.PickupBranchIdSnapshot.Value &&
                detail.RootElement.TryGetProperty("pickupBranchName", out var name) &&
                name.ValueKind == JsonValueKind.String)
            {
                return Clean(name.GetString());
            }
        }
        catch (JsonException)
        {
            // Older journals may not contain this optional display evidence.
        }

        return null;
    }

    private async Task<HoldPlacementResult> FinishLocalFailureAsync(
        OwnedOperation owner,
        PolarisMutationNotDispatchedException exception,
        string expectedPhase)
    {
        using var outcomePersistenceTimeout = new CancellationTokenSource(ProviderOutcomePersistenceTimeout);
        var cancellationToken = outcomePersistenceTimeout.Token;
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var code = exception.InnerException is PolarisOperationalException operational
            ? SafeProviderErrorCode(operational) : "provider_local_failure";
        var changed = await context.Database.ExecuteSqlInterpolatedAsync($"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [State] = N'failed', [ResultCode] = N'local_not_dispatched',
                [OutcomeEvidenceKind] = N'provider_transport_not_entered', [LastErrorCode] = {code},
                [CompletedUtc] = SYSUTCDATETIME(), [OwnerToken] = NULL, [LeaseExpiresUtc] = NULL,
                [RecoveryAttemptCount] = [RecoveryAttemptCount] + CASE WHEN {owner.IsRecovery} = CAST(1 AS bit) THEN 1 ELSE 0 END,
                [LastRecoveryUtc] = CASE WHEN {owner.IsRecovery} = CAST(1 AS bit) THEN SYSUTCDATETIME() ELSE [LastRecoveryUtc] END
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [State] = N'in_progress' AND [Phase] = {expectedPhase} AND [CompletedUtc] IS NULL
              AND [LeaseExpiresUtc] > SYSUTCDATETIME();
            """, cancellationToken);
        // Unexpected defects still reach normal exception handling after preserving
        // the safe outcome. Ownership loss never authorizes this worker to finish.
        if (exception.InnerException is not PolarisOperationalException)
        {
            exception.RethrowCause();
        }
        return new HoldPlacementResult(changed == 1 ? "hold_provider_error" : "operation_ownership_lost", owner.Id);
    }

    private async Task FinishWithoutDispatchAsync(
        OwnedOperation owner,
        string terminalState,
        string resultCode,
        string? errorCode,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await context.Database.ExecuteSqlInterpolatedAsync(
            $"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [State] = {terminalState}, [ResultCode] = {resultCode}, [LastErrorCode] = {errorCode},
                [CompletedUtc] = SYSUTCDATETIME(), [OwnerToken] = NULL, [LeaseExpiresUtc] = NULL,
                [RecoveryAttemptCount] = [RecoveryAttemptCount] + CASE WHEN {owner.IsRecovery} = CAST(1 AS bit) THEN 1 ELSE 0 END,
                [LastRecoveryUtc] = CASE WHEN {owner.IsRecovery} = CAST(1 AS bit) THEN SYSUTCDATETIME() ELSE [LastRecoveryUtc] END
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [CompletedUtc] IS NULL AND [LeaseExpiresUtc] > SYSUTCDATETIME();
            """,
            cancellationToken);
    }

    private async Task<HoldPlacementResult> ObserveMarkedAmbiguityAsync(
        OwnedOperation owner,
        CancellationToken cancellationToken)
    {
        await RequireOperatorAsync(owner, "hold_identity_ambiguous", cancellationToken);
        return new HoldPlacementResult("hold_operator_required", owner.Id);
    }

    private async Task<bool> RequireOperatorAsync(
        OwnedOperation owner,
        string errorCode,
        CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await context.Database.ExecuteSqlInterpolatedAsync(
            $"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [State] = N'operator_required', [RecoveryAttemptCount] = [RecoveryAttemptCount] + 1,
                [LastRecoveryUtc] = SYSUTCDATETIME(), [LastErrorCode] = {errorCode},
                [OwnerToken] = NULL, [LeaseExpiresUtc] = NULL
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [CompletedUtc] IS NULL AND [LeaseExpiresUtc] > SYSUTCDATETIME();
            """,
            cancellationToken) == 1;
    }

    private static Task RequireOperatorInTransactionAsync(
        HoldPlacementOperation operation,
        DateTime now,
        string errorCode)
    {
        operation.State = HoldOperationState.OperatorRequired;
        operation.RecoveryAttemptCount++;
        operation.LastRecoveryUtc = now;
        operation.LastErrorCode = errorCode;
        operation.OwnerToken = null;
        operation.LeaseExpiresUtc = null;
        return Task.CompletedTask;
    }

    private async Task<T> CallWithLeaseAsync<T>(
        OwnedOperation owner,
        Func<CancellationToken, Task<T>> call,
        CancellationToken cancellationToken,
        bool markerRenewedLease = false)
    {
        if (!markerRenewedLease && !await RenewLeaseAsync(owner, cancellationToken))
        {
            throw new OwnershipLostException();
        }
        using var execution = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        execution.CancelAfter(ProviderTimeout);
        var heartbeat = HeartbeatAsync(owner, execution);
        Exception? providerFailure = null;
        try
        {
            var result = await call(execution.Token);
            if (heartbeat.OwnershipLost)
            {
                throw new OwnershipLostException();
            }

            return result;
        }
        catch (OperationCanceledException exception) when (
            execution.IsCancellationRequested &&
            !cancellationToken.IsCancellationRequested)
        {
            providerFailure = exception;
            if (heartbeat.OwnershipLost)
            {
                throw new OwnershipLostException();
            }

            throw new ProviderCallTimeoutException();
        }
        catch (Exception exception)
        {
            providerFailure = exception;
            throw;
        }
        finally
        {
            execution.Cancel();
            try
            {
                await heartbeat.Completion;
            }
            catch (Exception heartbeatFailure) when (providerFailure is not null)
            {
                try
                {
                    logger.LogWarning(
                        "Hold placement lease heartbeat failed while provider work for operation {OperationId} was already failing ({FailureType}).",
                        owner.Id,
                        heartbeatFailure.GetType().Name);
                }
                catch
                {
                    // Logging must not replace the primary provider failure.
                }
            }
        }
    }

    private LeaseHeartbeat HeartbeatAsync(OwnedOperation owner, CancellationTokenSource execution)
    {
        var heartbeat = new LeaseHeartbeat();
        heartbeat.Completion = Task.Run(async () =>
        {
            try
            {
                while (true)
                {
                    await Task.Delay(HeartbeatInterval, timeProvider, execution.Token);
                    if (!await RenewLeaseAsync(owner, execution.Token))
                    {
                        heartbeat.OwnershipLost = true;
                        execution.Cancel();
                        return;
                    }
                }
            }
            catch (OperationCanceledException) when (execution.IsCancellationRequested)
            {
            }
        }, CancellationToken.None);
        return heartbeat;
    }

    private async Task<bool> RenewLeaseAsync(OwnedOperation owner, CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await context.Database.ExecuteSqlInterpolatedAsync(
            $"""
            UPDATE [asap].[HoldPlacementOperation]
            SET [LeaseExpiresUtc] = DATEADD(minute, 2, SYSUTCDATETIME())
            WHERE [Id] = {owner.Id} AND [OwnerToken] = {owner.Token} AND [ExecutionEpoch] = {owner.Epoch}
              AND [CompletedUtc] IS NULL AND [LeaseExpiresUtc] > SYSUTCDATETIME();
            """,
            cancellationToken) == 1;
    }

    private async Task<PatronSnapshot?> TryRefreshPatronAsync(string barcode, int organizationId, CancellationToken cancellationToken)
    {
        try
        {
            var patron = await patronProvider.RefreshAsync(barcode, organizationId, cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            return patron;
        }
        catch (PolarisOperationalException)
        {
            return null;
        }
    }

    private async Task<int> RequestOrganizationAsync(long requestId, CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await context.TitleRequests.AsNoTracking()
            .Where(request => request.Id == requestId)
            .Select(request => request.LibraryOrganizationId)
            .SingleAsync(cancellationToken);
    }

    private async Task<HoldPlacementOperation?> LoadOperationAsync(long operationId, CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await context.HoldPlacementOperations.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == operationId, cancellationToken);
    }

    private static Task<DateTime> SqlClockAsync(AsapDbContext context, CancellationToken cancellationToken) =>
        context.Database.SqlQueryRaw<DateTime>("SELECT SYSUTCDATETIME() AS [Value]")
            .SingleAsync(cancellationToken);

    private static string AddIdentityEvidence(string? existingDetailJson, string evidenceReference)
    {
        JsonObject detail;
        if (existingDetailJson is null)
        {
            detail = new JsonObject();
        }
        else
        {
            var existing = JsonNode.Parse(existingDetailJson);
            detail = existing as JsonObject ?? new JsonObject { ["priorOperationDetail"] = existing };
        }
        detail["identityCorrelation"] = new JsonObject
        {
            ["evidenceKind"] = "authoritative_provider_operation_correlation",
            ["evidenceReference"] = evidenceReference
        };
        return detail.ToJsonString();
    }

    private static string AddOperatorResolution(string? existingDetailJson, JsonObject resolution)
    {
        JsonObject detail;
        if (existingDetailJson is null)
        {
            detail = new JsonObject();
        }
        else
        {
            var existing = JsonNode.Parse(existingDetailJson);
            detail = existing as JsonObject ?? new JsonObject { ["priorOperationDetail"] = existing };
        }
        detail["operatorResolution"] = resolution;
        return detail.ToJsonString();
    }

    private static string Fingerprint(string value) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value))).ToLowerInvariant();

    private bool IsCurrentAndEligible(CurrentStaff actor, StaffUser row, int organizationId) =>
        staffEligibility.IsCurrentAndEligible(actor, row, organizationId);

    private bool IsCurrentSuperAdmin(CurrentStaff actor, StaffUser row) =>
        staffEligibility.IsCurrentAndEligible(actor, row, LibraryScope.SystemOrganizationId, StaffRoleRequirement.SuperAdmin);

    private bool IsManualEvidenceEligible(StaffIdentityEvidence evidence, StaffUser row, int organizationId) =>
        staffEligibility.IsCurrentAndEligible(evidence, row, organizationId, StaffRoleRequirement.Admin);

    private static bool IsLockedActorOrganizationActive(AsapDbContext context, StaffUser row) =>
        StaffEligibilityService.HasLockedActiveOrganization(context, row);

    private static async Task<bool> LockAuthorityOrganizationsAsync(
        AsapDbContext context,
        bool lockOrganizations,
        int targetOrganizationId,
        CancellationToken cancellationToken,
        IReadOnlyCollection<int>? additionalOrganizationIds = null)
    {
        if (!lockOrganizations)
        {
            return true;
        }

        var organizationIds = new[] { 1, targetOrganizationId }
            .Concat(additionalOrganizationIds ?? [])
            .Where(id => id > 0)
            .Distinct()
            .Order();
        foreach (var organizationId in organizationIds)
        {
            var organization = await context.Organizations.FromSqlInterpolated(
                    $"SELECT * FROM [asap].[Organization] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {organizationId}")
                .SingleOrDefaultAsync(cancellationToken);
            if (organization is null)
            {
                return false;
            }
        }
        return true;
    }

    private static async Task<bool> IsPatronEligibleForRequestLibraryAsync(
        AsapDbContext context,
        int requestLibraryId,
        PatronSnapshot patron,
        bool allowInactiveAcquiredRecovery,
        int? storedPatronOrganizationId,
        CancellationToken cancellationToken)
    {
        if (patron.PatronId <= 0 || patron.PatronOrganizationId <= 1 ||
            patron.HomeLibraryOrganizationId <= 1)
        {
            return false;
        }

        var registrationChanged = storedPatronOrganizationId.HasValue &&
            storedPatronOrganizationId.Value != patron.PatronOrganizationId;
        if (allowInactiveAcquiredRecovery && !registrationChanged)
        {
            // An already-acquired operation keeps its earlier authorization. A
            // NULL historical registration is unknown, not evidence of a move.
            return true;
        }

        var requestLibrary = context.Organizations.Local
            .SingleOrDefault(item => item.Id == requestLibraryId);
        var homeLibrary = context.Organizations.Local
            .SingleOrDefault(item => item.Id == patron.HomeLibraryOrganizationId);
        if (requestLibrary is null || homeLibrary is null ||
            !OrganizationAuthority.IsActiveLibrary(requestLibrary) ||
            !OrganizationAuthority.IsActiveLibrary(homeLibrary))
        {
            return false;
        }

        if (patron.HomeLibraryOrganizationId == requestLibraryId)
        {
            return !registrationChanged || await IsMovedPatronCodeEligibleAsync(
                context, requestLibraryId, patron.PatronCodeId, cancellationToken);
        }

        var systemWorkflow = await context.WorkflowSettings.AsNoTracking()
            .SingleOrDefaultAsync(item => item.OrganizationId == LibraryScope.SystemOrganizationId, cancellationToken);
        var libraryWorkflow = await context.WorkflowSettings.AsNoTracking()
            .SingleOrDefaultAsync(item => item.OrganizationId == requestLibraryId, cancellationToken);
        var scopeAllowed = libraryWorkflow?.AllowAnyRegisteredCardLogin ?? systemWorkflow?.AllowAnyRegisteredCardLogin ?? false;
        return scopeAllowed && (!registrationChanged || await IsMovedPatronCodeEligibleAsync(
            context, requestLibraryId, patron.PatronCodeId, cancellationToken));
    }

    private static async Task<bool> IsMovedPatronCodeEligibleAsync(
        AsapDbContext context,
        int requestLibraryId,
        int? patronCodeId,
        CancellationToken cancellationToken)
    {
        if (!patronCodeId.HasValue)
        {
            return true;
        }

        var connection = (SqlConnection)context.Database.GetDbConnection();
        var transaction = (SqlTransaction)(context.Database.CurrentTransaction?.GetDbTransaction()
            ?? throw new InvalidOperationException("The moved-patron eligibility check requires the authority transaction."));
        int codeOwnerId;
        bool eligibilityEnabled;
        await using (var settings = new SqlCommand("""
            SELECT CONVERT(bit, COALESCE(library.[PatronCodeEligibilityEnabled], system.[PatronCodeEligibilityEnabled], 0)),
                   CASE WHEN @requestLibraryId <> 1 AND EXISTS
                       (SELECT 1 FROM [asap].[PatronCodeEligibilitySet] AS localSet WITH (UPDLOCK,HOLDLOCK)
                        WHERE localSet.[OrganizationId] = @requestLibraryId)
                       THEN @requestLibraryId ELSE 1 END
            FROM [asap].[WorkflowSettings] AS system WITH (UPDLOCK,HOLDLOCK)
            LEFT JOIN [asap].[WorkflowSettings] AS library WITH (UPDLOCK,HOLDLOCK)
              ON library.[OrganizationId] = @requestLibraryId
            WHERE system.[OrganizationId] = 1;
            """, connection, transaction))
        {
            settings.Parameters.AddWithValue("@requestLibraryId", requestLibraryId);
            await using var reader = await settings.ExecuteReaderAsync(cancellationToken);
            if (!await reader.ReadAsync(cancellationToken))
            {
                return false;
            }

            eligibilityEnabled = reader.GetBoolean(0);
            codeOwnerId = reader.GetInt32(1);
        }

        if (!eligibilityEnabled)
        {
            return true;
        }

        await using var codes = new SqlCommand("""
            SELECT COUNT_BIG(*),
                   SUM(CASE WHEN [PatronCodeId] = @patronCodeId THEN CONVERT(bigint, 1) ELSE CONVERT(bigint, 0) END)
            FROM [asap].[PatronCodeEligibilityMember] WITH (UPDLOCK,HOLDLOCK)
            WHERE [OrganizationId] = @codeOwnerId;
            """, connection, transaction);
        codes.Parameters.AddWithValue("@codeOwnerId", codeOwnerId);
        codes.Parameters.AddWithValue("@patronCodeId", patronCodeId.Value);
        await using var codeReader = await codes.ExecuteReaderAsync(cancellationToken);
        await codeReader.ReadAsync(cancellationToken);
        var allowedCodeCount = codeReader.GetInt64(0);
        var matchingCodeCount = codeReader.IsDBNull(1) ? 0 : codeReader.GetInt64(1);
        return allowedCodeCount == 0 || matchingCodeCount > 0;
    }

    private static (int? BranchId, string? ErrorCode) ResolveHoldPickup(
        PatronSnapshot patron,
        IReadOnlyList<PickupBranch> eligibleBranches)
    {
        if (patron.EffectivePickupPreferenceState == PatronPickupPreferenceState.ExplicitInvalid)
        {
            return (null, "pickup_invalid");
        }

        if (patron.PatronOrganizationId <= PolarisConfigurationValidation.SystemOrganizationId)
        {
            return (null, "pickup_missing");
        }

        if (patron.EffectivePickupPreferenceState == PatronPickupPreferenceState.Current)
        {
            if (patron.PreferredPickupBranchId is not > PolarisConfigurationValidation.SystemOrganizationId ||
                !eligibleBranches.Any(branch => branch.Id == patron.PreferredPickupBranchId.Value))
            {
                return (null, "pickup_invalid");
            }

            return (patron.PreferredPickupBranchId.Value, null);
        }

        // A missing source preference is distinct from an explicit zero/system
        // sentinel. Only the registered branch is a valid legacy fallback.
        return eligibleBranches.Any(branch => branch.Id == patron.PatronOrganizationId)
            ? (patron.PatronOrganizationId, null)
            : (null, "pickup_missing");
    }

    private static List<PolarisHoldSnapshot> ActiveSameBibHolds(
        IReadOnlyList<PolarisHoldSnapshot> holds,
        int bibId) =>
        holds.Where(item => item.BibId == bibId && !IsTerminal(item.StatusId)).ToList();

    private static bool SameBibIdentity(int? currentBibId, int bibIdSnapshot) =>
        currentBibId is > 0 && currentBibId == bibIdSnapshot;

    private static async Task<WorkflowSettings> EffectiveWorkflowAsync(
        AsapDbContext context,
        int organizationId,
        CancellationToken cancellationToken)
    {
        var system = await context.WorkflowSettings.AsNoTracking()
            .SingleOrDefaultAsync(item => item.OrganizationId == 1, cancellationToken) ?? new WorkflowSettings();
        var library = organizationId == 1
            ? null
            : await context.WorkflowSettings.AsNoTracking()
                .SingleOrDefaultAsync(item => item.OrganizationId == organizationId, cancellationToken);
        return new WorkflowSettings
        {
            OrganizationId = organizationId,
            PendingHoldTimeoutEnabled = library?.PendingHoldTimeoutEnabled ?? system.PendingHoldTimeoutEnabled,
            PendingHoldTimeoutDays = library?.PendingHoldTimeoutDays ?? system.PendingHoldTimeoutDays
        };
    }

    // Polaris PatronHoldRequestsGet defines 8 as Unclaimed, 9 as Expired, and 16 as Cancelled.
    internal static bool IsTerminal(int statusId) => PolarisHoldStatusPolicy.IsTerminal(statusId);

    private static string ResultCode(HoldProviderResult result) => result.Outcome switch
    {
        HoldProviderOutcome.FinalSuccess => "success",
        HoldProviderOutcome.DefinitiveNoEffect => "definitive_no_effect",
        HoldProviderOutcome.ReplyRequired => "reply_required",
        _ => HoldOperationState.Ambiguous
    };

    private static HoldProviderResult AmbiguousResult(string evidence, string code) => new(
        HoldProviderOutcome.Ambiguous, null, null, null, null, null, null, evidence, code);

    private static string SafeProviderErrorCode(Exception exception) => exception switch
    {
        ProviderCallTimeoutException => "provider_timeout",
        PolarisOperationalException => "provider_operational_error",
        _ => "provider_unknown_error"
    };

    private static string AppendNote(string? current, string note) =>
        string.IsNullOrWhiteSpace(current) ? note : $"{current.TrimEnd()}\n{note}";
    private static string? Clean(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    private sealed record AcquisitionResult(
        string Code,
        long? OperationId = null,
        OwnedOperation? Owner = null,
        TitleRequestDuplicateConflict? Duplicate = null);
    private sealed record OwnedOperation(long Id, Guid Token, long Epoch, bool IsRecovery = false);
    private sealed class LeaseHeartbeat
    {
        public bool OwnershipLost { get; set; }
        public Task Completion { get; set; } = Task.CompletedTask;
    }
    private sealed class OwnershipLostException : Exception;
    private sealed class ProviderCallTimeoutException : Exception;
}
