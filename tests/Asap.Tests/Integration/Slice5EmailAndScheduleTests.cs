using System.Security.Cryptography;
using System.Data;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Asap.Web.Features.Email;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Jobs;
using Asap.Web.Infrastructure.Security;
using Hangfire;
using Microsoft.EntityFrameworkCore;
using Microsoft.Data.SqlClient;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    public async Task TestEmailRetriesWithTheSameOperationIdCommitOneDurableIntent()
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var actor = await ReadConfiguredSuperAdminAsync();
        var operationId = Guid.Parse("c3db5a60-f44d-43d7-905b-55bd5e29a123");
        var service = new EmailOperationsService(contextFactory, new FailingEmailDispatcher(),
            new ReadinessSender(_ => Task.FromResult(EmailTransportReadiness.Configured)),
            factory.Services.GetRequiredService<RecipientDomainPolicy>(), TimeProvider.System,
            factory.Services.GetRequiredService<StaffEligibilityService>());
        var key = $"operational-test:1:{actor.Id}:{operationId:N}";
        try
        {
            var results = await Task.WhenAll(
                service.QueueTestAsync(actor, 1, CancellationToken.None, operationId),
                service.QueueTestAsync(actor, 1, CancellationToken.None, operationId));
            var first = JsonSerializer.SerializeToElement(results[0].Data).GetProperty("id").GetString();
            var second = JsonSerializer.SerializeToElement(results[1].Data).GetProperty("id").GetString();
            Assert.AreEqual(first, second);
            Assert.IsTrue(results.All(result => result.Code is "queued" or "suppressed"));
            await using var verify = await contextFactory.CreateDbContextAsync();
            Assert.AreEqual(1, await verify.EmailOutbox.CountAsync(item => item.BusinessKey == key));
        }
        finally
        {
            await ExecuteNonQueryAsync("DELETE FROM [asap].[EmailDeliveryEvent] WHERE [EmailOutboxId] IN (SELECT [Id] FROM [asap].[EmailOutbox] WHERE [BusinessKey] = @key); DELETE FROM [asap].[EmailOutbox] WHERE [BusinessKey] = @key;", ("@key", key));
        }
    }

    [TestMethod]
    public async Task TestEmailIntentRemainsQueuedWhenImmediateDispatchFailsAfterCommit()
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var actor = await ReadConfiguredSuperAdminAsync();
        await using var context = await contextFactory.CreateDbContextAsync();
        var system = await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1);
        var oldAddress = system.FromAddress;
        system.FromAddress = "sender@example.org";
        await context.SaveChangesAsync();
        long? id = null;
        try
        {
            var service = new EmailOperationsService(contextFactory, new FailingEmailDispatcher(),
                new ReadinessSender(_ => Task.FromResult(EmailTransportReadiness.Configured)),
                new RecipientDomainPolicy(TestConfigurationFactory.Create(allowedDomains: ["example.org"])), TimeProvider.System,
                factory.Services.GetRequiredService<StaffEligibilityService>());
            var result = await service.QueueTestAsync(actor, 1, CancellationToken.None);
            Assert.AreEqual("queued", result.Code);
            var data = JsonSerializer.SerializeToElement(result.Data);
            Assert.AreEqual(JsonValueKind.String, data.GetProperty("id").ValueKind);
            id = long.Parse(data.GetProperty("id").GetString()!, System.Globalization.CultureInfo.InvariantCulture);
            Assert.IsTrue(data.GetProperty("dispatchDelayed").GetBoolean());
            Assert.AreEqual("pending", (await context.EmailOutbox.AsNoTracking()
                .SingleAsync(item => item.Id == id.Value)).Status);
        }
        finally
        {
            if (id.HasValue)
            {
                var outbox = await context.EmailOutbox.SingleAsync(item => item.Id == id.Value);
                context.EmailOutbox.Remove(outbox);
            }
            system.FromAddress = oldAddress;
            await context.SaveChangesAsync();
        }
    }

    private sealed class FailingEmailDispatcher : IEmailOutboxDispatcher
    {
        public void Enqueue(long outboxId) => throw new InvalidOperationException("Synthetic dispatch failure");
    }

    [TestMethod]
    public async Task TestEmailPreflightDistinguishesDependencyTimeoutFromCallerCancellation()
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var actor = await ReadConfiguredSuperAdminAsync();
        var sender = new ReadinessSender(_ =>
            Task.FromException<EmailTransportReadiness>(new TaskCanceledException("Synthetic readiness timeout")));
        var service = new EmailOperationsService(contextFactory, new FailingEmailDispatcher(), sender,
            factory.Services.GetRequiredService<RecipientDomainPolicy>(), TimeProvider.System,
            factory.Services.GetRequiredService<StaffEligibilityService>());

        Assert.AreEqual("email_transport_unavailable",
            (await service.QueueTestAsync(actor, 1, CancellationToken.None)).Code);
        using var caller = new CancellationTokenSource();
        caller.Cancel();
        await Assert.ThrowsAsync<OperationCanceledException>(async () =>
            await service.QueueTestAsync(actor, 1, caller.Token));
    }

    [TestMethod]
    public async Task EmailRetryRemainsQueuedWhenImmediateDispatchFailsAfterCommit()
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var actor = await ReadConfiguredSuperAdminAsync();
        await using var context = await contextFactory.CreateDbContextAsync();
        var row = new EmailOutbox
        {
            OrganizationId = 1,
            DeliveryClass = "operational_test",
            Status = "failed",
            AttemptCount = 1,
            LastErrorCode = "mail_not_configured",
            ToAddress = "retry@example.org",
            FromAddress = "system@example.org",
            Subject = "Retry test",
            BodyText = "Retry test body",
            CreatedUtc = timeProvider!.GetUtcNow().UtcDateTime.AddMinutes(-1)
        };
        context.EmailOutbox.Add(row);
        await context.SaveChangesAsync();
        var version = StaffVersion.Encode(row.RowVersion);
        try
        {
            var service = new EmailOperationsService(contextFactory, new FailingEmailDispatcher(),
                new ReadinessSender(_ => Task.FromResult(EmailTransportReadiness.Configured)),
                factory.Services.GetRequiredService<RecipientDomainPolicy>(), TimeProvider.System,
                factory.Services.GetRequiredService<StaffEligibilityService>());
            var result = await service.RetryAsync(actor, row.Id, version, CancellationToken.None);
            Assert.AreEqual("queued", result.Code);
            var data = JsonSerializer.SerializeToElement(result.Data);
            Assert.AreEqual(JsonValueKind.String, data.GetProperty("id").ValueKind);
            Assert.AreEqual(row.Id.ToString(System.Globalization.CultureInfo.InvariantCulture),
                data.GetProperty("id").GetString());
            Assert.IsTrue(data.GetProperty("dispatchDelayed").GetBoolean());
            Assert.AreEqual("pending", (await context.EmailOutbox.AsNoTracking()
                .SingleAsync(item => item.Id == row.Id)).Status);
            Assert.AreEqual("stale_version", (await service.RetryAsync(
                actor, row.Id, version, CancellationToken.None)).Code);
        }
        finally
        {
            await DeleteOwnedEmailFixtureAsync(context, context.EmailOutbox.Where(item => item.Id == row.Id));
        }
    }

    [TestMethod]
    public async Task SystemPostmarkTokenBlankPreservesAndExplicitClearRemovesWithoutEchoingSecret()
    {
        using var client = factory!.CreateClient();
        var actor = await ReadConfiguredSuperAdminAsync();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var contextFactory = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var context = await contextFactory.CreateDbContextAsync();
        var originalToken = await context.EmailSettings.AsNoTracking()
            .Where(item => item.OrganizationId == 1)
            .Select(item => item.ProtectedServerToken).SingleAsync();
        try
        {
            using var initial = await ReadSettingsDocumentAsync(client, "system");
            using var replaced = await SaveSettingsDocumentAsync(client, initial.RootElement, "system",
                new Dictionary<string, object?>
                {
                    ["email"] = new { postmarkToken = "synthetic-system-token" }
                });
            var protectedToken = await context.EmailSettings.AsNoTracking()
                .Where(item => item.OrganizationId == 1)
                .Select(item => item.ProtectedServerToken).SingleAsync();
            Assert.IsFalse(string.IsNullOrWhiteSpace(protectedToken));
            Assert.IsFalse(protectedToken!.Contains("synthetic-system-token", StringComparison.Ordinal));
            using var withToken = await ReadSettingsDocumentAsync(client, "system");
            Assert.IsFalse(withToken.RootElement.GetRawText().Contains("synthetic-system-token", StringComparison.Ordinal));
            Assert.IsTrue(withToken.RootElement.GetProperty("stored").GetProperty("configuredSystem")
                .GetProperty("email").GetProperty("hasPostmarkToken").GetBoolean());

            using var preserved = await SaveSettingsDocumentAsync(client, withToken.RootElement, "system",
                new Dictionary<string, object?>
                {
                    ["email"] = new { postmarkToken = "" }
                });
            Assert.AreEqual(protectedToken, await context.EmailSettings.AsNoTracking()
                .Where(item => item.OrganizationId == 1)
                .Select(item => item.ProtectedServerToken).SingleAsync());

            using var beforeClear = await ReadSettingsDocumentAsync(client, "system");
            using var cleared = await SaveSettingsDocumentAsync(client, beforeClear.RootElement, "system",
                new Dictionary<string, object?>
                {
                    ["email"] = new { clearPostmarkToken = true }
                });
            Assert.IsNull(await context.EmailSettings.AsNoTracking()
                .Where(item => item.OrganizationId == 1)
                .Select(item => item.ProtectedServerToken).SingleAsync());
        }
        finally
        {
            await context.EmailSettings.Where(item => item.OrganizationId == 1)
                .ExecuteUpdateAsync(setters => setters.SetProperty(item => item.ProtectedServerToken, originalToken));
        }
    }

    [TestMethod]
    public async Task EmailReadinessSeparatesLiveCaptureMissingTimeoutAndCallerCancellation()
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var actor = await ReadConfiguredSuperAdminAsync();
        await using var context = await contextFactory.CreateDbContextAsync();
        var system = await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1);
        var oldAddress = system.FromAddress;
        system.FromAddress = "sender@example.org";
        await context.SaveChangesAsync();
        try
        {
            async Task<string?> ReadStateAsync(IEmailSender sender, CancellationToken cancellationToken = default)
            {
                var service = new EmailOperationsService(contextFactory,
                    factory.Services.GetRequiredService<IEmailOutboxDispatcher>(), sender,
                    factory.Services.GetRequiredService<RecipientDomainPolicy>(), TimeProvider.System,
                    factory.Services.GetRequiredService<StaffEligibilityService>());
                var result = await service.GetReadinessAsync(actor, cancellationToken);
                return JsonSerializer.SerializeToElement(result.Data).GetProperty("state").GetString();
            }

            Assert.AreEqual("ready", await ReadStateAsync(new ReadinessSender(_ =>
                Task.FromResult(EmailTransportReadiness.Configured))));
            Assert.AreEqual("non_delivery", await ReadStateAsync(new ReadinessSender(_ =>
                Task.FromResult(EmailTransportReadiness.LocalCapture))));
            Assert.AreEqual("not_configured", await ReadStateAsync(new ReadinessSender(_ =>
                Task.FromResult(EmailTransportReadiness.NotConfigured))));
            Assert.AreEqual("unavailable", await ReadStateAsync(new ReadinessSender(_ =>
                Task.FromException<EmailTransportReadiness>(new TaskCanceledException()))));
            system.FromAddress = "invalid-sender";
            await context.SaveChangesAsync();
            Assert.AreEqual("not_configured", await ReadStateAsync(new ReadinessSender(_ =>
                Task.FromResult(EmailTransportReadiness.Configured))));
            Assert.AreEqual("not_configured", await ReadStateAsync(new ReadinessSender(_ =>
                Task.FromException<EmailTransportReadiness>(new TaskCanceledException()))));
            system.FromAddress = "sender@example.org";
            await context.SaveChangesAsync();
            var scopedService = new EmailOperationsService(contextFactory,
                factory.Services.GetRequiredService<IEmailOutboxDispatcher>(),
                new ReadinessSender(_ => Task.FromResult(EmailTransportReadiness.Configured)),
                factory.Services.GetRequiredService<RecipientDomainPolicy>(), TimeProvider.System,
                factory.Services.GetRequiredService<StaffEligibilityService>());
            Assert.AreEqual("staff_scope_forbidden", (await scopedService.GetReadinessAsync(
                actor with { Role = "staff", OrganizationId = 2 }, CancellationToken.None, 3)).Code);
            using var cancelled = new CancellationTokenSource();
            cancelled.Cancel();
            await Assert.ThrowsAsync<OperationCanceledException>(async () =>
                await ReadStateAsync(new ReadinessSender(_ =>
                    Task.FromResult(EmailTransportReadiness.Configured)), cancelled.Token));
        }
        finally
        {
            system.FromAddress = oldAddress;
            await context.SaveChangesAsync();
        }
    }

    private sealed class ReadinessSender(
        Func<CancellationToken, Task<EmailTransportReadiness>> check) : IEmailSender
    {
        public Task<EmailTransportReadiness> CheckReadinessAsync(
            int organizationId, CancellationToken cancellationToken) => check(cancellationToken);

        public Task<EmailSendResult> SendAsync(EmailEnvelope envelope, CancellationToken cancellationToken) =>
            Task.FromResult(EmailSendResult.NotConfigured);
    }

    [TestMethod]
    public async Task PostmarkSenderUsesOnlySystemCredentialForLibraryEnvelope()
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var protector = factory.Services.GetRequiredService<IntegrationCredentialProtector>();
        await using var context = await contextFactory.CreateDbContextAsync();
        var system = await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1);
        var library = await context.EmailSettings.SingleOrDefaultAsync(item => item.OrganizationId == 2);
        var createdLibrary = library is null;
        library ??= new EmailSettings { OrganizationId = 2 };
        if (createdLibrary)
        {
            context.EmailSettings.Add(library);
        }
        var originalSystem = system.ProtectedServerToken;
        var originalLibrary = library.ProtectedServerToken;
        var originalFromAddress = system.FromAddress;
        string? observedToken = null;
        string? observedBody = null;
        var readinessStatus = HttpStatusCode.OK;
        var readinessTimeout = false;
        var deliveryType = "Live";
        using var client = new HttpClient(new PostmarkHandler(async (request, cancellationToken) =>
        {
            observedToken = request.Headers.GetValues("X-Postmark-Server-Token").Single();
            if (request.Method == HttpMethod.Get)
            {
                if (readinessTimeout)
                {
                    throw new TaskCanceledException("Synthetic Postmark timeout");
                }
                return new HttpResponseMessage(readinessStatus)
                {
                    Content = new StringContent($"{{\"ID\":42,\"DeliveryType\":\"{deliveryType}\"}}",
                        Encoding.UTF8, "application/json")
                };
            }
            observedBody = await request.Content!.ReadAsStringAsync(cancellationToken);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"ErrorCode\":0,\"MessageID\":\"provider-id\"}",
                    Encoding.UTF8, "application/json")
            };
        }));
        var sender = new PostmarkEmailSender(
            contextFactory,
            protector,
            new SingleHttpClientFactory(client),
            NullLogger<PostmarkEmailSender>.Instance);
        var actor = await ReadConfiguredSuperAdminAsync();
        var operations = new EmailOperationsService(contextFactory,
            factory.Services.GetRequiredService<IEmailOutboxDispatcher>(), sender,
            factory.Services.GetRequiredService<RecipientDomainPolicy>(), TimeProvider.System,
            factory.Services.GetRequiredService<StaffEligibilityService>());
        async Task<string?> ReadStateAsync()
        {
            var result = await operations.GetReadinessAsync(actor, CancellationToken.None);
            return JsonSerializer.SerializeToElement(result.Data).GetProperty("state").GetString();
        }
        try
        {
            system.ProtectedServerToken = protector.Protect("system-test-token");
            system.FromAddress = "sender@example.org";
            library.ProtectedServerToken = protector.Protect("legacy-library-token");
            await context.SaveChangesAsync();

            Assert.IsTrue((await sender.CheckReadinessAsync(2, CancellationToken.None)).IsConfigured);
            Assert.AreEqual("ready", await ReadStateAsync());
            deliveryType = "Sandbox";
            Assert.AreEqual("non_delivery", await ReadStateAsync());
            deliveryType = "Unknown";
            Assert.AreEqual("unavailable", await ReadStateAsync());
            deliveryType = "Live";
            Assert.AreEqual("system-test-token", observedToken);
            readinessStatus = HttpStatusCode.Unauthorized;
            Assert.IsFalse((await sender.CheckReadinessAsync(2, CancellationToken.None)).IsConfigured);
            Assert.AreEqual("not_configured", await ReadStateAsync());
            readinessStatus = HttpStatusCode.ServiceUnavailable;
            await Assert.ThrowsExactlyAsync<EmailOperationalException>(async () =>
                await sender.CheckReadinessAsync(2, CancellationToken.None));
            Assert.AreEqual("unavailable", await ReadStateAsync());
            readinessStatus = HttpStatusCode.OK;
            readinessTimeout = true;
            await Assert.ThrowsExactlyAsync<EmailOperationalException>(async () =>
                await sender.CheckReadinessAsync(2, CancellationToken.None));
            Assert.AreEqual("unavailable", await ReadStateAsync());
            readinessTimeout = false;
            using var cancelled = new CancellationTokenSource();
            cancelled.Cancel();
            await Assert.ThrowsAsync<OperationCanceledException>(async () =>
                await sender.CheckReadinessAsync(2, cancelled.Token));
            var envelope = new EmailEnvelope(1, 2, null,
                "admin@example.org", "library@example.org", "Library Notices", "Test", "Body", null);
            var result = await sender.SendAsync(envelope, CancellationToken.None);
            Assert.AreEqual("provider-id", result.ProviderMessageId);
            Assert.AreEqual("postmark", result.DeliveryMode);
            Assert.AreEqual("system-test-token", observedToken);
            using (var body = JsonDocument.Parse(observedBody!))
            {
                var from = new System.Net.Mail.MailAddress(body.RootElement.GetProperty("From").GetString()!);
                Assert.AreEqual("Library Notices", from.DisplayName);
                Assert.AreEqual("library@example.org", from.Address);
                Assert.AreEqual("admin@example.org", body.RootElement.GetProperty("To").GetString());
            }

            deliveryType = "Sandbox";
            observedBody = null;
            var sandbox = await sender.SendAsync(envelope, CancellationToken.None);
            Assert.IsNotNull(observedBody);
            Assert.AreEqual(EmailSendOutcome.Sent, sandbox.Outcome);
            Assert.AreEqual("provider-id", sandbox.ProviderMessageId);
            Assert.AreEqual("postmark_sandbox", sandbox.DeliveryMode);

            system.ProtectedServerToken = null;
            await context.SaveChangesAsync();
            Assert.IsFalse((await sender.CheckReadinessAsync(2, CancellationToken.None)).IsConfigured);
            Assert.AreEqual(EmailSendOutcome.NotConfigured,
                (await sender.SendAsync(new EmailEnvelope(2, 2, null,
                    "admin@example.org", "library@example.org", null, "Test", "Body", null),
                    CancellationToken.None)).Outcome);

            system.ProtectedServerToken = "undecryptable-test-value";
            await context.SaveChangesAsync();
            Assert.IsFalse((await sender.CheckReadinessAsync(2, CancellationToken.None)).IsConfigured);
            Assert.AreEqual("not_configured", await ReadStateAsync());
            Assert.AreEqual(EmailSendOutcome.NotConfigured,
                (await sender.SendAsync(new EmailEnvelope(3, 2, null,
                    "admin@example.org", "library@example.org", null, "Test", "Body", null),
                    CancellationToken.None)).Outcome);
        }
        finally
        {
            system.ProtectedServerToken = originalSystem;
            system.FromAddress = originalFromAddress;
            if (createdLibrary)
            {
                context.EmailSettings.Remove(library);
            }
            else
            {
                library.ProtectedServerToken = originalLibrary;
            }
            await context.SaveChangesAsync();
        }
    }

    private sealed class SingleHttpClientFactory(HttpClient client) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => client;
    }

    private sealed class PostmarkHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken) => respond(request, cancellationToken);
    }

    [TestMethod]
    public async Task RunNowResolvesOmittedAdminScopeAndRejectsForgedScope()
    {
        var superAdmin = await ReadConfiguredSuperAdminAsync();
        var adminSeed = await CreateCorrectiveStaffAsync(superAdmin, "admin", 2);
        var staff = await ReadCorrectiveStaffAsync(adminSeed);
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, staff.Id, staff.EntraTenantId, staff.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));

        using var legacy = await client.PostAsync($"/api/asap/staff/workflow/run-now?operationId={Guid.NewGuid()}", content: null);
        Assert.IsTrue(legacy.StatusCode is System.Net.HttpStatusCode.NotFound or System.Net.HttpStatusCode.MethodNotAllowed);
        using var missingId = await client.PostAsync("/api/asap/staff/workflow/manual-runs", content: null);
        Assert.AreEqual(System.Net.HttpStatusCode.BadRequest, missingId.StatusCode);
        using var omitted = await client.PostAsync($"/api/asap/staff/workflow/manual-runs?operationId={Guid.NewGuid()}", content: null);
        Assert.AreEqual(System.Net.HttpStatusCode.Accepted, omitted.StatusCode);
        using var omittedBody = System.Text.Json.JsonDocument.Parse(await omitted.Content.ReadAsStringAsync());
        Assert.AreEqual(2, omittedBody.RootElement.GetProperty("organizationId").GetInt32());

        using var forged = await client.PostAsync(
            "/api/asap/staff/workflow/manual-runs?organizationId=3", content: null);
        Assert.AreEqual(System.Net.HttpStatusCode.Forbidden, forged.StatusCode);
        using var forgedBody = System.Text.Json.JsonDocument.Parse(await forged.Content.ReadAsStringAsync());
        Assert.AreEqual("staff_scope_forbidden", forgedBody.RootElement.GetProperty("code").GetString());

        var superClient = factory.CreateClient();
        AddTestingStaffHeaders(superClient, superAdmin.Id, superAdmin.EntraTenantId, superAdmin.AuthenticationEmail);
        superClient.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(superClient));
        using var global = await superClient.PostAsync($"/api/asap/staff/workflow/manual-runs?operationId={Guid.NewGuid()}", content: null);
        Assert.AreEqual(System.Net.HttpStatusCode.Accepted, global.StatusCode);
        using var globalBody = System.Text.Json.JsonDocument.Parse(await global.Content.ReadAsStringAsync());
        Assert.AreEqual(1, globalBody.RootElement.GetProperty("organizationId").GetInt32());
        await DeactivateCorrectiveStaffAsync(adminSeed.Id);
    }

    [TestMethod]
    public async Task RunNowDeniesOrdinaryStaffBeforeEnqueue()
    {
        var superAdmin = await ReadConfiguredSuperAdminAsync();
        var staff = await CreateCorrectiveStaffAsync(superAdmin, "staff", 2);
        var actor = await ReadCorrectiveStaffAsync(staff);
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));

        using var response = await client.PostAsync(
            "/api/asap/staff/workflow/manual-runs?organizationId=2",
            content: null);
        Assert.AreEqual(System.Net.HttpStatusCode.Forbidden, response.StatusCode);
        using var body = System.Text.Json.JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.AreEqual("staff_scope_forbidden", body.RootElement.GetProperty("code").GetString());

        using var weeklyResponse = await client.PostAsync(
            "/api/asap/staff/workflow/weekly-summary/run-now?organizationId=2&force=false",
            content: null);
        Assert.AreEqual(System.Net.HttpStatusCode.Forbidden, weeklyResponse.StatusCode);
        using var weeklyBody = System.Text.Json.JsonDocument.Parse(await weeklyResponse.Content.ReadAsStringAsync());
        Assert.AreEqual("staff_scope_forbidden", weeklyBody.RootElement.GetProperty("code").GetString());
        await DeactivateCorrectiveStaffAsync(staff.Id);
    }

    [TestMethod]
    public async Task EmailOperationsRequireAdminAndMergeSparseSenderFields()
    {
        var superAdmin = await ReadConfiguredSuperAdminAsync();
        var admin = await CreateCorrectiveStaffAsync(superAdmin, "admin", 2);
        var actor = await ReadCorrectiveStaffAsync(admin);
        var staff = await CreateCorrectiveStaffAsync(superAdmin, "staff", 2);
        var ordinaryStaff = await ReadCorrectiveStaffAsync(staff);
        var service = factory!.Services.GetRequiredService<EmailOperationsService>();
        var contextFactory = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var createdOutboxIds = new List<long>();

        await using var context = await contextFactory.CreateDbContextAsync();
        var system = await context.EmailSettings.SingleAsync(item => item.OrganizationId == 1);
        var library = await context.EmailSettings.SingleOrDefaultAsync(item => item.OrganizationId == 2);
        var createdLibrary = library is null;
        library ??= new EmailSettings { OrganizationId = 2 };
        if (createdLibrary) context.EmailSettings.Add(library);
        var oldSystemAddress = system.FromAddress;
        var oldSystemName = system.FromName;
        var oldLibraryAddress = library.FromAddress;
        var oldLibraryName = library.FromName;
        system.FromAddress = "system.sender@example.org";
        system.FromName = "System Notices";
        library.FromAddress = null;
        library.FromName = "Library Notices";
        await context.SaveChangesAsync();

        try
        {
            var queued = await service.QueueTestAsync(actor, null, CancellationToken.None);
            Assert.AreEqual("queued", queued.Code);
            var queuedId = Convert.ToInt64(queued.Data!.GetType().GetProperty("id")!.GetValue(queued.Data));
            createdOutboxIds.Add(queuedId);
            var outbox = await context.EmailOutbox.AsNoTracking().SingleAsync(item => item.Id == queuedId);
            Assert.AreEqual("system.sender@example.org", outbox.FromAddress);
            Assert.AreEqual("Library Notices", outbox.FromName);

            Assert.AreEqual("staff_scope_forbidden",
                (await service.QueueTestAsync(ordinaryStaff, 2, CancellationToken.None)).Code);
            Assert.AreEqual("staff_scope_forbidden", (await service.ListAsync(ordinaryStaff,
                new EmailOperationsQuery(LibraryScope.ForLibrary(2)), CancellationToken.None)).Code);
            Assert.AreEqual("staff_scope_forbidden",
                (await service.RetryAsync(ordinaryStaff, queuedId, StaffVersion.Encode(outbox.RowVersion), CancellationToken.None)).Code);
        }
        finally
        {
            if (createdOutboxIds.Count != 0)
            {
                var rows = await context.EmailOutbox.Where(item => createdOutboxIds.Contains(item.Id)).ToListAsync();
                context.EmailOutbox.RemoveRange(rows);
            }
            system.FromAddress = oldSystemAddress;
            system.FromName = oldSystemName;
            if (createdLibrary)
            {
                context.EmailSettings.Remove(library);
            }
            else
            {
                library.FromAddress = oldLibraryAddress;
                library.FromName = oldLibraryName;
            }
            await context.SaveChangesAsync();
            await DeactivateCorrectiveStaffAsync(admin.Id);
            await DeactivateCorrectiveStaffAsync(staff.Id);
        }
    }

    [TestMethod]
    public async Task EmailRetryRevalidatesActorAndReturnsConflictForSameRowRace()
    {
        var superAdmin = await ReadConfiguredSuperAdminAsync();
        var admin = await CreateCorrectiveStaffAsync(superAdmin, "admin", 2);
        var actor = await ReadCorrectiveStaffAsync(admin);
        var service = factory!.Services.GetRequiredService<EmailOperationsService>();
        var contextFactory = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        long outboxId;
        byte[] version;
        var businessKey = $"slice5-retry-test:{Guid.NewGuid():N}";
        await using (var seed = await contextFactory.CreateDbContextAsync())
        {
            var row = new EmailOutbox
            {
                OrganizationId = 2,
                DeliveryClass = "operational_test",
                BusinessKey = businessKey,
                Status = "failed",
                AttemptCount = 3,
                LastErrorCode = "mail_not_configured",
                ToAddress = "retry@example.org",
                FromAddress = "system@example.org",
                Subject = "Retry test",
                BodyText = "Retry test body",
                CreatedUtc = timeProvider!.GetUtcNow().UtcDateTime.AddMinutes(-1)
            };
            seed.EmailOutbox.Add(row);
            await seed.SaveChangesAsync();
            outboxId = row.Id;
            version = row.RowVersion;
        }

        try
        {
            var first = await service.RetryAsync(actor, outboxId, StaffVersion.Encode(version), CancellationToken.None);
            Assert.AreEqual("queued", first.Code);
            var second = await service.RetryAsync(actor, outboxId, StaffVersion.Encode(version), CancellationToken.None);
            StringAssert.Contains(second.Code, "stale_version");

            await ExecuteNonQueryAsync(
                "UPDATE [asap].[StaffUser] SET [IsActive] = 0 WHERE [Id] = @id;",
                ("@id", admin.Id));
            var revoked = await service.RetryAsync(actor, outboxId, StaffVersion.Encode(version), CancellationToken.None);
            StringAssert.Contains(revoked.Code, "staff_session_invalid");
        }
        finally
        {
            await ExecuteNonQueryAsync("DELETE FROM [asap].[EmailDeliveryEvent] WHERE [EmailOutboxId] IN (SELECT [Id] FROM [asap].[EmailOutbox] WHERE [Id] = @id); DELETE FROM [asap].[EmailOutbox] WHERE [Id] = @id;", ("@id", outboxId));
            await ExecuteNonQueryAsync(
                "UPDATE [asap].[StaffUser] SET [IsActive] = 0 WHERE [Id] = @id;",
                ("@id", admin.Id));
        }
    }

    [TestMethod]
    public async Task EmailListCanReachRetainedFailureBehindNewerTerminalRows()
    {
        var superAdmin = await ReadConfiguredSuperAdminAsync();
        var admin = await CreateCorrectiveStaffAsync(superAdmin, "admin", 2);
        var actor = await ReadCorrectiveStaffAsync(admin);
        var service = factory!.Services.GetRequiredService<EmailOperationsService>();
        var contextFactory = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var ids = new List<long>();
        var businessKeyPrefix = $"slice5-retained:{Guid.NewGuid():N}";
        await using (var seed = await contextFactory.CreateDbContextAsync())
        {
            var oldFailure = new EmailOutbox
            {
                OrganizationId = 2, DeliveryClass = "operational_test", BusinessKey = $"{businessKeyPrefix}:failed", Status = "failed",
                LastErrorCode = "retained_failure", ToAddress = "retained@example.org", FromAddress = "system@example.org",
                Subject = "Retained failure", BodyText = "Retained failure body", CreatedUtc = timeProvider!.GetUtcNow().UtcDateTime.AddDays(-30)
            };
            seed.EmailOutbox.Add(oldFailure);
            seed.EmailOutbox.AddRange(Enumerable.Range(0, 500).Select(index => new EmailOutbox
            {
                OrganizationId = 2, DeliveryClass = "operational_test", BusinessKey = $"{businessKeyPrefix}:terminal:{index}", Status = index % 2 == 0 ? "sent" : "suppressed",
                ToAddress = "terminal@example.org", FromAddress = "system@example.org", Subject = "Terminal", BodyText = "Terminal body",
                SentUtc = index % 2 == 0 ? timeProvider!.GetUtcNow().UtcDateTime.AddMinutes(index) : null,
                SuppressedUtc = index % 2 == 0 ? null : timeProvider!.GetUtcNow().UtcDateTime.AddMinutes(index),
                SuppressionReason = index % 2 == 0 ? null : "test_terminal",
                CreatedUtc = timeProvider!.GetUtcNow().UtcDateTime.AddMinutes(index)
            }));
            await seed.SaveChangesAsync();
            ids.Add(oldFailure.Id);
        }

        try
        {
            var expectedId = ids[0].ToString(System.Globalization.CultureInfo.InvariantCulture);
            var result = await service.ListAsync(actor,
                new EmailOperationsQuery(LibraryScope.ForLibrary(2), Reference: expectedId), CancellationToken.None);
            Assert.IsTrue(((EmailOperationsPage)result.Data!).Items.Any(item => item.Id == expectedId && item.Status == "failed"));
            var failedOnly = await service.ListAsync(actor,
                new EmailOperationsQuery(LibraryScope.ForLibrary(2), Status: "failed"), CancellationToken.None);
            Assert.IsTrue(((EmailOperationsPage)failedOnly.Data!).Items.Any(item => item.Id == expectedId));
            Assert.IsTrue(((EmailOperationsPage)failedOnly.Data!).Items.All(item => item.Status == "failed"));
        }
        finally
        {
            await ExecuteNonQueryAsync(
                "DELETE FROM [asap].[EmailDeliveryEvent] WHERE [EmailOutboxId] IN (SELECT [Id] FROM [asap].[EmailOutbox] WHERE [BusinessKey] LIKE @prefix); DELETE FROM [asap].[EmailOutbox] WHERE [BusinessKey] LIKE @prefix;",
                ("@prefix", $"{businessKeyPrefix}:%"));
            await DeactivateCorrectiveStaffAsync(admin.Id);
        }
    }

    [TestMethod]
    public async Task EmailOperationsApiPreservesBigintIdentityThroughListAndRetry()
    {
        const long largeId = 9007199254740993;
        const long dispatchedMarkerId = 9007199254740994;
        const string exactId = "9007199254740993";
        const string exactDispatchedMarkerId = "9007199254740994";
        var markerLeaseId = Guid.NewGuid();
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        await ExecuteNonQueryAsync(
            """
            SET IDENTITY_INSERT [asap].[EmailOutbox] ON;
            INSERT INTO [asap].[EmailOutbox]
                ([Id], [OrganizationId], [DeliveryClass], [Status], [AttemptCount], [LastErrorCode],
                 [ToAddress], [FromAddress], [Subject], [BodyText], [CreatedUtc])
            VALUES
                (@id, 1, N'operational_test', N'failed', 1, N'mail_not_configured',
                 N'large-id@example.org', N'system@example.org', N'Large ID', N'Body', SYSUTCDATETIME()),
                (@markerId, 1, N'operational_test', N'failed', 1, N'mail_not_configured',
                 N'dispatched-marker@example.org', N'system@example.org', N'Dispatch marker', N'Body', SYSUTCDATETIME());
            UPDATE [asap].[EmailOutbox]
            SET [SendingStartedUtc] = DATEADD(minute, -3, SYSUTCDATETIME()),
                [LeaseId] = @leaseId,
                [LeaseExpiresUtc] = DATEADD(minute, -2, SYSUTCDATETIME())
            WHERE [Id] = @markerId;
            SET IDENTITY_INSERT [asap].[EmailOutbox] OFF;
            """,
            ("@id", largeId), ("@markerId", dispatchedMarkerId), ("@leaseId", markerLeaseId));

        async Task<(string Status, int Attempts, string? ErrorCode, string? ProviderMessageId,
            DateTime? SendingStartedUtc, Guid? LeaseId, DateTime? LeaseExpiresUtc, DateTime? NextAttemptUtc,
            byte[] RowVersion, int EventCount)> ReadDispatchedMarkerAsync()
        {
            await using var connection = new SqlConnection(databaseConnectionString);
            await connection.OpenAsync();
            await using var command = new SqlCommand("""
                SELECT [Status], [AttemptCount], [LastErrorCode], [ProviderMessageId], [SendingStartedUtc],
                       [LeaseId], [LeaseExpiresUtc], [NextAttemptUtc], [RowVersion],
                       (SELECT COUNT(*) FROM [asap].[EmailDeliveryEvent] WHERE [EmailOutboxId] = outbox.[Id])
                FROM [asap].[EmailOutbox] AS outbox WHERE outbox.[Id] = @id;
                """, connection);
            command.Parameters.Add("@id", SqlDbType.BigInt).Value = dispatchedMarkerId;
            await using var reader = await command.ExecuteReaderAsync();
            Assert.IsTrue(await reader.ReadAsync());
            return (
                reader.GetString(0),
                reader.GetInt32(1),
                reader.IsDBNull(2) ? null : reader.GetString(2),
                reader.IsDBNull(3) ? null : reader.GetString(3),
                reader.IsDBNull(4) ? null : reader.GetDateTime(4),
                reader.IsDBNull(5) ? null : reader.GetGuid(5),
                reader.IsDBNull(6) ? null : reader.GetDateTime(6),
                reader.IsDBNull(7) ? null : reader.GetDateTime(7),
                (byte[])reader.GetValue(8),
                reader.GetInt32(9));
        }

        try
        {
            using var list = await client.GetAsync("/api/asap/staff/email-operations?organizationId=1&status=failed");
            Assert.AreEqual(HttpStatusCode.OK, list.StatusCode);
            using var listJson = JsonDocument.Parse(await list.Content.ReadAsStringAsync());
            var item = listJson.RootElement.GetProperty("items").EnumerateArray()
                .Single(row => row.GetProperty("id").GetString() == exactId);
            Assert.AreEqual(JsonValueKind.String, item.GetProperty("id").ValueKind);
            Assert.IsTrue(item.GetProperty("canRetry").GetBoolean(),
                "mail_not_configured with no provider, sending, lease, expiry, or due marker is certified safe to retry");

            var dispatchedMarker = listJson.RootElement.GetProperty("items").EnumerateArray()
                .Single(row => row.GetProperty("id").GetString() == exactDispatchedMarkerId);
            Assert.AreEqual(JsonValueKind.String, dispatchedMarker.GetProperty("id").ValueKind);
            Assert.IsFalse(dispatchedMarker.GetProperty("canRetry").GetBoolean(),
                "the same error code cannot erase persisted evidence that dispatch started");

            var version = item.GetProperty("version").GetString();
            using var retry = await client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/{exactId}/retry", new { version });
            Assert.AreEqual(HttpStatusCode.Accepted, retry.StatusCode);
            using var retryJson = JsonDocument.Parse(await retry.Content.ReadAsStringAsync());
            var returnedId = retryJson.RootElement.GetProperty("data").GetProperty("id");
            Assert.AreEqual(JsonValueKind.String, returnedId.ValueKind);
            Assert.AreEqual(exactId, returnedId.GetString());

            var beforeRejectedRetry = await ReadDispatchedMarkerAsync();
            using var rejectedRetry = await client.PostAsJsonAsync(
                $"/api/asap/staff/email-operations/{exactDispatchedMarkerId}/retry",
                new { version = dispatchedMarker.GetProperty("version").GetString() });
            Assert.AreEqual(HttpStatusCode.Conflict, rejectedRetry.StatusCode);
            using var rejectedRetryJson = JsonDocument.Parse(await rejectedRetry.Content.ReadAsStringAsync());
            Assert.AreEqual("email_not_retryable", rejectedRetryJson.RootElement.GetProperty("code").GetString());
            var afterRejectedRetry = await ReadDispatchedMarkerAsync();
            Assert.AreEqual(beforeRejectedRetry.Status, afterRejectedRetry.Status);
            Assert.AreEqual(beforeRejectedRetry.Attempts, afterRejectedRetry.Attempts);
            Assert.AreEqual(beforeRejectedRetry.ErrorCode, afterRejectedRetry.ErrorCode);
            Assert.AreEqual(beforeRejectedRetry.ProviderMessageId, afterRejectedRetry.ProviderMessageId);
            Assert.AreEqual(beforeRejectedRetry.SendingStartedUtc, afterRejectedRetry.SendingStartedUtc);
            Assert.AreEqual(beforeRejectedRetry.LeaseId, afterRejectedRetry.LeaseId);
            Assert.AreEqual(beforeRejectedRetry.LeaseExpiresUtc, afterRejectedRetry.LeaseExpiresUtc);
            Assert.AreEqual(beforeRejectedRetry.NextAttemptUtc, afterRejectedRetry.NextAttemptUtc);
            Assert.AreEqual(beforeRejectedRetry.EventCount, afterRejectedRetry.EventCount);
            CollectionAssert.AreEqual(beforeRejectedRetry.RowVersion, afterRejectedRetry.RowVersion);
        }
        finally
        {
            await ExecuteNonQueryAsync(
                "DELETE FROM [asap].[EmailDeliveryEvent] WHERE [EmailOutboxId] IN (SELECT [Id] FROM [asap].[EmailOutbox] WHERE [Id] IN (@id, @markerId)); DELETE FROM [asap].[EmailOutbox] WHERE [Id] IN (@id, @markerId); DBCC CHECKIDENT ('asap.EmailOutbox', RESEED);",
                ("@id", largeId), ("@markerId", dispatchedMarkerId));
        }
    }

    [TestMethod]
    public async Task HangfireStoresExactlySevenSchedulesWithConfiguredBusinessTimezone()
    {
        var worker = ActivatorUtilities.CreateInstance<HangfireWorkerHostedService>(factory!.Services);
        await worker.StartAsync(CancellationToken.None);
        try
        {
            var storage = factory.Services.GetRequiredService<JobStorage>();
            using var connection = storage.GetConnection();
            var ids = connection.GetAllItemsFromSet("recurring-jobs");
            Assert.HasCount(7, ids);
            var expected = TestConfigurationFactory.Create().Hangfire.Schedules!;
            var expectedTimeZone = TimeZoneInfo.FindSystemTimeZoneById(
                TestConfigurationFactory.Create().Application.BusinessTimeZone!).Id;
            var expectedIds = new Dictionary<string, string>
            {
                ["asap-workflow-processing"] = "WorkflowProcessing",
                ["asap-identifier-processing"] = "IdentifierProcessing",
                ["asap-organization-refresh"] = "OrganizationRefresh",
                ["asap-weekly-staff-summary"] = "WeeklyStaffSummary",
                ["asap-email-outbox-sweep"] = "EmailOutboxSweep",
                ["asap-patron-session-cleanup"] = "PatronSessionCleanup",
                ["asap-email-payload-cleanup"] = "EmailPayloadCleanup"
            };
            var expectedJobs = new Dictionary<string, (Type Type, string Method, string Queue)>
            {
                ["asap-workflow-processing"] = (typeof(BackgroundWorkflowJobs), nameof(BackgroundWorkflowJobs.ProcessWorkflowAsync), "asap-workflow"),
                ["asap-identifier-processing"] = (typeof(BackgroundWorkflowJobs), nameof(BackgroundWorkflowJobs.ProcessIdentifierAsync), "asap-identifier"),
                ["asap-organization-refresh"] = (typeof(BackgroundWorkflowJobs), nameof(BackgroundWorkflowJobs.RefreshOrganizationsAsync), "asap-admin"),
                ["asap-weekly-staff-summary"] = (typeof(BackgroundWorkflowJobs), nameof(BackgroundWorkflowJobs.SendWeeklyStaffSummaryAsync), "asap-admin"),
                ["asap-email-outbox-sweep"] = (typeof(EmailOutboxJobs), nameof(EmailOutboxJobs.SweepAsync), "asap-email"),
                ["asap-patron-session-cleanup"] = (typeof(BackgroundWorkflowJobs), nameof(BackgroundWorkflowJobs.CleanupSessionsAsync), "asap-admin"),
                ["asap-email-payload-cleanup"] = (typeof(BackgroundWorkflowJobs), nameof(BackgroundWorkflowJobs.CleanupEmailPayloadsAsync), "asap-admin")
            };
            foreach (var id in ids)
            {
                var fields = connection.GetAllEntriesFromHash($"recurring-job:{id}");
                Assert.IsTrue(expectedIds.TryGetValue(id, out var key));
                Assert.AreEqual(expected[key], fields["Cron"]);
                Assert.AreEqual(expectedTimeZone, fields["TimeZoneId"]);
                Assert.IsTrue(expectedJobs.TryGetValue(id, out var expectedJob));
                var storedRecurringJob = Hangfire.Storage.InvocationData.DeserializePayload(fields["Job"]).DeserializeJob();
                Assert.AreEqual(expectedJob.Type, storedRecurringJob.Type);
                Assert.AreEqual(expectedJob.Method, storedRecurringJob.Method.Name);
                if (id == "asap-weekly-staff-summary")
                {
                    Assert.IsNull(storedRecurringJob.Args[0], "Scheduled summaries retain ordinary period deduplication.");
                    Assert.IsNull(storedRecurringJob.Args[1], "Scheduled summaries retain their normal aggregate scope.");
                }
                // Hangfire 1.8.25 keeps the RecurringJobOptions queue in the hash,
                // while the explicit AddOrUpdate queue is serialized with the invocation.
                Assert.AreEqual(expectedJob.Queue, storedRecurringJob.Queue);
            }
        }
        finally
        {
            await worker.StopAsync(CancellationToken.None);
            worker.Dispose();
        }
    }

    [TestMethod]
    public async Task SessionCleanupRemovesExpiredAndOldRevokedSessionsButRetainsActiveAndRecentlyRevoked()
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var now = timeProvider!.GetUtcNow().UtcDateTime;
        var marker = Guid.NewGuid().ToString("N");
        var sessionIds = new List<long>();
        await using (var seed = await contextFactory.CreateDbContextAsync())
        {
            var sessions = new[]
            {
                new PatronSession
                {
                    TokenHash = RandomNumberGenerator.GetBytes(32), Barcode = $"2000000000{marker[..10]}",
                    EffectiveOrganizationId = 2, CreatedUtc = now.AddHours(-2), ExpiresUtc = now.AddHours(-1)
                },
                new PatronSession
                {
                    TokenHash = RandomNumberGenerator.GetBytes(32), Barcode = $"2000000001{marker[..10]}",
                    EffectiveOrganizationId = 2, CreatedUtc = now.AddDays(-3), ExpiresUtc = now.AddDays(1),
                    RevokedUtc = now.AddDays(-2)
                },
                new PatronSession
                {
                    TokenHash = RandomNumberGenerator.GetBytes(32), Barcode = $"2000000002{marker[..10]}",
                    EffectiveOrganizationId = 2, CreatedUtc = now.AddDays(-1), ExpiresUtc = now.AddDays(1),
                    RevokedUtc = now.AddHours(-12)
                },
                new PatronSession
                {
                    TokenHash = RandomNumberGenerator.GetBytes(32), Barcode = $"2000000003{marker[..10]}",
                    EffectiveOrganizationId = 2, CreatedUtc = now.AddHours(-1), ExpiresUtc = now.AddHours(1)
                }
            };
            seed.PatronSessions.AddRange(sessions);
            await seed.SaveChangesAsync();
            sessionIds.AddRange(sessions.Select(item => item.Id));
        }

        var worker = factory.Services.GetRequiredService<WorkflowProcessingService>();
        Assert.AreEqual(2, await worker.CleanupSessionsAsync());

        await using var verify = await contextFactory.CreateDbContextAsync();
        var remaining = await verify.PatronSessions
            .Where(item => sessionIds.Contains(item.Id))
            .ToListAsync();
        Assert.HasCount(2, remaining);
        Assert.IsTrue(remaining.Any(item => item.ExpiresUtc > now && item.RevokedUtc is null));
        Assert.IsTrue(remaining.Any(item => item.RevokedUtc.HasValue && item.RevokedUtc > now.AddDays(-1)));
        verify.PatronSessions.RemoveRange(remaining);
        await verify.SaveChangesAsync();
    }

    [TestMethod]
    public async Task EmailPayloadCleanupPurgesOnlyOldTerminalPayloadsAcrossInactiveLibraries()
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var now = timeProvider!.GetUtcNow().UtcDateTime;
        var prefix = $"slice5-payload-cleanup:{Guid.NewGuid():N}";
        var old = now.AddDays(-100);
        var recent = now.AddDays(-30);
        await using (var seed = await contextFactory.CreateDbContextAsync())
        {
            var organization = await seed.Organizations.SingleAsync(item => item.Id == 2);
            var wasActive = organization.IsActive;
            organization.IsActive = false;
            seed.EmailOutbox.AddRange(
                NewCleanupOutbox(prefix, "pending", old),
                NewCleanupOutbox(prefix, "sending", old, sending: true),
                NewCleanupOutbox(prefix, "failed", old, errorCode: "provider_failed"),
                NewCleanupOutbox(prefix, "sent-old", old, status: "sent", sentUtc: old),
                NewCleanupOutbox(prefix, "suppressed-old", old, status: "suppressed", suppressedUtc: old,
                    suppressionReason: "mail_not_configured"),
                NewCleanupOutbox(prefix, "sent-recent", recent, status: "sent", sentUtc: recent),
                NewCleanupOutbox(prefix, "suppressed-recent", recent, status: "suppressed", suppressedUtc: recent,
                    suppressionReason: "test_terminal"));
            await seed.SaveChangesAsync();
            organization.IsActive = wasActive;
            await seed.SaveChangesAsync();
        }

        var worker = factory.Services.GetRequiredService<WorkflowProcessingService>();
        Assert.AreEqual(2, await worker.CleanupEmailPayloadsAsync());

        await using var verify = await contextFactory.CreateDbContextAsync();
        var rows = await verify.EmailOutbox
            .Where(item => item.BusinessKey != null && item.BusinessKey.StartsWith(prefix))
            .ToListAsync();
        try
        {
            Assert.HasCount(7, rows);
            foreach (var row in rows.Where(item => item.Status is "pending" or "sending" or "failed" ||
                                                    rowIsRecentTerminal(item, recent)))
            {
                Assert.AreEqual("Subject", row.Subject);
                Assert.AreEqual("Body", row.BodyText);
                Assert.AreEqual("<p>Body</p>", row.BodyHtml);
            }

            foreach (var row in rows.Where(item =>
                         item.Status == "sent" && item.SentUtc < now.AddDays(-90) ||
                         item.Status == "suppressed" && item.SuppressedUtc < now.AddDays(-90)))
            {
                Assert.IsNull(row.Subject);
                Assert.IsNull(row.BodyText);
                Assert.IsNull(row.BodyHtml);
            }

            var suppressed = rows.Single(item => item.Status == "suppressed" && item.SuppressionReason == "mail_not_configured");
            Assert.AreEqual("mail_not_configured", suppressed.SuppressionReason);
        }
        finally
        {
            verify.EmailOutbox.RemoveRange(rows);
            await verify.SaveChangesAsync();
        }

        static bool rowIsRecentTerminal(EmailOutbox row, DateTime recentCutoff) =>
            row.Status is "sent" or "suppressed" &&
            (row.SentUtc ?? row.SuppressedUtc) >= recentCutoff;
    }

    private static EmailOutbox NewCleanupOutbox(
        string prefix,
        string key,
        DateTime createdUtc,
        string status = "pending",
        bool sending = false,
        string? errorCode = null,
        DateTime? sentUtc = null,
        DateTime? suppressedUtc = null,
        string? suppressionReason = null) => new()
        {
            OrganizationId = 2,
            BusinessKey = $"{prefix}:{key}",
            DeliveryClass = "operational_test",
            ToAddress = "cleanup@example.org",
            FromAddress = "system@example.org",
            Subject = "Subject",
            BodyText = "Body",
            BodyHtml = "<p>Body</p>",
            Status = sending ? "sending" : status,
            AttemptCount = sending ? 1 : 0,
            SendingStartedUtc = sending ? createdUtc : null,
            LeaseId = sending ? Guid.NewGuid() : null,
            LeaseExpiresUtc = sending ? createdUtc.AddMinutes(2) : null,
            LastErrorCode = errorCode,
            SentUtc = sentUtc,
            SuppressedUtc = suppressedUtc,
            SuppressionReason = suppressionReason,
            CreatedUtc = createdUtc
        };

    private async Task DeactivateCorrectiveStaffAsync(long staffId)
    {
        await using var context = await factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>()
            .CreateDbContextAsync();
        var row = await context.StaffUsers.SingleOrDefaultAsync(item => item.Id == staffId);
        if (row is null || !row.IsActive) return;
        row.IsActive = false;
        await context.SaveChangesAsync();
    }
}
