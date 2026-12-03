using System.Net;
using System.Net.Http.Json;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Jobs;
using Hangfire;
using Hangfire.Common;
using Hangfire.Server;
using Hangfire.States;
using Microsoft.Data.SqlClient;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    public async Task ManualWorkflowReplayQueuesAndExecutesOncePerAuthorizedIdentity()
    {
        var scope = await CreateFulfillmentLibraryAsync();
        var actor = await ReadConfiguredSuperAdminAsync();
        var admin = await CreateCorrectiveStaffAsync(actor, "admin", scope);
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var storage = factory.Services.GetRequiredService<JobStorage>();
        var jobs = factory.Services.GetRequiredService<IBackgroundJobClient>();
        var runs = factory.Services.GetRequiredService<ManualWorkflowRuns>();
        var before = ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow");
        var id = Guid.NewGuid();

        async Task<ManualWorkflowReceipt> PostAsync(Guid operationId)
        {
            using var response = await client.PostAsync($"/api/asap/staff/workflow/manual-runs?organizationId={scope}&operationId={operationId}", null);
            Assert.IsTrue(response.StatusCode is HttpStatusCode.Accepted or HttpStatusCode.ServiceUnavailable,
                await response.Content.ReadAsStringAsync());
            return (await response.Content.ReadFromJsonAsync<ManualWorkflowReceipt>())!;
        }

        try
        {
            var concurrent = await Task.WhenAll(PostAsync(id), PostAsync(id));
            // Discard the first acknowledgement. Reloading and repeating the POST must find the same real job.
            var replay = await PostAsync(id);
            Assert.AreEqual("queued", replay.Code);
            Assert.IsNotNull(replay.JobId);
            Assert.IsTrue(concurrent.Any(item => item.Code == "queued"));
            Assert.IsTrue(concurrent.All(item => item.JobId == replay.JobId || item.Code == "enqueue_unconfirmed" && item.JobId is null));
            Assert.AreEqual("operation_id_conflict", (await runs.EnqueueAsync(actor, 1, id, jobs, CancellationToken.None)).Code);
            var other = await ReadCorrectiveStaffAsync(admin);
            var conflict = await runs.EnqueueAsync(other, scope, id, jobs, CancellationToken.None);
            Assert.AreEqual("operation_id_conflict", conflict.Code);
            Assert.IsNull(conflict.JobId);
            var second = await PostAsync(Guid.NewGuid());
            Assert.IsNotNull(second.JobId);
            Assert.AreNotEqual(replay.JobId, second.JobId);
            CollectionAssert.AreEquivalent(new[] { replay.JobId, second.JobId },
                ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow").Except(before).ToArray());

            Assert.AreEqual("completed", (await ExecuteManualJobAsync(storage, replay.JobId)).Code);
            Assert.AreEqual("manual_run_already_claimed", (await ExecuteManualJobAsync(storage, replay.JobId)).Code);
            Assert.AreEqual("completed", (await ExecuteManualJobAsync(storage, second.JobId)).Code);

            var owned = await runs.EnqueueAsync(other, scope, Guid.NewGuid(), jobs, CancellationToken.None);
            await DeactivateCorrectiveStaffAsync(admin.Id);
            Assert.AreEqual("staff_scope_forbidden", (await runs.EnqueueAsync(other, scope, owned.OperationId, jobs, CancellationToken.None)).Code);
            Assert.AreEqual("staff_scope_forbidden", (await ExecuteManualJobAsync(storage, owned.JobId!)).Code);
            await ExecuteNonQueryAsync("UPDATE asap.Organization SET IsActive=0 WHERE Id=@scope;", ("@scope", scope));
            Assert.AreEqual("staff_scope_forbidden", (await runs.EnqueueAsync(actor, scope, id, jobs, CancellationToken.None)).Code);
        }
        finally
        {
            DeleteHangfireJobs(jobs, ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow").Except(before));
            await ExecuteNonQueryAsync("""
                DELETE FROM asap.ManualWorkflowRun WHERE OrganizationId=@scope;
                DELETE FROM asap.AdministrativeAudit WHERE OrganizationId=@scope;
                DELETE FROM asap.StaffUser WHERE Id=@admin;
                """,
                ("@scope", scope), ("@admin", admin.Id));
            await DeleteFulfillmentLibraryAsync(scope);
        }
    }

    private async Task<WorkflowRunResult> ExecuteManualJobAsync(JobStorage storage, string jobId)
    {
        var job = ReadEnqueuedHangfireJob(storage, jobId);
        using var connection = storage.GetConnection();
        var context = new PerformContext(storage, connection, new BackgroundJob(jobId, job, DateTime.UtcNow), new JobCancellationToken(false));
        return await factory!.Services.GetRequiredService<BackgroundWorkflowJobs>().ProcessManualWorkflowAsync(
            (StaffJobEvidence)job.Args[0], (int)job.Args[1], (Guid)job.Args[2], context, CancellationToken.None);
    }

    [TestMethod]
    public async Task ManualWorkflowReplayPreservesReservationAcrossEnqueueAndReceiptFailures()
    {
        var scope = await CreateFulfillmentLibraryAsync();
        var actor = await ReadConfiguredSuperAdminAsync();
        var runs = factory!.Services.GetRequiredService<ManualWorkflowRuns>();
        var jobs = factory.Services.GetRequiredService<IBackgroundJobClient>();
        var storage = factory.Services.GetRequiredService<JobStorage>();
        var before = ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow");
        var id = Guid.NewGuid();
        try
        {
            await ExecuteNonQueryAsync("""
                CREATE TRIGGER asap.ManualReplayFixture ON asap.ManualWorkflowRun AFTER INSERT AS
                THROW 51000, 'Fixture reservation failure', 1;
                """);
            await Assert.ThrowsExactlyAsync<SqlException>(() => runs.EnqueueAsync(actor, scope, id, jobs, CancellationToken.None));
            CollectionAssert.AreEqual(before, ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow"));
            await ExecuteNonQueryAsync("DROP TRIGGER asap.ManualReplayFixture");

            var failure = new WorkflowEnqueueFixture((_, _) => throw new InvalidOperationException("Enqueue unavailable"));
            await Assert.ThrowsExactlyAsync<InvalidOperationException>(() => runs.EnqueueAsync(actor, scope, id, failure, CancellationToken.None));
            Assert.AreEqual("enqueue_unconfirmed", (await runs.EnqueueAsync(actor, scope, id, jobs, CancellationToken.None)).Code);
            CollectionAssert.AreEqual(before, ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow"));

            using var cancelled = new CancellationTokenSource();
            var interrupted = new WorkflowEnqueueFixture((job, state) =>
            {
                var created = jobs.Create(job, state);
                cancelled.Cancel();
                return created;
            });
            var lost = Guid.NewGuid();
            await Assert.ThrowsAsync<OperationCanceledException>(() => runs.EnqueueAsync(actor, scope, lost, interrupted, cancelled.Token));
            var unresolved = await runs.EnqueueAsync(actor, scope, lost, jobs, CancellationToken.None);
            Assert.AreEqual("enqueue_unconfirmed", unresolved.Code);
            Assert.IsNull(unresolved.JobId);
            var createdJobId = ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow").Except(before).Single();
            Assert.AreEqual("completed", (await ExecuteManualJobAsync(storage, createdJobId)).Code);
            Assert.AreEqual(createdJobId, (await runs.EnqueueAsync(actor, scope, lost, jobs, CancellationToken.None)).JobId);
            Assert.AreEqual("manual_run_already_claimed", (await ExecuteManualJobAsync(storage, createdJobId)).Code);
            CollectionAssert.AreEqual(new[] { createdJobId }, ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow").Except(before).ToArray());

            var acknowledgedJobs = ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow");
            var lostAcknowledgement = new WorkflowEnqueueFixture((job, state) =>
            {
                jobs.Create(job, state);
                throw new InvalidOperationException("Hangfire committed the job but its acknowledgement was lost");
            });
            var unacknowledged = Guid.NewGuid();
            await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
                runs.EnqueueAsync(actor, scope, unacknowledged, lostAcknowledgement, CancellationToken.None));
            var pending = await runs.EnqueueAsync(actor, scope, unacknowledged, jobs, CancellationToken.None);
            Assert.AreEqual("enqueue_unconfirmed", pending.Code);
            Assert.IsNull(pending.JobId);
            var persistedJobId = ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow").Except(acknowledgedJobs).Single();
            Assert.AreEqual("completed", (await ExecuteManualJobAsync(storage, persistedJobId)).Code);
            Assert.AreEqual("manual_run_already_claimed", (await ExecuteManualJobAsync(storage, persistedJobId)).Code);
            var recovered = await runs.EnqueueAsync(actor, scope, unacknowledged, jobs, CancellationToken.None);
            Assert.AreEqual("queued", recovered.Code);
            Assert.AreEqual(persistedJobId, recovered.JobId);
            CollectionAssert.AreEqual(new[] { persistedJobId }, ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow").Except(acknowledgedJobs).ToArray());
        }
        finally
        {
            await ExecuteNonQueryAsync("DROP TRIGGER IF EXISTS asap.ManualReplayFixture");
            DeleteHangfireJobs(jobs, ReadOperationalAuthorityEnqueuedJobIds(storage, "asap-workflow").Except(before));
            await ExecuteNonQueryAsync("DELETE FROM asap.ManualWorkflowRun WHERE OrganizationId=@scope", ("@scope", scope));
            await DeleteFulfillmentLibraryAsync(scope);
        }
    }

    private sealed class WorkflowEnqueueFixture(Func<Job, IState, string> create) : IBackgroundJobClient
    {
        public string Create(Job job, IState state) => create(job, state);
        public bool ChangeState(string jobId, IState state, string expectedState) => throw new NotSupportedException();
    }
}
