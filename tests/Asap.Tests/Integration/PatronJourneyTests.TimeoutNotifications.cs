using System.Net.Http.Json;
using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Jobs;
using Asap.Web.Infrastructure.Security;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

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
    public async Task MissingTimeoutTemplateReferenceUsesRejected()
    {
        // The workflow foreign key prevents storing a dangling ID in an outbox journey.
        await using var db = await factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync();
        var (selected, fallback) = await EffectiveRejectionTemplate.LoadForTimeoutAsync(db, -1, TimeoutNotificationLibrary, CancellationToken.None);
        Assert.IsNull(selected);
        var expected = await db.EmailTemplates.SingleAsync(item => item.OrganizationId == 1 && item.TemplateKey == "rejected");
        Assert.AreEqual(expected.Id, fallback?.ReferenceId);
        Assert.AreEqual(expected.SubjectTemplate, fallback?.Subject);
        Assert.AreEqual(expected.BodyTemplate, fallback?.Body);
    }

    [TestMethod]
    [DataRow("system", "System subject", "System body")]
    [DataRow("override", "Library subject", "Library body")]
    [DataRow("override_id", "System subject", "Library body")]
    [DataRow("blank_body_override", "Library subject", "System body")]
    [DataRow("hidden", "Default subject", "Default body")]
    [DataRow("foreign", "Library fallback", "Default body")]
    [DataRow("wrong_kind", "Default subject", "Default body")]
    [DataRow("empty_render", "Default subject", "Default body")]
    [DataRow("control_subject", "Default subject", "Default body")]
    [DataRow("inherited_escaped_body", "Default subject", "Default body")]
    [DataRow("inherited_hidden", "Library fallback", "Default body")]
    [DataRow("blank", "Default subject", "Default body")]
    [DataRow("library_blank", "Library fallback", "Default body")]
    [DataRow("inherited", "System subject", "System body")]
    [DataRow("opt_out", null, null)]
    [DataRow("opt_out_fallback", null, null)]
    public Task TimeoutOutboxUsesOwningLibraryRejectionTemplate(string selection, string? subject, string? body) =>
        WithTimeoutSuggestionAsync(async (db, settings, suggestion) =>
        {
            var source = new EmailTemplate
            {
                OrganizationId = selection == "foreign" ? 2 : LibraryScope.SystemOrganizationId,
                IsCustom = selection == "foreign",
                TemplateKey = selection == "wrong_kind" ? "other:timeout-notification-fixture" : TimeoutTemplateKey,
                SubjectTemplate = selection == "control_subject" ? "\u001b \u009f" : "System subject {{title}}",
                BodyTemplate = selection == "empty_render" ? "{{firstName}}" : "  System body {{title}}\r\n"
            };
            db.EmailTemplates.Add(source);
            await db.SaveChangesAsync();
            var system = await db.WorkflowSettings.SingleAsync(item => item.OrganizationId == 1);
            system.OutstandingTimeoutSendEmail = true;
            settings.OutstandingTimeoutSendEmail = selection.StartsWith("opt_out", StringComparison.Ordinal) ? false : null;
            system.OutstandingTimeoutRejectionTemplateId = selection is "inherited" or "inherited_hidden" or "inherited_escaped_body"
                ? source.Id : null;
            settings.OutstandingTimeoutRejectionTemplateId = selection is "blank" or "library_blank" or "opt_out_fallback" ||
                system.OutstandingTimeoutRejectionTemplateId.HasValue ? null : source.Id;
            var rejected = await db.EmailTemplates.SingleAsync(item => item.OrganizationId == 1 && item.TemplateKey == "rejected");
            rejected.SubjectTemplate = "Default subject {{title}}";
            rejected.BodyTemplate = "  Default body {{title}}\r\n";
            if (selection is "foreign" or "inherited_hidden" or "library_blank")
            {
                db.EmailTemplates.Add(new EmailTemplate
                {
                    OrganizationId = TimeoutNotificationLibrary, SourceTemplateId = rejected.Id, TemplateKey = "rejected",
                    SubjectTemplate = "Library fallback {{title}}"
                });
            }
            if (selection is "override" or "override_id" or "blank_body_override" or "hidden" or
                "inherited_hidden" or "inherited_escaped_body")
            {
                var library = new EmailTemplate
                {
                    OrganizationId = TimeoutNotificationLibrary, SourceTemplateId = source.Id, TemplateKey = TimeoutTemplateKey,
                    SubjectTemplate = selection == "override_id" ? null : "Library subject {{title}}",
                    BodyTemplate = selection switch
                    {
                        "blank_body_override" => " \t ",
                        "inherited_escaped_body" => "\\n",
                        _ => "  Library body {{title}}\r\n"
                    },
                    IsHidden = selection is "hidden" or "inherited_hidden"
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
            Assert.AreEqual("completed", (await service.ProcessWorkflowAsync(TimeoutNotificationLibrary)).Code);
            await db.Entry(suggestion).ReloadAsync();
            Assert.AreEqual("closed", suggestion.Status);
            Assert.AreEqual("rejected", suggestion.CloseReason);
            Assert.AreEqual(1, await db.TitleRequestEvents.CountAsync(item =>
                item.TitleRequestId == suggestion.Id && item.EventType == "timeout_closed"));
            var mail = await db.EmailOutbox.SingleOrDefaultAsync(item => item.TitleRequestId == suggestion.Id);
            if (subject is null)
            {
                Assert.IsNull(mail);
                return;
            }
            Assert.IsNotNull(mail);
            Assert.AreEqual("pending", mail.Status);
            Assert.AreEqual($"{subject} {suggestion.Title}", mail.Subject);
            Assert.AreEqual($"  {body} {suggestion.Title}\n", mail.BodyText);
            Assert.AreEqual($"  {body} {suggestion.Title}<br>", mail.BodyHtml);
            await AssertRequestMailEvidenceAsync(mail, suggestion.Id, "timeout");
        });

    [TestMethod]
    [DataRow(false, "missing", "template_unavailable")]
    [DataRow(true, "missing", "template_unavailable")]
    [DataRow(false, "system_hidden", "template_hidden")]
    [DataRow(true, "library_hidden", "template_hidden")]
    [DataRow(false, "blank_body", "template_blank")]
    [DataRow(true, "blank_body", "template_blank")]
    [DataRow(false, "escaped_body", "template_blank")]
    [DataRow(true, "control_subject", "template_blank")]
    public Task TimeoutWithoutUsableDefaultClosesWithoutTransport(bool unusable, string scenario, string reason) =>
        WithTimeoutSuggestionAsync(async (db, settings, suggestion) =>
        {
            var rejected = await db.EmailTemplates.SingleAsync(item => item.OrganizationId == 1 && item.TemplateKey == "rejected");
            if (unusable)
            {
                settings.OutstandingTimeoutRejectionTemplateId = await db.EmailTemplates
                    .Where(item => item.OrganizationId == 1 && item.TemplateKey == "purchase_approved")
                    .Select(item => item.Id).SingleAsync();
            }
            switch (scenario)
            {
                case "missing":
                    rejected.TemplateKey = "other:absent-default";
                    break;
                case "system_hidden":
                    rejected.IsHidden = true;
                    break;
                case "library_hidden":
                    db.EmailTemplates.Add(new EmailTemplate
                    {
                        OrganizationId = TimeoutNotificationLibrary, TemplateKey = "rejected",
                        SourceTemplateId = rejected.Id, IsHidden = true
                    });
                    break;
                case "blank_body":
                    rejected.BodyTemplate = " \t ";
                    break;
                case "escaped_body":
                    rejected.BodyTemplate = " \\n\t\\n\u0085";
                    break;
                case "control_subject":
                    db.EmailTemplates.Add(new EmailTemplate
                    {
                        OrganizationId = TimeoutNotificationLibrary, TemplateKey = "rejected",
                        SourceTemplateId = rejected.Id, SubjectTemplate = "\u001b \u009f"
                    });
                    break;
            }
            await db.SaveChangesAsync();
            var sender = new TimeoutReadinessProbe(_ => throw new EmailOperationalException("Fixture outage."));
            var service = ActivatorUtilities.CreateInstance<WorkflowProcessingService>(factory!.Services, sender);
            Assert.AreEqual("completed", (await service.ProcessWorkflowAsync(TimeoutNotificationLibrary)).Code);
            Assert.AreEqual(0, sender.Calls);
            await db.Entry(suggestion).ReloadAsync();
            Assert.AreEqual("closed", suggestion.Status);
            Assert.AreEqual("rejected", suggestion.CloseReason);
            var mail = await db.EmailOutbox.SingleAsync(item => item.TitleRequestId == suggestion.Id);
            Assert.AreEqual("suppressed", mail.Status);
            Assert.AreEqual(reason, mail.SuppressionReason);
            Assert.IsNull(mail.Subject);
            Assert.IsNull(mail.BodyText);
            Assert.IsNull(mail.BodyHtml);
            await AssertRequestMailEvidenceAsync(mail, suggestion.Id, "timeout");
        });

    [TestMethod]
    [DataRow("Writer", "Reader", "Creator: Writer", "Selected")]
    [DataRow(null, "Reader", "For: Reader", "Fallback")]
    [DataRow(null, null, null, null)]
    public Task TimeoutUsesFirstUsableLabeledSubjectOnlyOnce(
        string? author, string? firstName, string? expectedSubject, string? expectedBody) =>
        WithTimeoutSuggestionAsync(async (db, settings, suggestion) =>
        {
            var token = TestContext.CancellationToken;
            var selected = new EmailTemplate
            {
                OrganizationId = TimeoutNotificationLibrary, TemplateKey = TimeoutTemplateKey, IsCustom = true,
                SubjectTemplate = "Creator: {{author}}", BodyTemplate = "Selected"
            };
            var fallback = new EmailTemplate
            {
                OrganizationId = TimeoutNotificationLibrary, TemplateKey = "rejected",
                SourceTemplateId = await db.EmailTemplates.Where(item => item.OrganizationId == 1 && item.TemplateKey == "rejected")
                    .Select(item => item.Id).SingleAsync(token),
                SubjectTemplate = "For: {{firstName}}", BodyTemplate = "Fallback"
            };
            suggestion.Author = author;
            suggestion.NameFirst = firstName;
            db.AddRange(selected, fallback);
            await db.SaveChangesAsync(token);
            settings.OutstandingTimeoutRejectionTemplateId = selected.Id;
            await db.SaveChangesAsync(token);

            var dispatch = new RecordingOutboxDispatcher();
            var sender = new TimeoutReadinessProbe(_ => Task.CompletedTask);
            var service = ActivatorUtilities.CreateInstance<WorkflowProcessingService>(factory!.Services, sender, dispatch);
            Assert.AreEqual("completed", (await service.ProcessWorkflowAsync(TimeoutNotificationLibrary, token)).Code);
            Assert.AreEqual("completed", (await service.ProcessWorkflowAsync(TimeoutNotificationLibrary, token)).Code);

            await db.Entry(suggestion).ReloadAsync(token);
            Assert.AreEqual("closed", suggestion.Status);
            Assert.AreEqual("rejected", suggestion.CloseReason);
            Assert.AreEqual(1, await db.TitleRequestEvents.CountAsync(item =>
                item.TitleRequestId == suggestion.Id && item.EventType == "timeout_closed", token));
            var mail = await db.EmailOutbox.SingleAsync(item => item.TitleRequestId == suggestion.Id, token);
            Assert.AreEqual($"timeout:OutstandingTimeout:{suggestion.Id}", mail.BusinessKey);
            Assert.AreEqual("reader@example.org", mail.ToAddress);
            Assert.AreEqual(expectedSubject, mail.Subject);
            Assert.AreEqual(expectedBody, mail.BodyText);
            Assert.AreEqual(expectedBody, mail.BodyHtml);
            var suppressed = expectedSubject is null;
            Assert.AreEqual(suppressed ? 0 : 1, sender.Calls);
            Assert.AreEqual(suppressed ? 0 : 1, dispatch.EnqueuedIds.Count);
            await AssertSparsePatronMailAsync(mail, dispatch, suppressed ? "template_blank" : null, token);
            await AssertRequestMailEvidenceAsync(mail, suggestion.Id, "timeout");
        });

    [TestMethod]
    [DataRow(false, false)]
    [DataRow(false, true)]
    [DataRow(true, false)]
    [DataRow(true, true)]
    public Task ManualAndTimeoutRejectionsQueueTheSameMessage(bool additional, bool sparse) =>
        WithTimeoutSuggestionAsync(async (db, settings, suggestion) =>
        {
            const string tokens = "{{name}} {{firstName}} {{lastName}} {{title}} by {{author}} {{format}} {{barcode}} " +
                "{{libraryName}} #{{requestId}} {{submissionDate}}";
            var defaultTemplate = await db.EmailTemplates.SingleAsync(item => item.OrganizationId == 1 && item.TemplateKey == "rejected");
            defaultTemplate.IsHidden = additional;
            if (additional)
            {
                var systemChoice = new EmailTemplate
                {
                    OrganizationId = 1, TemplateKey = TimeoutTemplateKey,
                    SubjectTemplate = "System selection", BodyTemplate = "System body"
                };
                db.EmailTemplates.Add(systemChoice);
                await db.SaveChangesAsync();
                var workflow = await db.WorkflowSettings.SingleAsync(item => item.OrganizationId == 1);
                workflow.OutstandingTimeoutRejectionTemplateId = systemChoice.Id;
            }
            var template = new EmailTemplate
            {
                OrganizationId = TimeoutNotificationLibrary, IsCustom = additional,
                TemplateKey = additional ? TimeoutTemplateKey : "rejected",
                SourceTemplateId = additional ? null : defaultTemplate.Id,
                SubjectTemplate = "Subject\r\n" + tokens + " {{patronPortalUrl}}",
                BodyTemplate = "Body <&>\\n" + tokens + "\r\nPortal: {{patronPortalUrl}}\r\nEnd"
            };
            db.EmailTemplates.Add(template);
            var system = await db.SystemSettings.SingleAsync(item => item.OrganizationId == 1);
            system.StaffApplicationUrl = sparse ? null : "https://example.org/staff/";
            var submitted = new DateTime(2025, 5, 2, 1, 30, 0, DateTimeKind.Utc);
            suggestion.NameFirst = "Current";
            suggestion.NameLast = "Patron";
            suggestion.Title = "Title <A> & B";
            suggestion.Author = sparse ? null : "Writer";
            suggestion.PatronOrganizationId = 101;
            suggestion.LibraryNameSnapshot = "Unrelated snapshot";
            suggestion.CreatedUtc = submitted;
            suggestion.PatronIdSnapshot = 991;
            await db.SaveChangesAsync();
            settings.OutstandingTimeoutRejectionTemplateId = additional ? template.Id : null;
            var manual = (TitleRequest)db.Entry(suggestion).CurrentValues.ToObject();
            manual.Id = 0;
            db.TitleRequests.Add(manual);
            await db.SaveChangesAsync();

            var provider = new ActionPatronEmailProvider();
            provider.PatronIds[manual.Barcode] = 991;
            using var scoped = factory!.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
            {
                services.RemoveAll<IPatronProvider>();
                services.AddSingleton<IPatronProvider>(provider);
            }));
            var actor = await ReadConfiguredSuperAdminAsync();
            using var client = scoped.CreateClient();
            AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
            client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
            using var response = await client.PostAsJsonAsync($"/api/asap/staff/title-requests/{manual.Id}/action", new
            {
                version = Convert.ToBase64String(manual.RowVersion), action = "reject",
                rejectionTemplateId = settings.OutstandingTimeoutRejectionTemplateId?.ToString()
            });
            Assert.AreEqual(System.Net.HttpStatusCode.OK, response.StatusCode, await response.Content.ReadAsStringAsync());
            var service = factory!.Services.GetRequiredService<WorkflowProcessingService>();
            Assert.AreEqual("completed", (await service.ProcessWorkflowAsync(TimeoutNotificationLibrary)).Code);
            var expectedTokens = "Current Patron Current Patron Title <A> & B" + (sparse ? "" : " by Writer") +
                " Book timeout-suggestion-fixture Timeout notification library #";
            const string portal = "https://example.org/patron/?libraryOrgId=99280";
            foreach (var request in new[] { manual, suggestion })
            {
                var mail = await db.EmailOutbox.SingleAsync(item => item.TitleRequestId == request.Id);
                Assert.AreEqual("pending", mail.Status);
                Assert.AreEqual(request == manual ? "current-patron@example.org" : suggestion.Email, mail.ToAddress);
                var values = expectedTokens + request.Id + " May 1, 2025";
                Assert.AreEqual("Subject " + values + (sparse ? "" : " " + portal), mail.Subject);
                Assert.AreEqual("Body <&>\n" + values + (sparse ? "" : "\nPortal: " + portal) + "\nEnd", mail.BodyText);
                Assert.AreEqual("Body &lt;&amp;&gt;<br>" + System.Text.Encodings.Web.HtmlEncoder.Default.Encode(values) +
                    (sparse ? "" : $"<br>Portal: <a href=\"{portal}\">{portal}</a>") + "<br>End", mail.BodyHtml);
                await AssertRequestMailEvidenceAsync(mail, request.Id, request == manual ? "rejection" : "timeout");
            }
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
        var system = await db.WorkflowSettings.AsNoTracking().SingleAsync(item => item.OrganizationId == 1);
        var rejected = await db.EmailTemplates.AsNoTracking().SingleAsync(item => item.OrganizationId == 1 && item.TemplateKey == "rejected");
        var systemSettings = await db.SystemSettings.AsNoTracking().SingleAsync(item => item.OrganizationId == 1);
        try
        {
            db.AddRange(settings, suggestion, new EmailSettings { OrganizationId = TimeoutNotificationLibrary, FromAddress = "library@example.org" });
            await db.SaveChangesAsync();
            await check(db, settings, suggestion);
        }
        finally
        {
            db.ChangeTracker.Clear();
            await db.WorkflowSettings.Where(item => item.OrganizationId == 1).ExecuteUpdateAsync(update => update
                .SetProperty(item => item.OutstandingTimeoutSendEmail, system.OutstandingTimeoutSendEmail)
                .SetProperty(item => item.OutstandingTimeoutRejectionTemplateId, system.OutstandingTimeoutRejectionTemplateId));
            await db.EmailTemplates.Where(item => item.Id == rejected.Id).ExecuteUpdateAsync(update => update
                .SetProperty(item => item.TemplateKey, rejected.TemplateKey)
                .SetProperty(item => item.IsHidden, rejected.IsHidden)
                .SetProperty(item => item.SubjectTemplate, rejected.SubjectTemplate)
                .SetProperty(item => item.BodyTemplate, rejected.BodyTemplate));
            await db.SystemSettings.Where(item => item.OrganizationId == 1).ExecuteUpdateAsync(update => update
                .SetProperty(item => item.StaffApplicationUrl, systemSettings.StaffApplicationUrl));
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
