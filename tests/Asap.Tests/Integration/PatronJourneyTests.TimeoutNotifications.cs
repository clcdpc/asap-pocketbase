using Asap.Web.Features.Email;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Jobs;
using Asap.Web.Infrastructure.Security;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    private const int TimeoutNotificationLibrary = 99280;
    private const string TimeoutTemplateKey = "rejection:timeout-notification-fixture";

    [TestMethod]
    [DataRow("recent", null)]
    [DataRow("disabled", null)]
    [DataRow("email_disabled", null)]
    [DataRow("missing_recipient", "mail_not_configured")]
    [DataRow("invalid_recipient", "recipient_invalid")]
    [DataRow("invalid_sender", "sender_invalid")]
    [DataRow("blocked_domain", "recipient_domain_not_allowed")]
    [DataRow("eligible", null)]
    public Task TimeoutOutageOnlyStopsWorkThatNeedsTransport(string scenario, string? suppressionReason) =>
        WithTimeoutSuggestionAsync(async (db, settings, suggestion) =>
        {
            var old = suggestion.CreatedUtc;
            var hold = NewRequest(TimeoutNotificationLibrary, "overdue-hold", "pending_hold", old, old);
            hold.MaterialFormatId = suggestion.MaterialFormatId;
            db.TitleRequests.Add(hold);
            if (scenario == "recent")
            {
                suggestion.CreatedUtc = timeProvider!.GetUtcNow().UtcDateTime;
                suggestion.UpdatedUtc = suggestion.CreatedUtc;
            }
            if (scenario == "missing_recipient")
            {
                suggestion.Email = null;
            }
            if (scenario == "blocked_domain")
            {
                suggestion.Email = "reader@blocked.example";
            }
            if (scenario == "invalid_recipient")
            {
                suggestion.Email = "reader@@example.org";
            }
            if (scenario == "invalid_sender")
            {
                var email = await db.EmailSettings.SingleAsync(item => item.OrganizationId == TimeoutNotificationLibrary);
                email.FromAddress = "library@@example.org";
            }
            settings.OutstandingTimeoutEnabled = scenario != "disabled";
            settings.OutstandingTimeoutSendEmail = scenario != "email_disabled";
            await db.SaveChangesAsync();

            var sender = new TimeoutReadinessProbe(_ => throw new TaskCanceledException("Fixture transport timeout."));
            var policy = new RecipientDomainPolicy(TestConfigurationFactory.Create(
                isNonProduction: scenario == "blocked_domain", allowedDomains: ["example.org"]));
            var service = ActivatorUtilities.CreateInstance<WorkflowProcessingService>(factory!.Services, sender, policy);
            var result = await service.ProcessWorkflowAsync(TimeoutNotificationLibrary);
            var failed = scenario == "eligible";
            Assert.AreEqual(failed ? "operational_failure" : "completed", result.Code);
            Assert.AreEqual(failed ? 1 : 0, sender.Calls);
            await db.Entry(suggestion).ReloadAsync();
            await db.Entry(hold).ReloadAsync();
            var closed = scenario == "email_disabled" || suppressionReason is not null;
            Assert.AreEqual(closed ? "closed" : "suggestion", suggestion.Status);
            Assert.AreEqual(failed ? "pending_hold" : "closed", hold.Status);
            Assert.AreEqual(closed ? 1 : 0, await db.TitleRequestEvents.CountAsync(item =>
                item.TitleRequestId == suggestion.Id && item.EventType == "timeout_closed"));
            var progress = await db.QueueProgress.AsNoTracking().SingleAsync(item =>
                item.ScopeOrganizationId == TimeoutNotificationLibrary && item.QueueName == QueueNames.OutstandingTimeout);
            Assert.AreEqual(suggestion.Id, progress.LastOutcomeItemId);
            Assert.AreEqual(failed ? "operational_failure" : "cycle_complete", progress.LastOutcomeCode);
            if (!failed)
            {
                var holdProgress = await db.QueueProgress.AsNoTracking().SingleAsync(item =>
                    item.ScopeOrganizationId == TimeoutNotificationLibrary && item.QueueName == QueueNames.PendingHoldTimeout);
                Assert.AreEqual(hold.Id, holdProgress.LastOutcomeItemId);
                Assert.AreEqual("cycle_complete", holdProgress.LastOutcomeCode);
            }
            var mail = await db.EmailOutbox.SingleOrDefaultAsync(item => item.OrganizationId == TimeoutNotificationLibrary);
            if (suppressionReason is not null)
            {
                Assert.IsNotNull(mail);
                Assert.AreEqual("suppressed", mail.Status);
                Assert.AreEqual(suppressionReason, mail.SuppressionReason);
                await AssertRequestMailEvidenceAsync(mail, suggestion.Id, "timeout");
            }
            else
            {
                Assert.IsNull(mail);
            }
        });

    [TestMethod]
    public Task TimeoutEnabledForEmailDuringRequestLockWaitRequiresRealReadiness() =>
        WithTimeoutSuggestionAsync(async (db, settings, suggestion) =>
        {
            settings.OutstandingTimeoutSendEmail = false;
            await db.SaveChangesAsync();
            var sender = new TimeoutReadinessProbe(_ => throw new EmailOperationalException("Fixture outage."));
            var service = ActivatorUtilities.CreateInstance<WorkflowProcessingService>(factory!.Services, sender);
            await using var transaction = await db.Database.BeginTransactionAsync();
            await db.TitleRequests.FromSqlInterpolated(
                $"SELECT * FROM [asap].[TitleRequest] WITH (UPDLOCK,HOLDLOCK) WHERE [Id] = {suggestion.Id}")
                .AsNoTracking().SingleAsync();
            var sessionId = await db.Database.SqlQuery<short>($"SELECT @@SPID AS [Value]").SingleAsync();
            var run = service.ProcessWorkflowAsync(TimeoutNotificationLibrary);
            WorkflowRunResult result;
            try
            {
                await WaitForBlockedSessionAsync(sessionId);
                settings.OutstandingTimeoutSendEmail = true;
                await db.SaveChangesAsync();
            }
            finally
            {
                await transaction.CommitAsync();
                result = await run;
            }
            Assert.AreEqual("operational_failure", result.Code);
            Assert.AreEqual(1, sender.Calls);
            await db.Entry(suggestion).ReloadAsync();
            Assert.AreEqual("suggestion", suggestion.Status);
            Assert.IsFalse(await db.EmailOutbox.AnyAsync(item => item.TitleRequestId == suggestion.Id));
        });

    [TestMethod]
    [DataRow("settings")]
    [DataRow("request")]
    public Task TimeoutRechecksEligibilityAfterReadinessAndRevisitsSkippedSuggestion(string change) =>
        WithTimeoutSuggestionAsync(async (db, settings, suggestion) =>
        {
            var sender = new TimeoutReadinessProbe(async token =>
            {
                if (change == "request")
                {
                    suggestion.Title = "Edited during readiness";
                }
                else
                {
                    settings.OutstandingTimeoutEnabled = false;
                }
                await db.SaveChangesAsync(token);
            });
            var service = ActivatorUtilities.CreateInstance<WorkflowProcessingService>(factory!.Services, sender);
            Assert.AreEqual("completed", (await service.ProcessWorkflowAsync(TimeoutNotificationLibrary)).Code);
            Assert.AreEqual(1, sender.Calls);
            await db.Entry(suggestion).ReloadAsync();
            Assert.AreEqual("suggestion", suggestion.Status);
            Assert.IsFalse(await db.EmailOutbox.AnyAsync(item => item.TitleRequestId == suggestion.Id));
            Assert.IsFalse(await db.TitleRequestEvents.AnyAsync(item => item.TitleRequestId == suggestion.Id));

            settings.OutstandingTimeoutEnabled = true;
            await db.SaveChangesAsync();
            var next = factory.Services.GetRequiredService<WorkflowProcessingService>();
            Assert.AreEqual("completed", (await next.ProcessWorkflowAsync(TimeoutNotificationLibrary)).Code);
            await db.Entry(suggestion).ReloadAsync();
            Assert.AreEqual("closed", suggestion.Status);
            var mail = await db.EmailOutbox.SingleAsync(item => item.TitleRequestId == suggestion.Id);
            Assert.AreEqual("pending", mail.Status);
            await AssertRequestMailEvidenceAsync(mail, suggestion.Id, "timeout");
        });

    [TestMethod]
    public async Task MissingTimeoutTemplateReferenceIsUnavailable()
    {
        // The workflow foreign key prevents storing a dangling ID in an outbox journey.
        await using var db = await factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync();
        Assert.IsNull(await EffectiveRejectionTemplate.LoadUsableAsync(db, -1, TimeoutNotificationLibrary, CancellationToken.None));
    }

    [TestMethod]
    [DataRow("system", "System subject", "System body")]
    [DataRow("override", "Library subject", "Library body")]
    [DataRow("override_id", "System subject", "Library body")]
    [DataRow("blank_body_override", "Library subject", "System body")]
    [DataRow("hidden", null, null)]
    [DataRow("foreign", null, null)]
    [DataRow("wrong_kind", null, null)]
    public Task TimeoutOutboxUsesOwningLibraryRejectionTemplate(string selection, string? subject, string? body) =>
        WithTimeoutSuggestionAsync(async (db, settings, suggestion) =>
        {
            var source = new EmailTemplate
            {
                OrganizationId = selection == "foreign" ? 2 : LibraryScope.SystemOrganizationId,
                IsCustom = selection == "foreign",
                TemplateKey = selection == "wrong_kind" ? "other:timeout-notification-fixture" : TimeoutTemplateKey,
                SubjectTemplate = "System subject {{title}}",
                BodyTemplate = "  System body {{title}}\r\n"
            };
            db.EmailTemplates.Add(source);
            await db.SaveChangesAsync();
            settings.OutstandingTimeoutRejectionTemplateId = source.Id;
            if (selection is "override" or "override_id" or "blank_body_override" or "hidden")
            {
                var library = new EmailTemplate
                {
                    OrganizationId = TimeoutNotificationLibrary, SourceTemplateId = source.Id, TemplateKey = TimeoutTemplateKey,
                    SubjectTemplate = selection == "override_id" ? null : "Library subject {{title}}",
                    BodyTemplate = selection == "blank_body_override" ? " \t " : "  Library body {{title}}\r\n",
                    IsHidden = selection == "hidden"
                };
                db.EmailTemplates.Add(library);
                await db.SaveChangesAsync();
                if (selection == "override_id")
                {
                    settings.OutstandingTimeoutRejectionTemplateId = library.Id;
                }
            }
            await db.SaveChangesAsync();
            var service = factory!.Services.GetRequiredService<WorkflowProcessingService>();
            Assert.AreEqual("completed", (await service.ProcessWorkflowAsync(TimeoutNotificationLibrary)).Code);
            await db.Entry(suggestion).ReloadAsync();
            Assert.AreEqual("closed", suggestion.Status);
            Assert.AreEqual("rejected", suggestion.CloseReason);
            Assert.AreEqual(1, await db.TitleRequestEvents.CountAsync(item =>
                item.TitleRequestId == suggestion.Id && item.EventType == "timeout_closed"));
            var mail = await db.EmailOutbox.SingleAsync(item => item.TitleRequestId == suggestion.Id);
            Assert.AreEqual("pending", mail.Status);
            Assert.AreEqual($"{subject ?? "Suggestion update:"} {suggestion.Title}", mail.Subject);
            Assert.AreEqual(body is null
                ? $"The review period has ended. Your suggestion was closed without being selected for purchase.\n\nTitle: {suggestion.Title}"
                : $"  {body} {suggestion.Title}\r\n", mail.BodyText);
            await AssertRequestMailEvidenceAsync(mail, suggestion.Id, "timeout");
        });

    private async Task WithTimeoutSuggestionAsync(Func<AsapDbContext, WorkflowSettings, TitleRequest, Task> check)
    {
        var contexts = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await UpsertTestOrganizationAsync(TimeoutNotificationLibrary, "Timeout notification library", "TNL");
        await using var db = await contexts.CreateDbContextAsync();
        var settings = new WorkflowSettings
        {
            OrganizationId = TimeoutNotificationLibrary,
            OutstandingTimeoutEnabled = true, OutstandingTimeoutDays = 1, OutstandingTimeoutSendEmail = true,
            PendingHoldTimeoutEnabled = true, PendingHoldTimeoutDays = 1
        };
        var old = timeProvider!.GetUtcNow().UtcDateTime.AddDays(-5);
        var suggestion = NewRequest(TimeoutNotificationLibrary, "timeout-suggestion-fixture", "suggestion", old, old);
        suggestion.Email = "reader@example.org";
        suggestion.MaterialFormatId = await db.MaterialFormats.Where(item => item.Code == "book").Select(item => item.Id).SingleAsync();
        try
        {
            db.AddRange(settings, suggestion, new EmailSettings { OrganizationId = TimeoutNotificationLibrary, FromAddress = "library@example.org" });
            await db.SaveChangesAsync();
            await check(db, settings, suggestion);
        }
        finally
        {
            await DeleteOwnedEmailFixtureAsync(db, db.EmailOutbox.Where(item => item.OrganizationId == TimeoutNotificationLibrary));
            var ids = await db.TitleRequests.Where(item => item.LibraryOrganizationId == TimeoutNotificationLibrary)
                .Select(item => item.Id).ToListAsync();
            await DeleteRequestIdsAsync(contexts, ids);
            await db.QueueProgress.Where(item => item.ScopeOrganizationId == TimeoutNotificationLibrary).ExecuteDeleteAsync();
            await db.WorkflowSettings.Where(item => item.OrganizationId == TimeoutNotificationLibrary).ExecuteDeleteAsync();
            await db.EmailSettings.Where(item => item.OrganizationId == TimeoutNotificationLibrary).ExecuteDeleteAsync();
            await db.EmailTemplates.Where(item => item.OrganizationId == TimeoutNotificationLibrary).ExecuteDeleteAsync();
            await db.EmailTemplates.Where(item => item.TemplateKey == TimeoutTemplateKey ||
                item.TemplateKey == "other:timeout-notification-fixture").ExecuteDeleteAsync();
            await db.Organizations.Where(item => item.Id == TimeoutNotificationLibrary).ExecuteDeleteAsync();
        }
    }

    private sealed class TimeoutReadinessProbe(Func<CancellationToken, Task> onCheck) : IEmailSender
    {
        public int Calls { get; private set; }

        public async Task<EmailTransportReadiness> CheckReadinessAsync(int organizationId, CancellationToken cancellationToken)
        {
            Assert.AreEqual(TimeoutNotificationLibrary, organizationId);
            Calls++;
            await onCheck(cancellationToken);
            return EmailTransportReadiness.Configured;
        }

        public Task<EmailSendResult> SendAsync(EmailEnvelope envelope, CancellationToken cancellationToken) =>
            throw new AssertFailedException("Timeout processing must queue delivery.");
    }
}
