using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Hangfire;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Infrastructure.Jobs;

public sealed record ManualWorkflowReceipt(string Code, Guid? OperationId, int OrganizationId, string? JobId = null);

public sealed class ManualWorkflowRuns(IDbContextFactory<AsapDbContext> contextFactory, StaffEligibilityService eligibility)
{
    private sealed record Reservation(long StaffUserId, Guid TenantId, string AuthenticationEmail, int OrganizationId, string? JobId);

    public async Task<ManualWorkflowReceipt> EnqueueAsync(CurrentStaff actor, int scope, Guid? operationId,
        IBackgroundJobClient jobs, CancellationToken cancellationToken)
    {
        var forbidden = new ManualWorkflowReceipt("staff_scope_forbidden", operationId, scope);
        await using var db = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using (var transaction = await db.Database.BeginTransactionAsync(cancellationToken))
        {
            var organizations = new HashSet<int> { actor.OrganizationId, scope };
            if (!await StaffEligibilityService.LockOrganizationsAsync(db, organizations, cancellationToken) ||
                !OrganizationAuthority.IsActiveScope(db.Organizations.Local.Single(item => item.Id == scope)))
            {
                return forbidden;
            }
            var current = await eligibility.RevalidateLockedAsync(db, actor, scope, StaffRoleRequirement.Admin,
                true, organizations, cancellationToken);
            if (current.Outcome != StaffEligibilityOutcome.Allowed || current.Staff!.Role != actor.Role ||
                current.Staff.OrganizationId != actor.OrganizationId)
            {
                return forbidden;
            }
            if (!operationId.HasValue || operationId.Value == Guid.Empty)
            {
                return new("operation_id_required", operationId, scope);
            }
            var existing = await db.Database.SqlQuery<Reservation>($"""
                SELECT StaffUserId, TenantId, AuthenticationEmail, OrganizationId, JobId
                FROM asap.ManualWorkflowRun WITH (UPDLOCK,HOLDLOCK) WHERE OperationId = {operationId}
                """).SingleOrDefaultAsync(cancellationToken);
            if (existing is not null)
            {
                if (existing.StaffUserId != actor.Id || existing.TenantId != actor.EntraTenantId ||
                    existing.AuthenticationEmail != actor.AuthenticationEmail || existing.OrganizationId != scope)
                {
                    return new("operation_id_conflict", operationId, scope);
                }
                return new(existing.JobId is null ? "enqueue_unconfirmed" : "queued", operationId, scope, existing.JobId);
            }
            await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO asap.ManualWorkflowRun (OperationId, StaffUserId, TenantId, AuthenticationEmail, OrganizationId)
                VALUES ({operationId}, {actor.Id}, {actor.EntraTenantId}, {actor.AuthenticationEmail}, {scope})
                """, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }

        // Only the reservation creator can enqueue. A crash anywhere beyond this commit leaves
        // an unresolved receipt until Hangfire creation is acknowledged or the worker claims it.
        cancellationToken.ThrowIfCancellationRequested();
        var evidence = new StaffJobEvidence(actor.Id, actor.AuthenticationEmail, actor.EntraTenantId);
        var jobId = jobs.Enqueue<BackgroundWorkflowJobs>(job =>
            job.ProcessManualWorkflowAsync(evidence, scope, operationId.Value, null!, CancellationToken.None));
        if (string.IsNullOrWhiteSpace(jobId))
        {
            return new("enqueue_unconfirmed", operationId, scope);
        }
        await db.Database.ExecuteSqlInterpolatedAsync($"""
            UPDATE asap.ManualWorkflowRun SET JobId = {jobId} WHERE OperationId = {operationId}
            """, cancellationToken);
        return new("queued", operationId, scope, jobId);
    }

    public async Task<bool> ClaimAsync(StaffJobEvidence actor, int scope, Guid operationId, string jobId,
        CancellationToken cancellationToken)
    {
        await using var db = await contextFactory.CreateDbContextAsync(cancellationToken);
        return await db.Database.ExecuteSqlInterpolatedAsync($"""
            UPDATE asap.ManualWorkflowRun SET StartedUtc = SYSUTCDATETIME(), JobId = {jobId}
            WHERE OperationId = {operationId} AND StaffUserId = {actor.StaffUserId} AND TenantId = {actor.TenantId}
              AND AuthenticationEmail = {actor.AuthenticationEmail} AND OrganizationId = {scope}
              AND StartedUtc IS NULL AND (JobId IS NULL OR JobId = {jobId})
            """, cancellationToken) == 1;
    }
}
