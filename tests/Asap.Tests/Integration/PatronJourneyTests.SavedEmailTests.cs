using System.Data.Common;
using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Asap.Web.Features.Email;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Security;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging.Abstractions;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    public async Task SavedEmailTestHttpRequiresContextAndDeduplicatesConcurrentClicksBeforeCooldown()
    {
        const int scope = 382930;
        const string libraryName = "Saved Email\r\nTest Library";
        var staff = await CreateSavedEmailActorAsync();
        var actor = await ReadCorrectiveStaffAsync(staff);
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, actor);
        await SeedSavedEmailScopeAsync(scope, libraryName);
        try
        {
            var saved = await ReadSavedEmailContextAsync(client, scope);
            Assert.AreEqual("primary-test@example.org", saved.GetProperty("recipient").GetString());
            Assert.AreEqual("Saved library sender", saved.GetProperty("fromName").GetString());
            Assert.AreEqual("asap@example.org", saved.GetProperty("fromAddress").GetString(), "Sender fields inherit independently.");
            using var idless = await client.PostAsJsonAsync($"/api/asap/staff/email-operations/test?organizationId={scope}", SavedEmailInput(saved));
            Assert.AreEqual(HttpStatusCode.BadRequest, idless.StatusCode);
            using var contextless = await client.PostAsync($"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={Guid.NewGuid():D}", null);
            Assert.AreEqual(HttpStatusCode.BadRequest, contextless.StatusCode);
            Assert.AreEqual(0, await CountSavedEmailRowsAsync(scope));

            var operationId = Guid.NewGuid();
            var url = $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={operationId:D}";
            var requests = await Task.WhenAll(client.PostAsJsonAsync(url, SavedEmailInput(saved)), client.PostAsJsonAsync(url, SavedEmailInput(saved)));
            try
            {
                Assert.IsTrue(requests.All(item => item.StatusCode == HttpStatusCode.Accepted));
                using var first = JsonDocument.Parse(await requests[0].Content.ReadAsStringAsync());
                using var replay = JsonDocument.Parse(await requests[1].Content.ReadAsStringAsync());
                var id = first.RootElement.GetProperty("data").GetProperty("id").GetString()!;
                Assert.AreEqual(id, replay.RootElement.GetProperty("data").GetProperty("id").GetString());
                Assert.AreEqual(operationId, first.RootElement.GetProperty("data").GetProperty("operationId").GetGuid());
                Assert.AreEqual(operationId, replay.RootElement.GetProperty("data").GetProperty("operationId").GetGuid());
                Assert.AreEqual(1, await CountSavedEmailRowsAsync(scope));
                Assert.HasCount(1, dispatcher!.EnqueuedIds);

                using var cooldown = await client.PostAsJsonAsync(
                    $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={Guid.NewGuid():D}", SavedEmailInput(saved));
                Assert.AreEqual(HttpStatusCode.TooManyRequests, cooldown.StatusCode, await cooldown.Content.ReadAsStringAsync());
                using var cooldownJson = JsonDocument.Parse(await cooldown.Content.ReadAsStringAsync());
                Assert.IsTrue(cooldownJson.RootElement.GetProperty("data").GetProperty("retryAfterSeconds").GetInt32() > 0);
                Assert.AreEqual(1, await CountSavedEmailRowsAsync(scope));

                var contexts = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
                await using (var context = await contexts.CreateDbContextAsync())
                {
                    var row = await context.EmailOutbox.AsNoTracking().SingleAsync(item => item.OrganizationId == scope);
                    Assert.AreEqual(staff.Id, row.TestRequestedByStaffUserId);
                    Assert.AreEqual("postmark", row.IntendedDeliveryMode);
                    Assert.AreEqual(64, row.TestConfigurationVersion!.Length);
                    Assert.IsNull(row.AttemptDeliveryMode);
                    Assert.AreEqual("ASAP test email - Saved Email Test Library", row.Subject);
                    StringAssert.Contains(row.BodyText!, operationId.ToString("N"));
                    StringAssert.Contains(row.BodyText!, $"Scope: {libraryName} ({scope}).");
                    StringAssert.Contains(row.BodyText!, "UTC");
                    Assert.AreEqual("primary-test@example.org", row.ToAddress);
                }
                var jobs = factory.Services.GetRequiredService<EmailOutboxJobs>();
                await jobs.DeliverAsync(long.Parse(id, CultureInfo.InvariantCulture), CancellationToken.None);
                await jobs.DeliverAsync(long.Parse(id, CultureInfo.InvariantCulture), CancellationToken.None);
                var sender = (RecordingEmailSender)factory.Services.GetRequiredService<IEmailSender>();
                Assert.HasCount(1, sender.Envelopes, "Worker retries of a recorded result never send twice.");
                using var byId = await client.GetAsync($"/api/asap/staff/email-operations/{id}?organizationId={scope}&operationId={operationId:D}");
                Assert.AreEqual(HttpStatusCode.OK, byId.StatusCode);
                using var status = JsonDocument.Parse(await byId.Content.ReadAsStringAsync());
                Assert.AreEqual("sent", status.RootElement.GetProperty("data").GetProperty("status").GetString());
                Assert.AreEqual(operationId, status.RootElement.GetProperty("data").GetProperty("operationId").GetGuid());
                Assert.AreEqual("postmark", status.RootElement.GetProperty("data").GetProperty("deliveryMode").GetString());
                Assert.IsFalse(status.RootElement.GetProperty("data").TryGetProperty("toAddress", out _));
                Assert.IsFalse(status.RootElement.GetProperty("data").TryGetProperty("bodyText", out _));
                using var byClick = await client.GetAsync($"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={operationId:D}");
                using var byClickJson = JsonDocument.Parse(await byClick.Content.ReadAsStringAsync());
                Assert.AreEqual(id, byClickJson.RootElement.GetProperty("data").GetProperty("id").GetString());
                using var wrongIntent = await client.GetAsync($"/api/asap/staff/email-operations/{id}?organizationId={scope}&operationId={Guid.NewGuid():D}");
                Assert.AreEqual(HttpStatusCode.NotFound, wrongIntent.StatusCode);
                using var wrongScope = await client.GetAsync($"/api/asap/staff/email-operations/{id}?organizationId=2");
                Assert.AreEqual(HttpStatusCode.NotFound, wrongScope.StatusCode);
                var admin = await CreateCorrectiveStaffAsync(await ReadConfiguredSuperAdminAsync(), "admin", 2);
                try
                {
                    using var otherClient = await CreateAuthenticatedStaffClientAsync(factory, await ReadCorrectiveStaffAsync(admin));
                    using var forbidden = await otherClient.GetAsync($"/api/asap/staff/email-operations/{id}?organizationId={scope}");
                    Assert.AreEqual(HttpStatusCode.Forbidden, forbidden.StatusCode);
                }
                finally
                {
                    await DeactivateCorrectiveStaffAsync(admin.Id);
                }
            }
            finally
            {
                foreach (var response in requests)
                {
                    response.Dispose();
                }
            }
        }
        finally
        {
            await CleanupSavedEmailScopeAsync(scope);
            await DeactivateCorrectiveStaffAsync(staff.Id);
        }
    }

    [TestMethod]
    public async Task SavedEmailTestLogUsesRecordedDeliveryModeWithoutInferringHistoricalAcceptance()
    {
        const int scope = 382936;
        var staff = await CreateSavedEmailActorAsync();
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, await ReadCorrectiveStaffAsync(staff));
        await SeedSavedEmailScopeAsync(scope);
        try
        {
            var contexts = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
            await using (var context = await contexts.CreateDbContextAsync())
            {
                foreach (var (mode, provider) in new (string?, string?)[]
                {
                    ("postmark", "recorded-provider-id"), ("file", "file:recorded-capture"),
                    (null, "file:historical-capture"), (null, "historical-provider-id")
                })
                {
                    context.EmailOutbox.Add(new EmailOutbox
                    {
                        OrganizationId = scope, DeliveryClass = "operational_test", Status = "sent",
                        AttemptDeliveryMode = mode, ProviderMessageId = provider,
                        ToAddress = "primary-test@example.org", FromAddress = "asap@example.org",
                        Subject = "Recorded test", BodyText = "Safe fixture body",
                        CreatedUtc = timeProvider!.GetUtcNow().UtcDateTime,
                        SentUtc = timeProvider.GetUtcNow().UtcDateTime
                    });
                }
                await context.SaveChangesAsync();
            }
            using var response = await client.GetAsync($"/api/asap/staff/email-operations?organizationId={scope}");
            Assert.AreEqual(HttpStatusCode.OK, response.StatusCode);
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            var rows = json.RootElement.GetProperty("items").EnumerateArray().ToArray();
            Assert.HasCount(4, rows);
            CollectionAssert.AreEquivalent(new[] { "postmark", "file", "file", "unknown" },
                rows.Select(row => row.GetProperty("deliveryMode").GetString()!).ToArray());
            foreach (var row in rows)
            {
                Assert.IsFalse(row.TryGetProperty("providerMessageId", out _));
                Assert.IsFalse(row.TryGetProperty("toAddress", out _));
                using var exact = await client.GetAsync($"/api/asap/staff/email-operations/{row.GetProperty("id").GetString()}?organizationId={scope}");
                using var exactJson = JsonDocument.Parse(await exact.Content.ReadAsStringAsync());
                Assert.AreEqual(row.GetProperty("deliveryMode").GetString(),
                    exactJson.RootElement.GetProperty("data").GetProperty("deliveryMode").GetString());
                Assert.AreEqual(row.GetProperty("version").GetString(),
                    exactJson.RootElement.GetProperty("data").GetProperty("version").GetString());
            }
        }
        finally
        {
            await CleanupSavedEmailScopeAsync(scope);
            await DeactivateCorrectiveStaffAsync(staff.Id);
        }
    }

    [TestMethod]
    [DataRow("pending")]
    [DataRow("sent")]
    [DataRow("suppressed")]
    public async Task SavedEmailTestCurrentReferenceRemainsReadableOutsideFilteredHistoryPage(string status)
    {
        const int scope = 382939;
        var staff = await CreateSavedEmailActorAsync();
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, await ReadCorrectiveStaffAsync(staff));
        await SeedSavedEmailScopeAsync(scope);
        try
        {
            var contexts = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
            await using (var context = await contexts.CreateDbContextAsync())
            {
                context.EmailOutbox.AddRange(Enumerable.Range(0, 501).Select(index => new EmailOutbox
                {
                    OrganizationId = scope, Status = "failed", DeliveryClass = "operational_test",
                    LastErrorCode = "retained_failure", ToAddress = "primary-test@example.org",
                    FromAddress = "asap@example.org", Subject = "Retained failure", BodyText = "Safe fixture body",
                    CreatedUtc = timeProvider!.GetUtcNow().UtcDateTime.AddDays(-1).AddSeconds(index)
                }));
                await context.SaveChangesAsync();
            }
            var saved = await ReadSavedEmailContextAsync(client, scope);
            var operationId = Guid.NewGuid();
            using var submission = await client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={operationId:D}", SavedEmailInput(saved));
            Assert.AreEqual(HttpStatusCode.Accepted, submission.StatusCode);
            using var acknowledgement = JsonDocument.Parse(await submission.Content.ReadAsStringAsync());
            var id = acknowledgement.RootElement.GetProperty("data").GetProperty("id").GetString()!;
            await using (var context = await contexts.CreateDbContextAsync())
            {
                var row = await context.EmailOutbox.SingleAsync(item => item.Id == long.Parse(id, CultureInfo.InvariantCulture));
                row.Status = status;
                if (status == "sent")
                {
                    row.SentUtc = timeProvider!.GetUtcNow().UtcDateTime;
                    row.AttemptDeliveryMode = "postmark";
                    row.ProviderMessageId = "recorded-current-test";
                }
                if (status == "suppressed")
                {
                    row.SuppressedUtc = timeProvider!.GetUtcNow().UtcDateTime;
                    row.SuppressionReason = "test_configuration_changed";
                }
                await context.SaveChangesAsync();
            }
            using var list = await client.GetAsync($"/api/asap/staff/email-operations?organizationId={scope}&status=failed&page=2");
            using var listed = JsonDocument.Parse(await list.Content.ReadAsStringAsync());
            var rows = listed.RootElement.GetProperty("items").EnumerateArray().ToArray();
            Assert.HasCount(25, rows, "History pages remain bounded while exact recovery ignores the selected page and filters.");
            Assert.AreEqual(501L, listed.RootElement.GetProperty("count").GetInt64());
            Assert.AreEqual(2, listed.RootElement.GetProperty("page").GetInt32());
            Assert.IsTrue(rows.All(row => row.GetProperty("status").GetString() == "failed"));
            Assert.IsFalse(rows.Any(row => row.GetProperty("id").GetString() == id));
            foreach (var path in new[]
            {
                $"/api/asap/staff/email-operations/{id}?organizationId={scope}",
                $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={operationId:D}"
            })
            {
                using var lookup = await client.GetAsync(path);
                Assert.AreEqual(HttpStatusCode.OK, lookup.StatusCode);
                using var exact = JsonDocument.Parse(await lookup.Content.ReadAsStringAsync());
                var row = exact.RootElement.GetProperty("data");
                Assert.AreEqual(id, row.GetProperty("id").GetString());
                Assert.AreEqual(scope, row.GetProperty("organizationId").GetInt32());
                Assert.AreEqual(status, row.GetProperty("status").GetString());
                Assert.AreEqual("operational_test", row.GetProperty("deliveryClass").GetString());
                Assert.IsTrue(row.GetProperty("createdUtc").GetString()!.EndsWith('Z'));
                Assert.AreEqual(status == "sent" ? "postmark" : "unknown", row.GetProperty("deliveryMode").GetString());
                Assert.IsFalse(row.TryGetProperty("canRetry", out _), "Exact reads do not provide list retry authority.");
                Assert.AreEqual(8, Convert.FromBase64String(row.GetProperty("version").GetString()!).Length);
            }
            Assert.AreEqual(502, await CountSavedEmailRowsAsync(scope), "Read-only projection lookup creates no extra test.");
        }
        finally
        {
            await CleanupSavedEmailScopeAsync(scope);
            await DeactivateCorrectiveStaffAsync(staff.Id);
        }
    }

    [TestMethod]
    public async Task SavedEmailTestSnapshotsExposeMatchingIncreasingVersionsWithoutRetryAuthority()
    {
        const int scope = 382940;
        var staff = await CreateSavedEmailActorAsync();
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, await ReadCorrectiveStaffAsync(staff));
        await SeedSavedEmailScopeAsync(scope);
        try
        {
            var saved = await ReadSavedEmailContextAsync(client, scope);
            using var submission = await client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={Guid.NewGuid():D}", SavedEmailInput(saved));
            Assert.AreEqual(HttpStatusCode.Accepted, submission.StatusCode);
            using var acknowledgement = JsonDocument.Parse(await submission.Content.ReadAsStringAsync());
            var id = acknowledgement.RootElement.GetProperty("data").GetProperty("id").GetString()!;
            async Task<(JsonElement Listed, JsonElement Exact)> ReadSnapshotsAsync()
            {
                using var list = await client.GetAsync($"/api/asap/staff/email-operations?organizationId={scope}");
                using var listed = JsonDocument.Parse(await list.Content.ReadAsStringAsync());
                using var lookup = await client.GetAsync($"/api/asap/staff/email-operations/{id}?organizationId={scope}");
                using var exact = JsonDocument.Parse(await lookup.Content.ReadAsStringAsync());
                var listedRow = listed.RootElement.GetProperty("items").EnumerateArray().Single(row => row.GetProperty("id").GetString() == id).Clone();
                var exactRow = exact.RootElement.GetProperty("data").Clone();
                Assert.AreEqual(listedRow.GetProperty("version").GetString(), exactRow.GetProperty("version").GetString());
                Assert.AreEqual(8, Convert.FromBase64String(exactRow.GetProperty("version").GetString()!).Length);
                Assert.IsFalse(exactRow.TryGetProperty("canRetry", out _));
                return (listedRow, exactRow);
            }
            var queued = await ReadSnapshotsAsync();
            var contexts = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
            await using (var context = await contexts.CreateDbContextAsync())
            {
                var row = await context.EmailOutbox.SingleAsync(item => item.Id == long.Parse(id, CultureInfo.InvariantCulture));
                row.Status = "failed";
                row.LastErrorCode = "mail_not_configured";
                row.NextAttemptUtc = null;
                await context.SaveChangesAsync();
            }
            var failed = await ReadSnapshotsAsync();
            Assert.IsTrue(failed.Listed.GetProperty("canRetry").GetBoolean());
            Assert.IsTrue(Convert.FromBase64String(failed.Exact.GetProperty("version").GetString()!).AsSpan()
                .SequenceCompareTo(Convert.FromBase64String(queued.Exact.GetProperty("version").GetString()!)) > 0);
            await using (var context = await contexts.CreateDbContextAsync())
            {
                var row = await context.EmailOutbox.SingleAsync(item => item.Id == long.Parse(id, CultureInfo.InvariantCulture));
                row.Status = "sent";
                row.LastErrorCode = null;
                row.SentUtc = timeProvider!.GetUtcNow().UtcDateTime;
                row.AttemptDeliveryMode = "postmark";
                row.ProviderMessageId = "recorded-version-test";
                await context.SaveChangesAsync();
            }
            var accepted = await ReadSnapshotsAsync();
            Assert.IsFalse(accepted.Listed.GetProperty("canRetry").GetBoolean());
            Assert.IsTrue(Convert.FromBase64String(accepted.Exact.GetProperty("version").GetString()!).AsSpan()
                .SequenceCompareTo(Convert.FromBase64String(failed.Exact.GetProperty("version").GetString()!)) > 0);
            using var staleRetry = await client.PostAsJsonAsync($"/api/asap/staff/email-operations/{id}/retry",
                new { version = failed.Listed.GetProperty("version").GetString() });
            Assert.AreEqual(HttpStatusCode.Conflict, staleRetry.StatusCode, "The older certified retry snapshot cannot authorize a later state.");
            Assert.AreEqual(1, await CountSavedEmailRowsAsync(scope));
        }
        finally
        {
            await CleanupSavedEmailScopeAsync(scope);
            await DeactivateCorrectiveStaffAsync(staff.Id);
        }
    }

    [TestMethod]
    public async Task SavedEmailTestCooldownSerializesActorAcrossScopesAndFiveClicksPerScope()
    {
        const int scope = 382937, otherScope = 382938;
        var actors = new List<(StaffUser Staff, HttpClient Client)>();
        await SeedSavedEmailScopeAsync(scope);
        await SeedSavedEmailScopeAsync(otherScope);
        try
        {
            for (var index = 0; index < 6; index++)
            {
                var staff = await CreateSavedEmailActorAsync();
                var client = await CreateAuthenticatedStaffClientAsync(factory!, await ReadCorrectiveStaffAsync(staff));
                actors.Add((staff, client));
            }
            var saved = await Task.WhenAll(actors.Select(item => ReadSavedEmailContextAsync(item.Client, scope)));
            var firstId = Guid.NewGuid();
            var firstUrl = $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={firstId:D}";
            using var first = await actors[0].Client.PostAsJsonAsync(firstUrl, SavedEmailInput(saved[0]));
            Assert.AreEqual(HttpStatusCode.Accepted, first.StatusCode, await first.Content.ReadAsStringAsync());
            var otherSaved = await ReadSavedEmailContextAsync(actors[0].Client, otherScope);
            using var actorCooldown = await actors[0].Client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/test?organizationId={otherScope}&operationId={Guid.NewGuid():D}", SavedEmailInput(otherSaved));
            Assert.AreEqual(HttpStatusCode.TooManyRequests, actorCooldown.StatusCode,
                "Switching between Settings/Operations scopes cannot bypass the actor cooldown.");
            Assert.AreEqual(0, await CountSavedEmailRowsAsync(otherScope));
            var concurrent = await Task.WhenAll(actors.Skip(1).Select((item, index) => item.Client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={Guid.NewGuid():D}", SavedEmailInput(saved[index + 1]))));
            try
            {
                Assert.AreEqual(4, concurrent.Count(item => item.StatusCode == HttpStatusCode.Accepted));
                Assert.AreEqual(1, concurrent.Count(item => item.StatusCode == HttpStatusCode.TooManyRequests));
                Assert.AreEqual(5, await CountSavedEmailRowsAsync(scope));
                Assert.HasCount(5, dispatcher!.EnqueuedIds);
                using var replay = await actors[0].Client.PostAsJsonAsync(firstUrl, SavedEmailInput(saved[0]));
                Assert.AreEqual(HttpStatusCode.Accepted, replay.StatusCode,
                    "The original click resolves before a full scope allowance is charged.");
                Assert.HasCount(5, dispatcher.EnqueuedIds);
            }
            finally
            {
                foreach (var response in concurrent)
                {
                    response.Dispose();
                }
            }
        }
        finally
        {
            await CleanupSavedEmailScopeAsync(scope);
            await CleanupSavedEmailScopeAsync(otherScope);
            foreach (var (staff, client) in actors)
            {
                client.Dispose();
                await DeactivateCorrectiveStaffAsync(staff.Id);
            }
        }
    }

    [TestMethod]
    [DataRow("sender")]
    [DataRow("credential")]
    [DataRow("recipient")]
    [DataRow("mode")]
    public async Task SavedEmailTestRejectsChangedDisplayedContextWithoutDurableIntent(string change)
    {
        const int scope = 382931;
        var staff = await CreateSavedEmailActorAsync();
        var actor = await ReadCorrectiveStaffAsync(staff);
        var sender = new SavedEmailRecordingSender();
        await using var application = factory!.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IEmailSender>(); services.AddSingleton<IEmailSender>(sender);
        }));
        using var client = await CreateAuthenticatedStaffClientAsync(application, actor);
        await SeedSavedEmailScopeAsync(scope);
        try
        {
            var saved = await ReadSavedEmailContextAsync(client, scope);
            await ChangeSavedEmailFixtureAsync(scope, staff.Id, change, sender);
            using var response = await client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={Guid.NewGuid():D}", SavedEmailInput(saved));
            Assert.AreEqual(HttpStatusCode.Conflict, response.StatusCode, await response.Content.ReadAsStringAsync());
            using var rejected = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            Assert.AreEqual("email_test_configuration_changed", rejected.RootElement.GetProperty("code").GetString());
            Assert.AreEqual(0, await CountSavedEmailRowsAsync(scope));
            Assert.HasCount(0, sender.Envelopes);
            Assert.HasCount(0, dispatcher!.EnqueuedIds);
        }
        finally
        {
            await CleanupSavedEmailScopeAsync(scope);
            await DeactivateCorrectiveStaffAsync(staff.Id);
        }
    }

    [TestMethod]
    [DataRow("sender")]
    [DataRow("credential")]
    [DataRow("mode")]
    public async Task SavedEmailTestWorkerFencesQueuedConfigurationAndModeChanges(string change)
    {
        const int scope = 382932;
        var staff = await CreateSavedEmailActorAsync();
        var actor = await ReadCorrectiveStaffAsync(staff);
        var sender = new SavedEmailRecordingSender();
        await using var application = factory!.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IEmailSender>(); services.AddSingleton<IEmailSender>(sender);
        }));
        using var client = await CreateAuthenticatedStaffClientAsync(application, actor);
        await SeedSavedEmailScopeAsync(scope);
        try
        {
            var saved = await ReadSavedEmailContextAsync(client, scope);
            using var queued = await client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={Guid.NewGuid():D}", SavedEmailInput(saved));
            Assert.AreEqual(HttpStatusCode.Accepted, queued.StatusCode, await queued.Content.ReadAsStringAsync());
            using var queuedBody = JsonDocument.Parse(await queued.Content.ReadAsStringAsync());
            var id = long.Parse(queuedBody.RootElement.GetProperty("data").GetProperty("id").GetString()!, CultureInfo.InvariantCulture);
            await ChangeSavedEmailFixtureAsync(scope, staff.Id, change, sender);
            var jobs = application.Services.GetRequiredService<EmailOutboxJobs>();
            await jobs.DeliverAsync(id, CancellationToken.None);
            await jobs.DeliverAsync(id, CancellationToken.None);
            Assert.HasCount(0, sender.Envelopes);
            await using var context = await application.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync();
            var row = await context.EmailOutbox.AsNoTracking().SingleAsync(item => item.Id == id);
            Assert.AreEqual("suppressed", row.Status);
            Assert.AreEqual(change == "mode" ? "test_delivery_mode_changed" : "test_configuration_changed", row.SuppressionReason);
            Assert.IsNull(row.ProviderMessageId);
            Assert.IsNull(row.SentUtc);
            Assert.IsNull(row.LeaseId);
            Assert.AreEqual(1, row.AttemptCount);
        }
        finally
        {
            await CleanupSavedEmailScopeAsync(scope);
            await DeactivateCorrectiveStaffAsync(staff.Id);
        }
    }

    [TestMethod]
    [DataRow("recipient")]
    [DataRow("sender")]
    [DataRow("mode")]
    public async Task SavedEmailTestContextReportsSafeBlockingReasonsWithoutSending(string reason)
    {
        const int scope = 382936;
        var staff = await CreateSavedEmailActorAsync();
        var actor = await ReadCorrectiveStaffAsync(staff);
        var sender = new SavedEmailRecordingSender();
        await using var application = factory!.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IEmailSender>(); services.AddSingleton<IEmailSender>(sender);
        }));
        using var client = await CreateAuthenticatedStaffClientAsync(application, actor);
        await SeedSavedEmailScopeAsync(scope);
        var contexts = application.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        string? oldSender;
        await using (var context = await contexts.CreateDbContextAsync())
        {
            var system = await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1);
            oldSender = system.FromAddress;
            if (reason == "sender")
            {
                system.FromAddress = null;
            }
            if (reason == "recipient")
            {
                (await context.StaffUsers.SingleAsync(item => item.Id == staff.Id)).NotificationEmail = null;
            }
            if (reason == "mode")
            {
                sender.Readiness = EmailTransportReadiness.LocalCapture;
            }
            await context.SaveChangesAsync();
        }
        try
        {
            var saved = await ReadSavedEmailContextAsync(client, scope);
            Assert.AreEqual("blocked", saved.GetProperty("state").GetString());
            var expected = reason == "recipient" ? "recipient_missing_or_invalid" : reason == "sender" ? "sender_missing" : "live_delivery_disabled";
            Assert.AreEqual(expected, saved.GetProperty("blockingReason").GetString());
            Assert.AreEqual(0, await CountSavedEmailRowsAsync(scope), "Read-only context checks create no intent.");
            using var submitted = await client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={Guid.NewGuid():D}", SavedEmailInput(saved));
            if (reason == "mode")
            {
                Assert.AreEqual(HttpStatusCode.Conflict, submitted.StatusCode);
                Assert.AreEqual(0, await CountSavedEmailRowsAsync(scope));
            }
            else
            {
                Assert.AreEqual(HttpStatusCode.OK, submitted.StatusCode);
                await using var verify = await contexts.CreateDbContextAsync();
                var row = await verify.EmailOutbox.AsNoTracking().SingleAsync(item => item.OrganizationId == scope);
                Assert.AreEqual("suppressed", row.Status);
                Assert.AreEqual(expected, row.SuppressionReason);
            }
            Assert.HasCount(0, sender.Envelopes);
            Assert.HasCount(0, dispatcher!.EnqueuedIds);
        }
        finally
        {
            await CleanupSavedEmailScopeAsync(scope);
            await using var context = await contexts.CreateDbContextAsync();
            (await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1)).FromAddress = oldSender;
            await context.SaveChangesAsync();
            await DeactivateCorrectiveStaffAsync(staff.Id);
        }
    }

    [TestMethod]
    [DataRow("live")]
    [DataRow("sandbox_at_dispatch")]
    [DataRow("configuration_at_dispatch")]
    [DataRow("token_at_dispatch")]
    [DataRow("cancel_at_dispatch")]
    [DataRow("deadline_at_dispatch")]
    [DataRow("system_before_enqueue")]
    [DataRow("system_during_final_readiness")]
    [DataRow("final_http_failure")]
    [DataRow("final_malformed")]
    [DataRow("final_timeout")]
    [DataRow("final_settings_read_failure")]
    [DataRow("preparation_settings_read_failure")]
    [DataRow("context_settings_read_failure")]
    public async Task SavedEmailTestUsesRecordingProductionPostmarkAndFinalDispatchEvidence(string outcome)
    {
        const int scope = 382933;
        var staff = await CreateSavedEmailActorAsync();
        var actor = await ReadCorrectiveStaffAsync(staff);
        var contexts = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        string? originalToken;
        await using (var context = await contexts.CreateDbContextAsync())
        {
            var system = await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1);
            originalToken = system.ProtectedServerToken;
            system.ProtectedServerToken = factory.Services.GetRequiredService<IntegrationCredentialProtector>().Protect("system-controlled-test-token");
            await context.SaveChangesAsync();
        }
        var rotatedDuringReadiness = false;
        Func<Task>? finalReadinessMutation = outcome == "system_during_final_readiness" ? async () =>
        {
            await using var changed = await contexts.CreateDbContextAsync();
            (await changed.EmailSettings.SingleAsync(item => item.OrganizationId == 1)).ProtectedServerToken =
                factory.Services.GetRequiredService<IntegrationCredentialProtector>().Protect("rotated-during-final-readiness");
            await changed.SaveChangesAsync();
            rotatedDuringReadiness = true;
        } : null;
        var handler = new SavedEmailPostmarkHandler(outcome, finalReadinessMutation);
        using var caller = new CancellationTokenSource();
        var clock = timeProvider!.GetUtcNow();
        var dispatchObserved = false;
        var settingsFault = new SavedEmailSettingsReadFault();
        await using var application = factory.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IEmailSender>();
            services.AddSingleton<IEmailSender>(provider =>
            {
                var senderContexts = outcome is "final_settings_read_failure" or "preparation_settings_read_failure" or "context_settings_read_failure"
                    ? new EmailHistoryContextFactory(databaseConnectionString, settingsFault)
                    : provider.GetRequiredService<IDbContextFactory<AsapDbContext>>();
                IEmailSender actual = new PostmarkEmailSender(senderContexts,
                    provider.GetRequiredService<IntegrationCredentialProtector>(), new SingleClientFactory(new HttpClient(handler)),
                    NullLogger<PostmarkEmailSender>.Instance);
                if (outcome is not ("configuration_at_dispatch" or "token_at_dispatch" or "cancel_at_dispatch" or "deadline_at_dispatch" or "final_settings_read_failure"))
                {
                    return actual;
                }
                return new SavedEmailDispatchChangeSender(actual, async () =>
                {
                    await using var changed = await contexts.CreateDbContextAsync();
                    var row = await changed.EmailOutbox.AsNoTracking().SingleAsync(item => item.OrganizationId == scope);
                    Assert.AreEqual("sending", row.Status);
                    Assert.IsNull(row.LastErrorCode);
                    Assert.AreEqual("postmark", row.AttemptDeliveryMode);
                    if (outcome == "final_settings_read_failure")
                    {
                        settingsFault.FailNextRead = !dispatchObserved;
                        dispatchObserved = true;
                        return;
                    }
                    dispatchObserved = true;
                    if (outcome == "cancel_at_dispatch")
                    {
                        caller.Cancel();
                        return;
                    }
                    if (outcome == "deadline_at_dispatch")
                    {
                        timeProvider.SetUtcNow(clock.Add(EmailOutboxRuntimeOptions.Default.ProviderStartDeadline).AddMinutes(1));
                        return;
                    }
                    if (outcome == "token_at_dispatch")
                    {
                        (await changed.EmailSettings.SingleAsync(item => item.OrganizationId == 1)).ProtectedServerToken =
                            provider.GetRequiredService<IntegrationCredentialProtector>().Protect("rotated-at-dispatch");
                    }
                    else
                    {
                        (await changed.EmailSettings.SingleAsync(item => item.OrganizationId == scope)).FromName = "Changed sender";
                    }
                    await changed.SaveChangesAsync();
                });
            });
        }));
        using var client = await CreateAuthenticatedStaffClientAsync(application, actor);
        await SeedSavedEmailScopeAsync(scope);
        try
        {
            if (outcome == "context_settings_read_failure")
            {
                settingsFault.FailNextRead = true;
                using var unavailable = await client.GetAsync($"/api/asap/staff/email-operations/test-context?organizationId={scope}");
                Assert.AreEqual(HttpStatusCode.ServiceUnavailable, unavailable.StatusCode);
                using var error = JsonDocument.Parse(await unavailable.Content.ReadAsStringAsync());
                Assert.AreEqual("email_transport_unavailable", error.RootElement.GetProperty("code").GetString());
                Assert.IsFalse(settingsFault.FailNextRead);
                Assert.AreEqual(0, handler.ReadinessCalls);
                Assert.HasCount(0, handler.Sends);
                await ReadSavedEmailContextAsync(client, scope);
                return;
            }
            var saved = await ReadSavedEmailContextAsync(client, scope);
            if (outcome == "system_before_enqueue")
            {
                await using var changed = await contexts.CreateDbContextAsync();
                (await changed.EmailSettings.SingleAsync(item => item.OrganizationId == 1)).ProtectedServerToken =
                    factory.Services.GetRequiredService<IntegrationCredentialProtector>().Protect("rotated-system-controlled-token");
                await changed.SaveChangesAsync();
            }
            using var queued = await client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/test?organizationId={scope}&operationId={Guid.NewGuid():D}", SavedEmailInput(saved));
            if (outcome == "system_before_enqueue")
            {
                Assert.AreEqual(HttpStatusCode.Conflict, queued.StatusCode);
                Assert.AreEqual(0, await CountSavedEmailRowsAsync(scope));
                Assert.HasCount(0, handler.Sends);
                return;
            }
            Assert.AreEqual(HttpStatusCode.Accepted, queued.StatusCode, await queued.Content.ReadAsStringAsync());
            using var body = JsonDocument.Parse(await queued.Content.ReadAsStringAsync());
            var id = long.Parse(body.RootElement.GetProperty("data").GetProperty("id").GetString()!, CultureInfo.InvariantCulture);
            var jobs = application.Services.GetRequiredService<EmailOutboxJobs>();
            if (outcome == "cancel_at_dispatch")
            {
                await Assert.ThrowsExactlyAsync<OperationCanceledException>(() => jobs.DeliverAsync(id, caller.Token));
            }
            else
            {
                settingsFault.FailNextRead = outcome == "preparation_settings_read_failure";
                await jobs.DeliverAsync(id, caller.Token);
            }
            await jobs.DeliverAsync(id, CancellationToken.None);
            await using var context = await contexts.CreateDbContextAsync();
            var row = await context.EmailOutbox.AsNoTracking().SingleAsync(item => item.Id == id);
            if (outcome == "live")
            {
                Assert.HasCount(1, handler.Sends);
                Assert.AreEqual("system-controlled-test-token", handler.Sends[0].Token);
                using var sent = JsonDocument.Parse(handler.Sends[0].Body);
                Assert.AreEqual("primary-test@example.org", sent.RootElement.GetProperty("To").GetString());
                StringAssert.Contains(sent.RootElement.GetProperty("From").GetString()!, "Saved library sender");
                Assert.AreEqual("sent", row.Status);
                Assert.AreEqual("postmark", row.AttemptDeliveryMode);
                Assert.AreEqual("controlled-provider-reference", row.ProviderMessageId);
                Assert.IsFalse(row.BodyText!.Contains("system-controlled-test-token", StringComparison.Ordinal));
            }
            else if (outcome is "cancel_at_dispatch" or "deadline_at_dispatch")
            {
                Assert.IsTrue(dispatchObserved);
                Assert.HasCount(0, handler.Sends);
                Assert.AreEqual(4, handler.ReadinessCalls);
                Assert.AreEqual("pending", row.Status);
                Assert.AreEqual(0, row.AttemptCount);
                Assert.AreEqual(timeProvider.GetUtcNow().UtcDateTime.AddMinutes(1), row.NextAttemptUtc);
                Assert.AreEqual(outcome == "cancel_at_dispatch" ? "pre_send_cancelled" : "provider_start_deadline_exceeded", row.LastErrorCode);
                Assert.IsNull(row.LeaseId);
                Assert.IsNull(row.AttemptDeliveryMode);
                Assert.IsNull(row.ProviderMessageId);
            }
            else if (outcome.StartsWith("final_", StringComparison.Ordinal) || outcome == "preparation_settings_read_failure")
            {
                if (outcome is "final_settings_read_failure" or "preparation_settings_read_failure")
                {
                    Assert.AreEqual(outcome == "final_settings_read_failure", dispatchObserved);
                    Assert.IsFalse(settingsFault.FailNextRead);
                }
                var now = timeProvider!.GetUtcNow();
                Assert.AreEqual(outcome == "preparation_settings_read_failure" ? 2 : 4, handler.ReadinessCalls);
                Assert.HasCount(0, handler.Sends);
                Assert.AreEqual("pending", row.Status);
                Assert.AreEqual(0, row.AttemptCount);
                Assert.AreEqual(now.UtcDateTime.AddMinutes(1), row.NextAttemptUtc);
                Assert.AreEqual("mail_readiness_unavailable", row.LastErrorCode);
                Assert.IsNull(row.SendingStartedUtc);
                Assert.IsNull(row.LeaseId);
                Assert.IsNull(row.LeaseExpiresUtc);
                Assert.IsNull(row.AttemptDeliveryMode);
                Assert.IsNull(row.ProviderMessageId);
                Assert.IsNull(row.SentUtc);
                try
                {
                    timeProvider.SetUtcNow(now.AddMinutes(1));
                    await jobs.DeliverAsync(id, CancellationToken.None);
                    await jobs.DeliverAsync(id, CancellationToken.None);
                    var retried = await context.EmailOutbox.AsNoTracking().SingleAsync(item => item.Id == id);
                    Assert.AreEqual("sent", retried.Status);
                    Assert.AreEqual(1, retried.AttemptCount);
                    Assert.HasCount(1, handler.Sends);
                    Assert.AreEqual("postmark", retried.AttemptDeliveryMode);
                    Assert.AreEqual("controlled-provider-reference", retried.ProviderMessageId);
                }
                finally
                {
                    timeProvider.SetUtcNow(now);
                }
            }
            else
            {
                if (outcome == "system_during_final_readiness")
                {
                    Assert.IsTrue(rotatedDuringReadiness, "The configuration change occurs inside the final provider readiness read.");
                }
                if (outcome is "configuration_at_dispatch" or "token_at_dispatch")
                {
                    Assert.IsTrue(dispatchObserved);
                    Assert.AreEqual(4, handler.ReadinessCalls);
                }
                Assert.HasCount(0, handler.Sends, "The final adapter fence must reject changed configuration/mode before any POST.");
                Assert.AreEqual("suppressed", row.Status);
                Assert.AreEqual("test_configuration_changed", row.SuppressionReason);
                Assert.IsNull(row.AttemptDeliveryMode);
                Assert.IsNull(row.ProviderMessageId);
            }
        }
        finally
        {
            await CleanupSavedEmailScopeAsync(scope);
            await using var context = await contexts.CreateDbContextAsync();
            var system = await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1);
            timeProvider.SetUtcNow(clock);
            system.ProtectedServerToken = originalToken; await context.SaveChangesAsync();
            await DeactivateCorrectiveStaffAsync(staff.Id);
        }
    }

    private async Task<StaffUser> CreateSavedEmailActorAsync()
    {
        var staff = await CreateCorrectiveStaffAsync(await ReadConfiguredSuperAdminAsync(), "super_admin", 1);
        await using var context = await factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync();
        var row = await context.StaffUsers.SingleAsync(item => item.Id == staff.Id);
        row.NotificationEmail = "primary-test@example.org";
        row.WeeklyActionSummaryEmail = "weekly-test@example.org";
        await context.SaveChangesAsync();
        return row;
    }

    private async Task SeedSavedEmailScopeAsync(int scope, string libraryName = "Saved Email Test Library")
    {
        await UpsertTestOrganizationAsync(scope, libraryName, "SET");
        await using var context = await factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync();
        context.EmailSettings.Add(new EmailSettings { OrganizationId = scope, FromName = "Saved library sender", UpdatedUtc = DateTime.UtcNow,
            ProtectedServerToken = "obsolete-library-token-must-not-be-used" });
        await context.SaveChangesAsync();
    }

    private async Task CleanupSavedEmailScopeAsync(int scope)
    {
        await ExecuteNonQueryAsync("""
            DELETE FROM [asap].[EmailDeliveryEvent] WHERE [EmailOutboxId] IN (SELECT [Id] FROM [asap].[EmailOutbox] WHERE [OrganizationId] = @scope);
            DELETE FROM [asap].[EmailOutbox] WHERE [OrganizationId] = @scope;
            DELETE FROM [asap].[EmailSettings] WHERE [OrganizationId] = @scope;
            DELETE FROM [asap].[AdministrativeAudit] WHERE [OrganizationId] = @scope;
            DELETE FROM [asap].[Organization] WHERE [Id] = @scope;
            """, ("@scope", scope));
    }

    private async Task<int> CountSavedEmailRowsAsync(int scope)
    {
        await using var context = await factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync();
        return await context.EmailOutbox.CountAsync(item => item.OrganizationId == scope);
    }

    private static async Task<JsonElement> ReadSavedEmailContextAsync(HttpClient client, int scope)
    {
        using var response = await client.GetAsync($"/api/asap/staff/email-operations/test-context?organizationId={scope}");
        Assert.AreEqual(HttpStatusCode.OK, response.StatusCode, await response.Content.ReadAsStringAsync());
        using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        return document.RootElement.GetProperty("data").Clone();
    }

    private static object SavedEmailInput(JsonElement saved) => new
    {
        configurationVersion = saved.GetProperty("configurationVersion").GetString(), intendedDeliveryMode = "postmark"
    };

    private async Task ChangeSavedEmailFixtureAsync(int scope, long staffId, string change, SavedEmailRecordingSender sender)
    {
        if (change == "mode")
        {
            sender.Readiness = EmailTransportReadiness.LocalCapture; return;
        }
        await using var context = await factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync();
        if (change == "recipient")
        {
            var staff = await context.StaffUsers.SingleAsync(item => item.Id == staffId);
            staff.NotificationEmail = "changed-primary@example.org";
        }
        else
        {
            var setting = await context.EmailSettings.SingleAsync(item => item.OrganizationId == scope);
            if (change == "credential")
            {
                // A library credential is ignored, but its saved context/version
                // still changed; the System-only production token test is separate.
                setting.ProtectedServerToken = "changed-obsolete-library-token";
            }
            else
            {
                setting.FromAddress = "changed-sender@example.org";
            }
        }
        await context.SaveChangesAsync();
    }

    private sealed class SavedEmailRecordingSender : IEmailSender
    {
        public EmailTransportReadiness Readiness { get; set; } = EmailTransportReadiness.Configured;
        public List<EmailEnvelope> Envelopes { get; } = [];
        public Task<EmailTransportReadiness> CheckReadinessAsync(int organizationId, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested(); return Task.FromResult(Readiness);
        }
        public Task<EmailSendResult> SendAsync(EmailEnvelope envelope, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested(); Envelopes.Add(envelope);
            return Task.FromResult(new EmailSendResult("controlled-send") { DeliveryMode = Readiness.DeliveryMode });
        }
    }

    private sealed class SavedEmailSettingsReadFault : DbCommandInterceptor
    {
        public bool FailNextRead { get; set; }

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command,
            CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
        {
            if (FailNextRead)
            {
                StringAssert.Contains(command.CommandText, "EmailSettings");
                // SQL Server's default EF execution strategy wraps this transient error.
                command.CommandText = "RAISERROR (41302, 16, 1)";
                FailNextRead = false;
            }
            return base.ReaderExecutingAsync(command, eventData, result, cancellationToken);
        }
    }

    private sealed class SavedEmailDispatchChangeSender(IEmailSender inner, Func<Task> change) : IEmailSender
    {
        public Task<EmailTransportReadiness> CheckReadinessAsync(int organizationId, CancellationToken cancellationToken) =>
            inner.CheckReadinessAsync(organizationId, cancellationToken);
        public Task<EmailSendResult> SendAsync(EmailEnvelope envelope, CancellationToken cancellationToken) =>
            throw new AssertFailedException("The worker must dispatch the prepared attempt.");
        public async Task<EmailDeliveryAttempt> PrepareDeliveryAsync(EmailEnvelope envelope, CancellationToken cancellationToken)
        {
            var attempt = await inner.PrepareDeliveryAsync(envelope, cancellationToken);
            return attempt with { SendAsync = async ct =>
            {
                await change();
                return await attempt.SendAsync(ct);
            } };
        }
    }

    private sealed class SavedEmailPostmarkHandler(string outcome = "live", Func<Task>? finalReadinessMutation = null) : HttpMessageHandler
    {
        private int readinessCalls;
        public int ReadinessCalls => readinessCalls;
        public List<(string Token, string Body)> Sends { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.Method == HttpMethod.Get)
            {
                var count = Interlocked.Increment(ref readinessCalls);
                if (count == 4 && finalReadinessMutation is not null)
                {
                    await finalReadinessMutation();
                }
                if (count == 4 && outcome == "final_http_failure")
                {
                    return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
                }
                if (count == 4 && outcome == "final_malformed")
                {
                    return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{") };
                }
                if (count == 4 && outcome == "final_timeout")
                {
                    throw new TaskCanceledException("Controlled readiness timeout.");
                }
                var mode = outcome == "sandbox_at_dispatch" && count >= 4 ? "Sandbox" : "Live";
                return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent($$"""{"ID":1,"DeliveryType":"{{mode}}"}""", Encoding.UTF8, "application/json") };
            }
            Sends.Add((request.Headers.GetValues("X-Postmark-Server-Token").Single(), await request.Content!.ReadAsStringAsync(cancellationToken)));
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"ErrorCode":0,"MessageID":"controlled-provider-reference"}""", Encoding.UTF8, "application/json")
            };
        }
    }
}
