using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using Asap.Web.Features.Email;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Security;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    private const string AcceptedCleanupMessageId = "9cb60d5b-ff51-4bb2-8ee5-2becf4132c48";

    [TestMethod]
    public async Task FileCaptureCancelledAfterIntentReleasesClaimAndRetriesOnce()
    {
        var seeded = await SeedSensitiveOutboxAsync("file-cancel-before-capture");
        var output = Path.Combine(temporaryDirectory, $"capture-{Guid.NewGuid():N}");
        using var caller = new CancellationTokenSource();
        await using var context = await ActivityContexts().CreateDbContextAsync();
        var clock = timeProvider!.GetUtcNow();
        var file = new FileEmailSender(output, timeProvider);
        var sender = new SavedEmailDispatchChangeSender(file, async () =>
        {
            var intent = await context.EmailOutbox.AsNoTracking().SingleAsync(item => item.Id == seeded.OutboxId);
            Assert.AreEqual("sending", intent.Status);
            Assert.AreEqual("file", intent.AttemptDeliveryMode);
            Assert.IsNull(intent.LastErrorCode);
            caller.Cancel();
        });
        var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
        await Assert.ThrowsExactlyAsync<OperationCanceledException>(() => jobs.DeliverAsync(seeded.OutboxId, caller.Token));
        var row = await context.EmailOutbox.SingleAsync(item => item.Id == seeded.OutboxId);
        Assert.IsFalse(Directory.Exists(output));
        Assert.AreEqual("pending", row.Status);
        Assert.AreEqual("pre_send_cancelled", row.LastErrorCode);
        Assert.AreEqual(0, row.AttemptCount);
        Assert.AreEqual(clock.UtcDateTime.AddMinutes(1), row.NextAttemptUtc);
        Assert.IsNull(row.LeaseId);
        Assert.IsNull(row.AttemptDeliveryMode);
        Assert.IsNull(row.ProviderMessageId);

        var retry = CreateEmailOutboxJobs(file, EmailOutboxRuntimeOptions.Default);
        try
        {
            timeProvider.SetUtcNow(clock.AddMinutes(1));
            await retry.DeliverAsync(row.Id, CancellationToken.None);
            await retry.DeliverAsync(row.Id, CancellationToken.None);
            await context.Entry(row).ReloadAsync();
            Assert.AreEqual("sent", row.Status);
            Assert.AreEqual(1, row.AttemptCount);
            Assert.AreEqual("file", row.AttemptDeliveryMode);
            StringAssert.StartsWith(row.ProviderMessageId, "file:");
            Assert.HasCount(1, Directory.GetFiles(output));
        }
        finally
        {
            timeProvider.SetUtcNow(clock);
        }
    }

    [TestMethod]
    public async Task PostmarkBusinessEmailCancelledAtDispatchIsReleasedBeforeSubmission()
    {
        var contexts = ActivityContexts();
        var protector = factory!.Services.GetRequiredService<IntegrationCredentialProtector>();
        var confirmation = await CreateActivityConfirmationAsync();
        var settings = await ConfigureEmailOutcomePostmarkAsync(contexts, protector);
        var now = timeProvider!.GetUtcNow();
        try
        {
            var handler = new SavedEmailPostmarkHandler();
            using var client = new HttpClient(handler);
            var postmark = new PostmarkEmailSender(contexts, protector, new EmailOutcomeHttpClientFactory(client),
                NullLogger<PostmarkEmailSender>.Instance);
            using var caller = new CancellationTokenSource();
            var sender = new SavedEmailDispatchChangeSender(postmark, () =>
            {
                caller.Cancel();
                return Task.CompletedTask;
            });
            var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
            await Assert.ThrowsExactlyAsync<OperationCanceledException>(() => jobs.DeliverAsync(confirmation.OutboxId, caller.Token));
            await using var context = await contexts.CreateDbContextAsync();
            var row = await context.EmailOutbox.SingleAsync(item => item.Id == confirmation.OutboxId);
            Assert.AreEqual(1, handler.ReadinessCalls);
            Assert.HasCount(0, handler.Sends);
            Assert.AreEqual("pending", row.Status);
            Assert.AreEqual("pre_send_cancelled", row.LastErrorCode);
            Assert.AreEqual(now.UtcDateTime.AddMinutes(1), row.NextAttemptUtc);
            Assert.AreEqual(0, row.AttemptCount);
            Assert.IsNull(row.LeaseId);
            Assert.IsNull(row.AttemptDeliveryMode);
            Assert.IsNull(row.ProviderMessageId);
            var events = await ActivityEventsAsync(row.Id);
            CollectionAssert.AreEqual(new[] { "queued", "claimed", "send_intent", "pre_send_released" },
                events.Select(item => item.EventType).ToArray());

            timeProvider.SetUtcNow(now.AddMinutes(1));
            var retry = CreateEmailOutboxJobs(postmark, EmailOutboxRuntimeOptions.Default);
            await retry.DeliverAsync(row.Id, CancellationToken.None);
            await retry.DeliverAsync(row.Id, CancellationToken.None);
            await context.Entry(row).ReloadAsync();
            Assert.AreEqual("sent", row.Status);
            Assert.AreEqual(1, row.AttemptCount);
            Assert.HasCount(1, handler.Sends);
        }
        finally
        {
            timeProvider.SetUtcNow(now);
            await RestoreEmailOutcomePostmarkAsync(contexts, settings);
            await DeletePostCommitSuggestionAsync(confirmation.Title, null);
        }
    }

    [TestMethod]
    public async Task PostmarkInvalidSenderIsSuppressedBeforeSendIntent()
    {
        var contexts = ActivityContexts();
        var protector = factory!.Services.GetRequiredService<IntegrationCredentialProtector>();
        var confirmation = await CreateActivityConfirmationAsync();
        var settings = await ConfigureEmailOutcomePostmarkAsync(contexts, protector);
        try
        {
            await using var context = await contexts.CreateDbContextAsync();
            var row = await context.EmailOutbox.SingleAsync(item => item.Id == confirmation.OutboxId);
            row.FromAddress = "invalid-sender";
            await context.SaveChangesAsync();
            var handler = new SavedEmailPostmarkHandler();
            using var client = new HttpClient(handler);
            var sender = new PostmarkEmailSender(contexts, protector, new EmailOutcomeHttpClientFactory(client),
                NullLogger<PostmarkEmailSender>.Instance);
            await CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default).DeliverAsync(row.Id, CancellationToken.None);
            await context.Entry(row).ReloadAsync();
            Assert.HasCount(0, handler.Sends);
            Assert.AreEqual("suppressed", row.Status);
            Assert.AreEqual("sender_invalid", row.SuppressionReason);
            Assert.IsNull(row.AttemptDeliveryMode);
            Assert.IsNull(row.ProviderMessageId);
            var events = await ActivityEventsAsync(row.Id);
            CollectionAssert.AreEqual(new[] { "queued", "claimed", "suppressed" }, events.Select(item => item.EventType).ToArray());
            Assert.AreEqual("sender_invalid", events[^1].ReasonCode);
        }
        finally
        {
            await RestoreEmailOutcomePostmarkAsync(contexts, settings);
            await DeletePostCommitSuggestionAsync(confirmation.Title, null);
        }
    }

    [TestMethod]
    public async Task OutboxDeadlineExpiresWhileSendIntentWaitsOnSqlLock()
    {
        var confirmation = await CreateActivityConfirmationAsync();
        var now = timeProvider!.GetUtcNow();
        try
        {
            await using var blocker = new SqlConnection(databaseConnectionString);
            await blocker.OpenAsync();
            await using var transaction = (SqlTransaction)await blocker.BeginTransactionAsync();
            var sender = new ActivityEmailSender { OnReadiness = async ct =>
            {
                // A shared lock allows the evidence read but blocks the intent UPDATE.
                await using var read = new SqlCommand("SELECT [Id] FROM [asap].[EmailOutbox] WITH (HOLDLOCK, ROWLOCK) WHERE [Id] = @id", blocker, transaction);
                read.Parameters.AddWithValue("@id", confirmation.OutboxId);
                await read.ExecuteScalarAsync(ct);
                return EmailTransportReadiness.Configured;
            } };
            var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
            var delivery = jobs.DeliverAsync(confirmation.OutboxId, TestContext.CancellationToken);
            try
            {
                await WaitForCorrectiveSqlBlockAsync(blocker.ServerProcessId, TestContext.CancellationToken);
                timeProvider.SetUtcNow(now.Add(EmailOutboxRuntimeOptions.Default.ProviderStartDeadline).AddSeconds(1));
            }
            finally
            {
                await transaction.RollbackAsync();
                await delivery;
            }
            Assert.AreEqual(0, sender.SendCount);
            var state = await ReadOutboxStateAsync(confirmation.OutboxId);
            Assert.AreEqual("provider_start_deadline_exceeded", state.LastErrorCode);
            var events = await ActivityEventsAsync(confirmation.OutboxId);
            CollectionAssert.AreEqual(new[] { "queued", "claimed", "pre_send_deferred" }, events.Select(item => item.EventType).ToArray());
        }
        finally
        {
            timeProvider.SetUtcNow(now);
            await DeletePostCommitSuggestionAsync(confirmation.Title, null);
        }
    }

    [TestMethod]
    [DataRow("Live", "Sandbox", "postmark", "provider_accepted")]
    [DataRow("Sandbox", "Live", "postmark_sandbox", "non_delivery")]
    public async Task PostmarkTokenRotationPreservesTheCheckedServerAndDeliveryEvidence(
        string initialMode, string rotatedMode, string expectedMode, string expectedEvent)
    {
        var contexts = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var protector = factory.Services.GetRequiredService<IntegrationCredentialProtector>();
        var confirmation = await CreateActivityConfirmationAsync();
        var settings = await ConfigureEmailOutcomePostmarkAsync(contexts, protector);
        try
        {
            const string rotatedToken = "rotated-test-token";
            var requests = new List<(HttpMethod Method, string Token)>();
            using var client = new HttpClient(new EmailOutcomePostmarkHandler(async (request, ct) =>
            {
                var token = request.Headers.GetValues("X-Postmark-Server-Token").Single();
                requests.Add((request.Method, token));
                if (request.Method == HttpMethod.Get)
                {
                    var mode = token == rotatedToken ? rotatedMode : initialMode;
                    await using var edit = await contexts.CreateDbContextAsync(ct);
                    var system = await edit.EmailSettings.SingleAsync(item => item.OrganizationId == 1, ct);
                    system.ProtectedServerToken = protector.Protect(rotatedToken);
                    await edit.SaveChangesAsync(ct);
                    return new HttpResponseMessage(HttpStatusCode.OK)
                    {
                        Content = new StringContent($$"""{"ID":42,"DeliveryType":"{{mode}}"}""")
                    };
                }
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"ErrorCode":0,"MessageID":"accepted-test-email"}""")
                };
            }));
            var sender = new PostmarkEmailSender(contexts, protector, new EmailOutcomeHttpClientFactory(client),
                NullLogger<PostmarkEmailSender>.Instance);
            await CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default).DeliverAsync(confirmation.OutboxId, CancellationToken.None);
            Assert.HasCount(2, requests);
            Assert.AreEqual(HttpMethod.Get, requests[0].Method);
            Assert.AreNotEqual(rotatedToken, requests[0].Token);
            Assert.AreEqual((HttpMethod.Post, requests[0].Token), requests[1]);
            await using var context = await contexts.CreateDbContextAsync();
            var row = await context.EmailOutbox.SingleAsync(item => item.Id == confirmation.OutboxId);
            Assert.AreEqual("sent", row.Status);
            Assert.AreEqual(expectedMode, row.AttemptDeliveryMode);
            var events = await ActivityEventsAsync(row.Id);
            Assert.AreEqual(expectedMode, events.Single(item => item.EventType == "send_intent").DeliveryMode);
            Assert.AreEqual(expectedMode, events.Single(item => item.EventType == expectedEvent).DeliveryMode);
        }
        finally
        {
            await RestoreEmailOutcomePostmarkAsync(contexts, settings);
            await DeletePostCommitSuggestionAsync(confirmation.Title, null);
        }
    }

    [TestMethod]
    [DataRow("response_content", false)]
    [DataRow("response_content", true)]
    [DataRow("response_stream", false)]
    [DataRow("response_stream", true)]
    public async Task PostmarkAcceptedResultSurvivesResponseCleanupFailureAndCannotBeReplayed(
        string cleanupMode,
        bool cancelCallerAtCleanup)
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var credentialProtector = factory.Services.GetRequiredService<IntegrationCredentialProtector>();
        var actor = await ReadConfiguredSuperAdminAsync();
        var seeded = await SeedSensitiveOutboxAsync($"accepted-cleanup-{Guid.NewGuid():N}");
        using var cancellation = new CancellationTokenSource();
        var cleanup = new PostmarkCleanupResponseFixture(
            cleanupMode,
            "{\"ErrorCode\":0,\"MessageID\":\"9cb60d5b-ff51-4bb2-8ee5-2becf4132c48\"}",
            cancelCallerAtCleanup ? cancellation : null);
        var postCount = 0;
        EmailOutcomeSystemSettingsSnapshot? settings = null;

        using var client = new HttpClient(new EmailOutcomePostmarkHandler((request, _) =>
        {
            if (request.Method == HttpMethod.Get && request.RequestUri?.AbsolutePath == "/server")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"ID\":42,\"DeliveryType\":\"Live\"}", Encoding.UTF8, "application/json")
                });
            }

            if (request.Method == HttpMethod.Post && request.RequestUri?.AbsolutePath == "/email")
            {
                Interlocked.Increment(ref postCount);
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = cleanup.Content
                });
            }

            return Task.FromException<HttpResponseMessage>(
                new InvalidOperationException(
                    $"Unexpected Postmark request: {request.Method} {request.RequestUri?.AbsolutePath}."));
        }));

        try
        {
            settings = await ConfigureEmailOutcomePostmarkAsync(contextFactory, credentialProtector);
            var sender = new PostmarkEmailSender(
                contextFactory,
                credentialProtector,
                new EmailOutcomeHttpClientFactory(client),
                NullLogger<PostmarkEmailSender>.Instance);
            var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
            var before = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("pending", before.Status);
            Assert.AreEqual(0, before.AttemptCount);
            Assert.IsNull(before.SendingStartedUtc);
            Assert.IsNull(before.LeaseId);
            var beforeCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, before.BusinessKey!);
            Assert.AreEqual(1, beforeCounts.OutboxRows);
            Assert.AreEqual(0, beforeCounts.DeliveryEvents);

            await jobs.DeliverAsync(seeded.OutboxId, cancellation.Token);

            Assert.AreEqual(cancelCallerAtCleanup, cancellation.IsCancellationRequested);
            Assert.AreEqual(1, Volatile.Read(ref postCount));
            Assert.AreEqual(1, cleanup.CleanupCount,
                "The selected real response-content or parsed response-stream cleanup must run exactly once.");
            Assert.IsTrue(cleanup.CleanupFaultObserved,
                "The test must exercise a cleanup fault after the Postmark response body was parsed.");
            var sent = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("sent", sent.Status);
            Assert.AreEqual(AcceptedCleanupMessageId, sent.ProviderMessageId);
            Assert.AreEqual(1, sent.AttemptCount);
            Assert.IsNull(sent.LastErrorCode);
            Assert.IsNull(sent.LastErrorDetail);
            Assert.IsNull(sent.SendingStartedUtc);
            Assert.IsNull(sent.LeaseId);
            Assert.IsNull(sent.LeaseExpiresUtc);
            Assert.IsNotNull(sent.LastAttemptUtc);
            Assert.AreNotEqual(Convert.ToHexString(before.RowVersion), Convert.ToHexString(sent.RowVersion));
            var sentCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, sent.BusinessKey!);
            Assert.AreEqual(beforeCounts.OutboxRows, sentCounts.OutboxRows);

            await jobs.SweepAsync(CancellationToken.None);
            CollectionAssert.DoesNotContain(dispatcher!.EnqueuedIds, seeded.OutboxId);

            var operations = new EmailOperationsService(
                contextFactory,
                dispatcher,
                sender,
                factory.Services.GetRequiredService<RecipientDomainPolicy>(),
                timeProvider!,
                factory.Services.GetRequiredService<StaffEligibilityService>());
            var retry = await operations.RetryAsync(
                actor,
                seeded.OutboxId,
                StaffVersion.Encode(sent.RowVersion),
                CancellationToken.None);
            Assert.AreEqual("email_not_retryable", retry.Code);

            await jobs.DeliverAsync(seeded.OutboxId, CancellationToken.None);
            Assert.AreEqual(1, Volatile.Read(ref postCount));
            AssertEmailOutcomeDispatchSnapshotEqual(
                sent,
                await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId));
            var afterCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, sent.BusinessKey!);
            Assert.AreEqual(sentCounts.OutboxRows, afterCounts.OutboxRows);
            Assert.AreEqual(sentCounts.DeliveryEvents, afterCounts.DeliveryEvents);
        }
        finally
        {
            try
            {
                await DeleteEmailOutcomeFixtureAsync(seeded);
            }
            finally
            {
                if (settings is not null)
                {
                    await RestoreEmailOutcomePostmarkAsync(contextFactory, settings);
                }
            }
        }
    }

    [TestMethod]
    [DataRow("response_content")]
    [DataRow("response_stream")]
    public async Task PostmarkParserFailureRemainsPrimaryWhenResponseCleanupAlsoFails(string cleanupMode)
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var credentialProtector = factory.Services.GetRequiredService<IntegrationCredentialProtector>();
        using var cancellation = new CancellationTokenSource();
        var cleanup = new PostmarkCleanupResponseFixture(
            cleanupMode,
            "{\"ErrorCode\":0,",
            cancellation);
        var postCount = 0;
        EmailOutcomeSystemSettingsSnapshot? settings = null;

        using var client = new HttpClient(new EmailOutcomePostmarkHandler((request, _) =>
        {
            if (request.Method == HttpMethod.Get && request.RequestUri?.AbsolutePath == "/server")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"ID":42,"DeliveryType":"Live"}""")
                });
            }
            if (request.Method == HttpMethod.Post && request.RequestUri?.AbsolutePath == "/email")
            {
                Interlocked.Increment(ref postCount);
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = cleanup.Content
                });
            }

            return Task.FromException<HttpResponseMessage>(
                new InvalidOperationException(
                    $"Unexpected Postmark request: {request.Method} {request.RequestUri?.AbsolutePath}."));
        }));

        try
        {
            settings = await ConfigureEmailOutcomePostmarkAsync(contextFactory, credentialProtector);
            var sender = new PostmarkEmailSender(
                contextFactory,
                credentialProtector,
                new EmailOutcomeHttpClientFactory(client),
                NullLogger<PostmarkEmailSender>.Instance);
            var parserFailure = await Assert.ThrowsAsync<JsonException>(() => sender.SendAsync(
                new EmailEnvelope(
                    1,
                    2,
                    null,
                    "recipient@example.org",
                    "sender@example.org",
                    null,
                    "Cleanup boundary test",
                    "Test message body",
                    null),
                cancellation.Token));

            Assert.IsNotNull(parserFailure);
            Assert.AreEqual(0L, parserFailure.LineNumber);
            Assert.AreEqual(14L, parserFailure.BytePositionInLine);
            Assert.IsTrue(cancellation.IsCancellationRequested,
                "The caller is canceled only when parsed-response cleanup begins.");
            Assert.AreEqual(1, Volatile.Read(ref postCount));
            Assert.AreEqual(1, cleanup.CleanupCount,
                "The selected cleanup hook must run after the malformed body has been read.");
            Assert.IsTrue(cleanup.CleanupFaultObserved);
        }
        finally
        {
            if (settings is not null)
            {
                await RestoreEmailOutcomePostmarkAsync(contextFactory, settings);
            }
        }
    }

    [TestMethod]
    public async Task AcceptedPostmarkResultIsRecordedAfterCallerCancellationAndNeverRetried()
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        var seeded = await SeedSensitiveOutboxAsync($"accepted-cancel-{Guid.NewGuid():N}");
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var credentialProtector = factory.Services.GetRequiredService<IntegrationCredentialProtector>();
        EmailOutcomeSystemSettingsSnapshot? settings = null;
        var postCount = 0;

        using var client = new HttpClient(new EmailOutcomePostmarkHandler((request, _) =>
        {
            if (request.Method == HttpMethod.Get && request.RequestUri?.AbsolutePath == "/server")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"ID\":42,\"DeliveryType\":\"Live\"}", Encoding.UTF8, "application/json")
                });
            }

            if (request.Method == HttpMethod.Post && request.RequestUri?.AbsolutePath == "/email")
            {
                Interlocked.Increment(ref postCount);
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"ErrorCode\":0,\"MessageID\":\"accepted-email-368\"}",
                        Encoding.UTF8,
                        "application/json")
                });
            }

            return Task.FromException<HttpResponseMessage>(
                new InvalidOperationException(
                    $"Unexpected Postmark request: {request.Method} {request.RequestUri?.AbsolutePath}."));
        }));

        using var cancellation = new CancellationTokenSource();
        try
        {
            settings = await ConfigureEmailOutcomePostmarkAsync(contextFactory, credentialProtector);
            var postmarkSender = new PostmarkEmailSender(
                contextFactory,
                credentialProtector,
                new EmailOutcomeHttpClientFactory(client),
                NullLogger<PostmarkEmailSender>.Instance);
            var sender = new EmailOutcomeCancelAfterAcceptedSender(postmarkSender, cancellation);
            var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
            var before = await ReadEmailOutcomeSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("pending", before.Status);
            Assert.AreEqual(0, before.AttemptCount);
            Assert.IsNull(before.LeaseId);

            await jobs.DeliverAsync(seeded.OutboxId, cancellation.Token);
            Assert.IsTrue(cancellation.IsCancellationRequested);
            Assert.AreEqual(1, Volatile.Read(ref postCount));

            var sent = await ReadEmailOutcomeSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("sent", sent.Status);
            Assert.AreEqual("accepted-email-368", sent.ProviderMessageId);
            Assert.AreEqual(1, sent.AttemptCount);
            Assert.IsNull(sent.LastErrorCode);
            Assert.IsNull(sent.SendingStartedUtc);
            Assert.IsNull(sent.LeaseId);
            Assert.IsNull(sent.LeaseExpiresUtc);
            Assert.AreNotEqual(Convert.ToHexString(before.RowVersion), Convert.ToHexString(sent.RowVersion));

            await jobs.SweepAsync(CancellationToken.None);
            CollectionAssert.DoesNotContain(dispatcher!.EnqueuedIds, seeded.OutboxId);

            var operations = new EmailOperationsService(
                contextFactory,
                dispatcher,
                sender,
                factory.Services.GetRequiredService<RecipientDomainPolicy>(),
                timeProvider!,
                factory.Services.GetRequiredService<StaffEligibilityService>());
            var retry = await operations.RetryAsync(
                actor,
                seeded.OutboxId,
                StaffVersion.Encode(sent.RowVersion),
                CancellationToken.None);
            Assert.AreEqual("email_not_retryable", retry.Code);

            await jobs.DeliverAsync(seeded.OutboxId, CancellationToken.None);
            Assert.AreEqual(1, Volatile.Read(ref postCount));
            var unchanged = await ReadEmailOutcomeSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("sent", unchanged.Status);
            Assert.AreEqual("accepted-email-368", unchanged.ProviderMessageId);
            CollectionAssert.AreEqual(sent.RowVersion, unchanged.RowVersion);
        }
        finally
        {
            try
            {
                await DeleteEmailOutcomeFixtureAsync(seeded);
            }
            finally
            {
                if (settings is not null)
                {
                    await RestoreEmailOutcomePostmarkAsync(contextFactory, settings);
                }
            }
        }
    }

    [TestMethod]
    public async Task AcceptedPostmarkResultWithLostSqlFenceRemainsQuarantinedAndCannotBeReplayed()
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        var seeded = await SeedSensitiveOutboxAsync($"accepted-fence-loss-{Guid.NewGuid():N}");
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var credentialProtector = factory.Services.GetRequiredService<IntegrationCredentialProtector>();
        EmailOutcomeSystemSettingsSnapshot? settings = null;
        using var cancellation = new CancellationTokenSource();
        var postCount = 0;

        using var client = new HttpClient(new EmailOutcomePostmarkHandler(async (request, _) =>
        {
            if (request.Method == HttpMethod.Get && request.RequestUri?.AbsolutePath == "/server")
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"ID\":42,\"DeliveryType\":\"Live\"}", Encoding.UTF8, "application/json")
                };
            }

            if (request.Method == HttpMethod.Post && request.RequestUri?.AbsolutePath == "/email")
            {
                Interlocked.Increment(ref postCount);
                // Compete with the accepted-response recorder by expiring and rowversioning its live lease.
                await SetLeaseExpiryAsync(seeded.OutboxId, expired: true);
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"ErrorCode\":0,\"MessageID\":\"accepted-before-fence-loss\"}",
                        Encoding.UTF8,
                        "application/json")
                };
            }

            throw new InvalidOperationException(
                $"Unexpected Postmark request: {request.Method} {request.RequestUri?.AbsolutePath}.");
        }));

        try
        {
            settings = await ConfigureEmailOutcomePostmarkAsync(contextFactory, credentialProtector);
            var postmarkSender = new PostmarkEmailSender(
                contextFactory,
                credentialProtector,
                new EmailOutcomeHttpClientFactory(client),
                NullLogger<PostmarkEmailSender>.Instance);
            var sender = new EmailOutcomeCancelAfterAcceptedSender(postmarkSender, cancellation);
            var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
            var before = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("pending", before.Status);
            Assert.AreEqual(0, before.AttemptCount);
            Assert.IsNull(before.LeaseId);
            var beforeCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, before.BusinessKey!);

            await Assert.ThrowsAsync<InvalidOperationException>(
                () => jobs.DeliverAsync(seeded.OutboxId, cancellation.Token));

            Assert.IsTrue(cancellation.IsCancellationRequested);
            Assert.AreEqual(1, Volatile.Read(ref postCount));
            var sending = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("sending", sending.Status);
            Assert.IsNull(sending.LastErrorCode);
            Assert.IsNull(sending.ProviderMessageId,
                "A provider ID is not durable until the fenced SQL completion succeeds.");
            Assert.AreEqual(1, sending.AttemptCount);
            Assert.IsNotNull(sending.LastAttemptUtc);
            Assert.IsNotNull(sending.SendingStartedUtc);
            Assert.IsNotNull(sending.LeaseId);
            Assert.IsNotNull(sending.LeaseExpiresUtc);
            Assert.AreNotEqual(Convert.ToHexString(before.RowVersion), Convert.ToHexString(sending.RowVersion));

            await jobs.SweepAsync(CancellationToken.None);
            var quarantined = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("failed", quarantined.Status);
            Assert.AreEqual("ambiguous_expired_lease", quarantined.LastErrorCode);
            StringAssert.Contains(quarantined.LastErrorDetail!, "unknown");
            Assert.AreEqual(sending.AttemptCount, quarantined.AttemptCount);
            Assert.AreEqual(sending.LastAttemptUtc, quarantined.LastAttemptUtc);
            Assert.AreEqual(sending.SendingStartedUtc, quarantined.SendingStartedUtc);
            Assert.IsNull(quarantined.ProviderMessageId);
            Assert.IsNull(quarantined.NextAttemptUtc);
            Assert.IsNull(quarantined.LeaseId);
            Assert.IsNull(quarantined.LeaseExpiresUtc);

            var operations = new EmailOperationsService(
                contextFactory,
                dispatcher!,
                sender,
                factory.Services.GetRequiredService<RecipientDomainPolicy>(),
                timeProvider!,
                factory.Services.GetRequiredService<StaffEligibilityService>());
            var retry = await operations.RetryAsync(
                actor,
                seeded.OutboxId,
                StaffVersion.Encode(quarantined.RowVersion),
                CancellationToken.None);
            Assert.AreEqual("email_not_retryable", retry.Code);

            await jobs.DeliverAsync(seeded.OutboxId, CancellationToken.None);
            Assert.AreEqual(1, Volatile.Read(ref postCount));
            AssertEmailOutcomeDispatchSnapshotEqual(
                quarantined,
                await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId));
            var afterCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, quarantined.BusinessKey!);
            Assert.AreEqual(beforeCounts.OutboxRows, afterCounts.OutboxRows);
            Assert.AreEqual(beforeCounts.DeliveryEvents, afterCounts.DeliveryEvents);
            CollectionAssert.DoesNotContain(dispatcher!.EnqueuedIds, seeded.OutboxId);
        }
        finally
        {
            try
            {
                await DeleteEmailOutcomeFixtureAsync(seeded);
            }
            finally
            {
                if (settings is not null)
                {
                    await RestoreEmailOutcomePostmarkAsync(contextFactory, settings);
                }
            }
        }
    }

    [TestMethod]
    public async Task PostDispatchUnknownLeaseIsQuarantinedAndCannotBeRetried()
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var credentialProtector = factory.Services.GetRequiredService<IntegrationCredentialProtector>();
        using var cancellation = new CancellationTokenSource();
        var postCount = 0;

        using var client = new HttpClient(new EmailOutcomePostmarkHandler((request, requestToken) =>
        {
            if (request.Method == HttpMethod.Get && request.RequestUri?.AbsolutePath == "/server")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"ID\":42,\"DeliveryType\":\"Live\"}", Encoding.UTF8, "application/json")
                });
            }

            if (request.Method == HttpMethod.Post && request.RequestUri?.AbsolutePath == "/email")
            {
                Interlocked.Increment(ref postCount);
                cancellation.Cancel();
                return Task.FromException<HttpResponseMessage>(new OperationCanceledException(
                    "Postmark accepted the request for dispatch, but no response was observed.",
                    requestToken));
            }

            return Task.FromException<HttpResponseMessage>(
                new InvalidOperationException(
                    $"Unexpected Postmark request: {request.Method} {request.RequestUri?.AbsolutePath}."));
        }));

        var seeded = await SeedSensitiveOutboxAsync($"unknown-cancel-{Guid.NewGuid():N}");
        EmailOutcomeSystemSettingsSnapshot? settings = null;
        try
        {
            settings = await ConfigureEmailOutcomePostmarkAsync(contextFactory, credentialProtector);
            var sender = new PostmarkEmailSender(
                contextFactory,
                credentialProtector,
                new EmailOutcomeHttpClientFactory(client),
                NullLogger<PostmarkEmailSender>.Instance);
            var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
            var before = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("pending", before.Status);
            Assert.IsNotNull(before.BusinessKey);
            Assert.AreEqual(0, before.AttemptCount);
            Assert.IsNull(before.SendingStartedUtc);
            Assert.IsNull(before.LeaseId);
            var beforeCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, before.BusinessKey!);
            Assert.AreEqual(1, beforeCounts.OutboxRows);

            await Assert.ThrowsAsync<OperationCanceledException>(
                () => jobs.DeliverAsync(seeded.OutboxId, cancellation.Token));

            Assert.IsTrue(cancellation.IsCancellationRequested);
            Assert.AreEqual(1, Volatile.Read(ref postCount));
            var sending = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual(seeded.OutboxId, sending.Id);
            Assert.AreEqual(before.BusinessKey, sending.BusinessKey);
            Assert.AreEqual("sending", sending.Status);
            Assert.AreEqual("provider_cancelled", sending.LastErrorCode);
            Assert.IsNotNull(sending.LastErrorDetail);
            Assert.IsNull(sending.ProviderMessageId);
            Assert.AreEqual(1, sending.AttemptCount);
            Assert.IsNotNull(sending.LastAttemptUtc);
            Assert.IsNotNull(sending.SendingStartedUtc);
            Assert.IsNotNull(sending.LeaseId);
            Assert.IsNotNull(sending.LeaseExpiresUtc);
            Assert.AreNotEqual(Convert.ToHexString(before.RowVersion), Convert.ToHexString(sending.RowVersion));

            await SetLeaseExpiryAsync(seeded.OutboxId, expired: true);
            var expired = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("sending", expired.Status);
            Assert.AreEqual(sending.BusinessKey, expired.BusinessKey);
            Assert.AreEqual(sending.AttemptCount, expired.AttemptCount);
            Assert.AreEqual(sending.SendingStartedUtc, expired.SendingStartedUtc);
            Assert.AreEqual(sending.LeaseId, expired.LeaseId);

            await jobs.SweepAsync(CancellationToken.None);
            var quarantined = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("failed", quarantined.Status);
            Assert.AreEqual(sending.LastErrorCode, quarantined.LastErrorCode);
            Assert.AreEqual(sending.LastErrorDetail, quarantined.LastErrorDetail);
            Assert.AreEqual(sending.BusinessKey, quarantined.BusinessKey);
            Assert.AreEqual(sending.AttemptCount, quarantined.AttemptCount);
            Assert.AreEqual(sending.LastAttemptUtc, quarantined.LastAttemptUtc);
            Assert.AreEqual(sending.SendingStartedUtc, quarantined.SendingStartedUtc);
            Assert.IsNull(quarantined.ProviderMessageId);
            Assert.IsNull(quarantined.NextAttemptUtc);
            Assert.IsNull(quarantined.LeaseId);
            Assert.IsNull(quarantined.LeaseExpiresUtc);
            Assert.AreNotEqual(Convert.ToHexString(expired.RowVersion), Convert.ToHexString(quarantined.RowVersion));
            CollectionAssert.DoesNotContain(dispatcher!.EnqueuedIds, seeded.OutboxId);

            var beforeRetryCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, quarantined.BusinessKey!);
            Assert.AreEqual(1, beforeRetryCounts.OutboxRows);
            var operations = new EmailOperationsService(
                contextFactory,
                dispatcher,
                sender,
                factory.Services.GetRequiredService<RecipientDomainPolicy>(),
                timeProvider!,
                factory.Services.GetRequiredService<StaffEligibilityService>());
            var retry = await operations.RetryAsync(
                actor,
                seeded.OutboxId,
                StaffVersion.Encode(quarantined.RowVersion),
                CancellationToken.None);
            Assert.AreEqual("email_not_retryable", retry.Code);

            var afterRetry = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            AssertEmailOutcomeDispatchSnapshotEqual(quarantined, afterRetry);
            var afterRetryCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, quarantined.BusinessKey!);
            Assert.AreEqual(beforeRetryCounts.OutboxRows, afterRetryCounts.OutboxRows);
            Assert.AreEqual(beforeRetryCounts.DeliveryEvents, afterRetryCounts.DeliveryEvents);
            CollectionAssert.DoesNotContain(dispatcher.EnqueuedIds, seeded.OutboxId);

            await jobs.DeliverAsync(seeded.OutboxId, CancellationToken.None);
            Assert.AreEqual(1, Volatile.Read(ref postCount));
            var afterStaleDelivery = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            AssertEmailOutcomeDispatchSnapshotEqual(quarantined, afterStaleDelivery);
        }
        finally
        {
            try
            {
                await DeleteEmailOutcomeFixtureAsync(seeded);
            }
            finally
            {
                if (settings is not null)
                {
                    await RestoreEmailOutcomePostmarkAsync(contextFactory, settings);
                }
            }
        }
    }

    [TestMethod]
    [DataRow("provider_failed")]
    [DataRow("provider_timeout")]
    [DataRow("transport_failure")]
    [DataRow("ambiguous_expired_lease")]
    public async Task UncertifiedProviderFailureCannotBeManuallyRetried(string errorCode)
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        var seeded = await SeedSensitiveOutboxAsync($"retry-denied-{Guid.NewGuid():N}");
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var localDispatcher = new RecordingOutboxDispatcher();

        try
        {
            await using (var connection = new SqlConnection(databaseConnectionString))
            {
                await connection.OpenAsync();
                await using var command = new SqlCommand(
                    "UPDATE [asap].[EmailOutbox] SET [Status] = N'failed', [AttemptCount] = 1, " +
                    "[LastAttemptUtc] = DATEADD(minute, -1, SYSUTCDATETIME()), " +
                    "[SendingStartedUtc] = CASE WHEN @errorCode IN (N'provider_timeout', N'ambiguous_expired_lease') " +
                    "THEN DATEADD(minute, -1, SYSUTCDATETIME()) ELSE NULL END, " +
                    "[LeaseId] = NULL, [LeaseExpiresUtc] = NULL, [NextAttemptUtc] = NULL, " +
                    "[LastErrorCode] = @errorCode, " +
                    "[LastErrorDetail] = N'The provider outcome is not certified as no-send.' " +
                    "WHERE [Id] = @id AND [Status] = N'pending';",
                    connection);
                command.Parameters.Add("@errorCode", System.Data.SqlDbType.NVarChar, 100).Value = errorCode;
                command.Parameters.Add("@id", System.Data.SqlDbType.BigInt).Value = seeded.OutboxId;
                Assert.AreEqual(1, await command.ExecuteNonQueryAsync());
            }

            var before = await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId);
            Assert.AreEqual("failed", before.Status);
            Assert.AreEqual(errorCode, before.LastErrorCode);
            Assert.AreEqual(1, before.AttemptCount);
            Assert.IsNotNull(before.LastAttemptUtc);
            if (errorCode is "provider_timeout" or "ambiguous_expired_lease")
            {
                Assert.IsNotNull(before.SendingStartedUtc);
            }
            else
            {
                Assert.IsNull(before.SendingStartedUtc,
                    "An untrusted failed row may lack send-start evidence; refusal cannot depend on that marker.");
            }
            Assert.IsNull(before.LeaseId);
            Assert.IsNull(before.LeaseExpiresUtc);
            var beforeCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, before.BusinessKey!);

            var operations = new EmailOperationsService(
                contextFactory,
                localDispatcher,
                new RecordingEmailSender(),
                factory!.Services.GetRequiredService<RecipientDomainPolicy>(),
                timeProvider!,
                factory.Services.GetRequiredService<StaffEligibilityService>());
            var retry = await operations.RetryAsync(
                actor,
                seeded.OutboxId,
                StaffVersion.Encode(before.RowVersion),
                CancellationToken.None);
            Assert.AreEqual("email_not_retryable", retry.Code);

            AssertEmailOutcomeDispatchSnapshotEqual(
                before,
                await ReadEmailOutcomeDispatchSnapshotAsync(seeded.OutboxId));
            var afterCounts = await ReadEmailOutcomeRelatedCountsAsync(
                contextFactory, seeded.OutboxId, before.BusinessKey!);
            Assert.AreEqual(beforeCounts.OutboxRows, afterCounts.OutboxRows);
            Assert.AreEqual(beforeCounts.DeliveryEvents, afterCounts.DeliveryEvents);
            Assert.AreEqual(0, localDispatcher.EnqueuedIds.Count);
        }
        finally
        {
            await DeleteEmailOutcomeFixtureAsync(seeded);
        }
    }

    private static async Task<EmailOutcomeSystemSettingsSnapshot> ConfigureEmailOutcomePostmarkAsync(
        IDbContextFactory<AsapDbContext> contextFactory,
        IntegrationCredentialProtector credentialProtector)
    {
        await using var context = await contextFactory.CreateDbContextAsync();
        var system = await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1);
        var snapshot = new EmailOutcomeSystemSettingsSnapshot(system.ProtectedServerToken, system.FromAddress);
        system.ProtectedServerToken = credentialProtector.Protect($"email-outcome-{Guid.NewGuid():N}");
        system.FromAddress = "sender@example.org";
        await context.SaveChangesAsync();
        return snapshot;
    }

    private static async Task RestoreEmailOutcomePostmarkAsync(
        IDbContextFactory<AsapDbContext> contextFactory,
        EmailOutcomeSystemSettingsSnapshot snapshot)
    {
        await using var context = await contextFactory.CreateDbContextAsync();
        var system = await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1);
        system.ProtectedServerToken = snapshot.ProtectedServerToken;
        system.FromAddress = snapshot.FromAddress;
        await context.SaveChangesAsync();
    }

    private static async Task<EmailOutcomeOutboxSnapshot> ReadEmailOutcomeSnapshotAsync(long outboxId)
    {
        await using var connection = new SqlConnection(databaseConnectionString);
        await connection.OpenAsync();
        await using var command = new SqlCommand(
            "SELECT [Status], [LastErrorCode], [ProviderMessageId], [AttemptCount], [SendingStartedUtc], " +
            "[LeaseId], [LeaseExpiresUtc], [RowVersion] FROM [asap].[EmailOutbox] WHERE [Id] = @id;",
            connection);
        command.Parameters.Add("@id", System.Data.SqlDbType.BigInt).Value = outboxId;
        await using var reader = await command.ExecuteReaderAsync();
        Assert.IsTrue(await reader.ReadAsync());
        return new EmailOutcomeOutboxSnapshot(
            reader.GetString(0),
            reader.IsDBNull(1) ? null : reader.GetString(1),
            reader.IsDBNull(2) ? null : reader.GetString(2),
            reader.GetInt32(3),
            reader.IsDBNull(4) ? null : reader.GetDateTime(4),
            reader.IsDBNull(5) ? null : reader.GetGuid(5),
            reader.IsDBNull(6) ? null : reader.GetDateTime(6),
            (byte[])reader[7]);
    }

    private static async Task<EmailOutcomeDispatchSnapshot> ReadEmailOutcomeDispatchSnapshotAsync(long outboxId)
    {
        await using var connection = new SqlConnection(databaseConnectionString);
        await connection.OpenAsync();
        await using var command = new SqlCommand(
            "SELECT [Id], [BusinessKey], [Status], [LastErrorCode], [LastErrorDetail], [ProviderMessageId], " +
            "[AttemptCount], [NextAttemptUtc], [LastAttemptUtc], [SendingStartedUtc], [LeaseId], " +
            "[LeaseExpiresUtc], [RowVersion] FROM [asap].[EmailOutbox] WHERE [Id] = @id;",
            connection);
        command.Parameters.Add("@id", System.Data.SqlDbType.BigInt).Value = outboxId;
        await using var reader = await command.ExecuteReaderAsync();
        Assert.IsTrue(await reader.ReadAsync());
        return new EmailOutcomeDispatchSnapshot(
            reader.GetInt64(0),
            reader.IsDBNull(1) ? null : reader.GetString(1),
            reader.GetString(2),
            reader.IsDBNull(3) ? null : reader.GetString(3),
            reader.IsDBNull(4) ? null : reader.GetString(4),
            reader.IsDBNull(5) ? null : reader.GetString(5),
            reader.GetInt32(6),
            reader.IsDBNull(7) ? null : reader.GetDateTime(7),
            reader.IsDBNull(8) ? null : reader.GetDateTime(8),
            reader.IsDBNull(9) ? null : reader.GetDateTime(9),
            reader.IsDBNull(10) ? null : reader.GetGuid(10),
            reader.IsDBNull(11) ? null : reader.GetDateTime(11),
            (byte[])reader[12]);
    }

    private static async Task<(int OutboxRows, int DeliveryEvents)> ReadEmailOutcomeRelatedCountsAsync(
        IDbContextFactory<AsapDbContext> contextFactory,
        long outboxId,
        string businessKey)
    {
        await using var context = await contextFactory.CreateDbContextAsync();
        var outboxRows = await context.EmailOutbox.AsNoTracking()
            .CountAsync(item => item.BusinessKey == businessKey);
        var deliveryEvents = await context.EmailDeliveryEvents.AsNoTracking()
            .CountAsync(item => item.EmailOutboxId == outboxId);
        return (outboxRows, deliveryEvents);
    }

    private static void AssertEmailOutcomeDispatchSnapshotEqual(
        EmailOutcomeDispatchSnapshot expected,
        EmailOutcomeDispatchSnapshot actual)
    {
        Assert.AreEqual(expected.Id, actual.Id);
        Assert.AreEqual(expected.BusinessKey, actual.BusinessKey);
        Assert.AreEqual(expected.Status, actual.Status);
        Assert.AreEqual(expected.LastErrorCode, actual.LastErrorCode);
        Assert.AreEqual(expected.LastErrorDetail, actual.LastErrorDetail);
        Assert.AreEqual(expected.ProviderMessageId, actual.ProviderMessageId);
        Assert.AreEqual(expected.AttemptCount, actual.AttemptCount);
        Assert.AreEqual(expected.NextAttemptUtc, actual.NextAttemptUtc);
        Assert.AreEqual(expected.LastAttemptUtc, actual.LastAttemptUtc);
        Assert.AreEqual(expected.SendingStartedUtc, actual.SendingStartedUtc);
        Assert.AreEqual(expected.LeaseId, actual.LeaseId);
        Assert.AreEqual(expected.LeaseExpiresUtc, actual.LeaseExpiresUtc);
        CollectionAssert.AreEqual(expected.RowVersion, actual.RowVersion);
    }

    private static async Task DeleteEmailOutcomeFixtureAsync(SeededSensitiveOutbox seeded)
    {
        await using var connection = new SqlConnection(databaseConnectionString);
        await connection.OpenAsync();
        await using (var deleteOutbox = new SqlCommand(
            "DELETE FROM [asap].[EmailOutbox] WHERE [Id] = @id;", connection))
        {
            deleteOutbox.Parameters.Add("@id", System.Data.SqlDbType.BigInt).Value = seeded.OutboxId;
            await deleteOutbox.ExecuteNonQueryAsync();
        }

        await using (var deleteStaff = new SqlCommand(
            "DELETE FROM [asap].[StaffUser] WHERE [Id] = @id;", connection))
        {
            deleteStaff.Parameters.Add("@id", System.Data.SqlDbType.BigInt).Value = seeded.StaffUserId;
            await deleteStaff.ExecuteNonQueryAsync();
        }
    }

    private sealed record EmailOutcomeSystemSettingsSnapshot(string? ProtectedServerToken, string? FromAddress);

    private sealed record EmailOutcomeOutboxSnapshot(
        string Status,
        string? LastErrorCode,
        string? ProviderMessageId,
        int AttemptCount,
        DateTime? SendingStartedUtc,
        Guid? LeaseId,
        DateTime? LeaseExpiresUtc,
        byte[] RowVersion);

    private sealed record EmailOutcomeDispatchSnapshot(
        long Id,
        string? BusinessKey,
        string Status,
        string? LastErrorCode,
        string? LastErrorDetail,
        string? ProviderMessageId,
        int AttemptCount,
        DateTime? NextAttemptUtc,
        DateTime? LastAttemptUtc,
        DateTime? SendingStartedUtc,
        Guid? LeaseId,
        DateTime? LeaseExpiresUtc,
        byte[] RowVersion);

    private sealed class PostmarkCleanupResponseFixture
    {
        private readonly PostmarkCleanupFaultContent? responseContent;
        private readonly PostmarkCleanupFaultStream? responseStream;

        public PostmarkCleanupResponseFixture(
            string cleanupMode,
            string responseBody,
            CancellationTokenSource? cancellation)
        {
            if (cleanupMode == "response_content")
            {
                responseContent = new PostmarkCleanupFaultContent(responseBody, cancellation);
                Content = responseContent;
            }
            else if (cleanupMode == "response_stream")
            {
                responseStream = new PostmarkCleanupFaultStream(responseBody, cancellation);
                Content = new StreamContent(responseStream);
            }
            else
            {
                throw new AssertFailedException($"Unknown Postmark cleanup mode: {cleanupMode}.");
            }
        }

        public HttpContent Content { get; }

        public int CleanupCount => responseContent?.DisposeCount ?? responseStream?.DisposeAsyncCount ?? 0;

        public bool CleanupFaultObserved => responseContent?.FaultObserved ?? responseStream?.FaultObserved ?? false;
    }

    private sealed class PostmarkCleanupFaultContent(
        string responseBody,
        CancellationTokenSource? cancellation)
        : StringContent(responseBody, Encoding.UTF8, "application/json")
    {
        private int disposeCount;
        private int faultObserved;

        public int DisposeCount => Volatile.Read(ref disposeCount);

        public bool FaultObserved => Volatile.Read(ref faultObserved) != 0;

        protected override void Dispose(bool disposing)
        {
            if (!disposing)
            {
                base.Dispose(false);
                return;
            }

            Interlocked.Increment(ref disposeCount);
            base.Dispose(true);
            cancellation?.Cancel();
            Volatile.Write(ref faultObserved, 1);
            throw new InvalidOperationException("Test-only Postmark response content cleanup fault.");
        }
    }

    private sealed class PostmarkCleanupFaultStream(
        string responseBody,
        CancellationTokenSource? cancellation)
        : MemoryStream(Encoding.UTF8.GetBytes(responseBody), writable: false)
    {
        private int disposeAsyncCount;
        private int faultObserved;

        public int DisposeAsyncCount => Volatile.Read(ref disposeAsyncCount);

        public bool FaultObserved => Volatile.Read(ref faultObserved) != 0;

        public override ValueTask DisposeAsync()
        {
            Interlocked.Increment(ref disposeAsyncCount);
            base.Dispose(true);
            cancellation?.Cancel();
            Volatile.Write(ref faultObserved, 1);
            return ValueTask.FromException(
                new InvalidOperationException("Test-only Postmark parsed response stream cleanup fault."));
        }
    }

    private sealed class EmailOutcomePostmarkHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken) => respond(request, cancellationToken);
    }

    private sealed class EmailOutcomeHttpClientFactory(HttpClient client) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => client;
    }

    private sealed class EmailOutcomeCancelAfterAcceptedSender(
        IEmailSender inner,
        CancellationTokenSource cancellation) : IEmailSender
    {
        public Task<EmailTransportReadiness> CheckReadinessAsync(
            int organizationId,
            CancellationToken cancellationToken) =>
            inner.CheckReadinessAsync(organizationId, cancellationToken);

        public async Task<EmailSendResult> SendAsync(EmailEnvelope envelope, CancellationToken cancellationToken)
        {
            var result = await inner.SendAsync(envelope, cancellationToken);
            if (result.Outcome == EmailSendOutcome.Sent && !string.IsNullOrWhiteSpace(result.ProviderMessageId))
            {
                cancellation.Cancel();
            }

            return result;
        }
    }
}
