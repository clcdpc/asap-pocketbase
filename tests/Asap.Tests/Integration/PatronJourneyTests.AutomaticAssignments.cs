using System.Globalization;
using System.Net.Http.Json;
using System.Text.Json;
using Asap.Web.Features.Email;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    private async Task<FormatAutoClaimRule> AddNoticeRuleAsync(AsapDbContext db, long staffId, string format = "book")
    {
        var rule = new FormatAutoClaimRule
        {
            LibraryOrganizationId = 2,
            MaterialFormatId = await db.MaterialFormats.Where(item => item.OwnerOrganizationId == 1 && item.Code == format)
                .Select(item => item.Id).SingleAsync(),
            StaffUserId = staffId, IsActive = true, CreatedUtc = timeProvider!.GetUtcNow().UtcDateTime
        };
        db.FormatAutoClaimRules.Add(rule);
        await db.SaveChangesAsync();
        return rule;
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task AutomaticAssignmentAndGeneralSubscriptionsAreIndependentForEveryRecipient(bool assisted)
    {
        var token = TestContext.CancellationToken;
        var actor = await ReadConfiguredSuperAdminAsync();
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var staff = new List<StaffUser>();
        var parent = await db.EmailTemplates.SingleAsync(row => row.OrganizationId == 1 && row.TemplateKey == "staff_new_patron_request", token);
        var local = new EmailTemplate
        {
            OrganizationId = 2, SourceTemplateId = parent.Id, TemplateKey = parent.TemplateKey,
            SubjectTemplate = "Local • {{assignmentStatus}}"
        };
        db.EmailTemplates.Add(local);
        try
        {
            foreach (var (general, automatic, name) in new[]
            {
                (true, true, "Both & More"), (true, false, "Subscriber"), (false, true, "Assignment only"),
                (false, false, "Neither"), (true, true, ""), (true, true, "Inactive")
            })
            {
                var account = await CreateCorrectiveStaffAsync(actor, StaffRole.Staff, 2);
                db.Attach(account);
                account.DisplayName = name.Length == 0 ? account.UserPrincipalName : name;
                account.IsActive = name != "Inactive";
                account.NewPatronRequestEmailEnabled = general;
                account.AutomaticAssignmentEmailEnabled = automatic;
                account.NotificationEmail = "shared@example.org";
                staff.Add(account);
            }
            var ids = staff.Select(row => row.Id).ToArray();
            var rule = await AddNoticeRuleAsync(db, ids[0]);
            // Columns correspond to the accounts above. The final row targets an ineligible account.
            const string generalKind = "new_patron_request", automaticKind = "automatic_assignment";
            (string Status, string?[] Expected)[] outcomes =
            [
                ("Auto-assigned to Both & More", [automaticKind, generalKind, null, null, generalKind, null]),
                ("Auto-assigned to Subscriber", [generalKind, generalKind, null, null, generalKind, null]),
                ("Auto-assigned to Assignment only", [generalKind, generalKind, automaticKind, null, generalKind, null]),
                ("Auto-assigned to Neither", [generalKind, generalKind, null, null, generalKind, null]),
                ("Auto-assigned", [generalKind, generalKind, null, null, automaticKind, null]),
                ("Unclaimed", [generalKind, generalKind, null, null, generalKind, null])
            ];
            for (var i = 0; i < outcomes.Length; i++)
            {
                rule.StaffUserId = ids[i];
                await db.SaveChangesAsync(token);
                var patron = AddPostCommitCancellationPatron();
                var session = assisted ? null : await IssueTestPatronSessionAsync(patron.Barcode);
                var title = $"Rule {i} {Guid.NewGuid():N}";
                try
                {
                    var service = CreatePostCommitSuggestionService(patron.Provider, new RecordingOutboxDispatcher());
                    var requestId = assisted
                        ? (await service.CreateForStaffAsync(actor, 2, ActivitySuggestion(patron.Barcode, title, false), token)).Id
                        : (await service.CreateAsync(session!, Suggestion(title), token)).Id;
                    var request = await db.TitleRequests.AsNoTracking().SingleAsync(row => row.Id == requestId, token);
                    Assert.AreEqual(i == 5 ? (long?)null : ids[i], request.ClaimedByStaffUserId);
                    var claim = await db.TitleRequestEvents.AsNoTracking().SingleAsync(row =>
                        row.TitleRequestId == requestId && row.EventType.StartsWith("claim_auto_"), token);
                    Assert.AreEqual(i == 5 ? "claim_auto_skipped" : "claim_auto_assigned", claim.EventType);
                    Assert.IsFalse(claim.Message!.Contains('@'));
                    var history = (await ReadActivityDetailAsync(actor, requestId)).Activity;
                    var creation = history.Single(row => row.EventType == "created");
                    Assert.AreEqual(creation.Id, history.Single(row => row.EventType == claim.EventType).ActionReference);
                    var rows = await db.EmailOutbox.AsNoTracking().Where(row => row.TitleRequestId == requestId &&
                        row.RecipientStaffUserId.HasValue && ids.Contains(row.RecipientStaffUserId.Value)).ToArrayAsync(token);
                    CollectionAssert.AreEqual(outcomes[i].Expected, ids.Select(id =>
                        rows.SingleOrDefault(row => row.RecipientStaffUserId == id)?.MessageKind).ToArray());
                    foreach (var row in rows)
                    {
                        Assert.AreEqual("shared@example.org", row.ToAddress);
                        Assert.IsFalse(row.BodyText!.Contains(staff[4].UserPrincipalName!, StringComparison.OrdinalIgnoreCase));
                        if (row.MessageKind == generalKind)
                        {
                            Assert.AreEqual("Local • " + outcomes[i].Status, row.Subject);
                            StringAssert.Contains(row.BodyText, "\nAssignment: " + outcomes[i].Status + "\n");
                            StringAssert.Contains(row.BodyHtml!, "Assignment: " + outcomes[i].Status.Replace("&", "&amp;") + "<br>");
                        }
                    }
                    if (i == 2)
                    {
                        var sender = new ActivityEmailSender();
                        await CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default).DeliverAsync(
                            rows.Single(row => row.MessageKind == automaticKind).Id, token);
                        Assert.AreEqual(1, sender.SendCount, "An automatic-only subscriber must pass both dispatch checks.");
                    }
                }
                finally
                {
                    await DeletePostCommitSuggestionAsync(title, session?.Id);
                }
            }
        }
        finally
        {
            var owned = staff.Select(row => row.Id).ToArray();
            await db.FormatAutoClaimRules.Where(row => row.StaffUserId.HasValue && owned.Contains(row.StaffUserId.Value)).ExecuteDeleteAsync();
            await db.EmailTemplates.Where(row => row.Id == local.Id).ExecuteDeleteAsync();
            await db.StaffUsers.Where(row => owned.Contains(row.Id)).ExecuteUpdateAsync(update => update.SetProperty(row => row.IsActive, false));
        }
    }

    [TestMethod]
    public async Task AutomaticAssignmentAndSubscriberOptOutDoNotPreventManualTransfers()
    {
        var token = TestContext.CancellationToken;
        var actor = await ReadConfiguredSuperAdminAsync();
        var target = await CreateCorrectiveStaffAsync(actor, StaffRole.Staff, 2);
        var patron = AddPostCommitCancellationPatron();
        var title = $"Manual 1{Guid.NewGuid():N}";
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        try
        {
            await db.StaffUsers.Where(row => row.Id == target.Id).ExecuteUpdateAsync(update => update
                .SetProperty(row => row.NewPatronRequestEmailEnabled, false)
                .SetProperty(row => row.AutomaticAssignmentEmailEnabled, false), token);
            var service = CreatePostCommitSuggestionService(patron.Provider, new RecordingOutboxDispatcher());
            var id = (await service.CreateForStaffAsync(actor, 2, ActivitySuggestion(patron.Barcode, title, false), token)).Id;
            var version = db.TitleRequests.AsNoTracking().Where(row => row.Id == id).Select(row => row.RowVersion);
            var mutations = CreatePostCommitTitleMutationService();
            Assert.AreEqual("updated", (await mutations.ClaimAsync(actor, id,
                new(StaffVersion.Encode(await version.SingleAsync(token))), false, token)).Code);
            Assert.AreEqual("updated", (await mutations.AssignAsync(actor, id,
                new(StaffVersion.Encode(await version.SingleAsync(token)), target.Id), token)).Code);
            var notices = db.EmailOutbox.AsNoTracking().Where(row => row.TitleRequestId == id);
            Assert.IsFalse(await notices.AnyAsync(row => row.MessageKind == "automatic_assignment", token));
            var manual = await notices.SingleAsync(row => row.RecipientStaffUserId == target.Id, token);
            Assert.AreEqual("assignment", manual.MessageKind);
            var sender = new ActivityEmailSender();
            await CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default).DeliverAsync(manual.Id, token);
            Assert.AreEqual(1, sender.SendCount);
        }
        finally
        {
            await DeletePostCommitSuggestionAsync(title, null);
            await DeactivateCorrectiveStaffAsync(target.Id);
        }
    }

    [TestMethod]
    public async Task AutomaticAssignmentUsesTheEffectiveTemplateAndPreservesSuppressionEvidence()
    {
        var token = TestContext.CancellationToken;
        var actor = await ReadConfiguredSuperAdminAsync();
        var target = await CreateCorrectiveStaffAsync(actor, StaffRole.Staff, 2);
        var patron = AddPostCommitCancellationPatron();
        using var client = await PolarisQueueClientAsync(actor);
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var rule = await AddNoticeRuleAsync(db, target.Id);
        var person = await db.StaffUsers.SingleAsync(row => row.Id == target.Id, token);
        person.DisplayName = "Casey Staff";
        const string key = "staff_automatic_assignment";
        var parent = await db.EmailTemplates.SingleAsync(row => row.OrganizationId == 1 && row.TemplateKey == key, token);
        var original = (parent.SubjectTemplate, parent.BodyTemplate);
        var local = new EmailTemplate { OrganizationId = 2, SourceTemplateId = parent.Id, TemplateKey = key };
        const string subject = "Your assignment • {{recipientName}}";
        const string body = "For {{recipientName}}\nEdition: {{publication}}\nCode: {{identifier}}";
        parent.SubjectTemplate = subject;
        parent.BodyTemplate = body;
        try
        {
            foreach (var (scenario, reason) in new (string, string?)[]
            {
                ("system", null), ("library", null), ("hidden", "template_hidden"),
                ("blank", "template_blank"), ("missing address", "recipient_missing"),
                ("readiness", "mail_readiness_unavailable"), ("missing", "template_unavailable")
            })
            {
                if (scenario == "library")
                {
                    local.BodyTemplate = "Local <library> & {{recipientName}}\nCode: {{identifier}}\nEdition: {{publication}}";
                    db.EmailTemplates.Add(local);
                }
                if (scenario == "hidden")
                {
                    local.BodyTemplate = "{{identifier}}";
                    local.IsHidden = true;
                }
                if (scenario == "blank")
                {
                    local.IsHidden = false;
                }
                if (scenario == "missing")
                {
                    parent.TemplateKey = "unavailable_automatic";
                }
                person.NotificationEmail = scenario == "missing address" ? null : "safe@example.org";
                await db.SaveChangesAsync(token);
                var title = $"Assignment 1{Guid.NewGuid():N}";
                var dispatch = new RecordingOutboxDispatcher();
                var sender = new ActivityEmailSender { ReadinessFailure = scenario == "readiness" };
                var service = CreatePostCommitSuggestionService(patron.Provider, dispatch, sender);
                try
                {
                    var accepted = await service.CreateForStaffAsync(actor, 2, ActivitySuggestion(patron.Barcode, title, false)
                        with { ExactPublicationDate = new DateOnly(2026, 10, 15), Identifier = reason is null ? "012345678X" : null }, token);
                    Assert.AreEqual(target.Id, (await db.TitleRequests.AsNoTracking().SingleAsync(row => row.Id == accepted.Id, token)).ClaimedByStaffUserId);
                    var row = await db.EmailOutbox.AsNoTracking().SingleAsync(item => item.TitleRequestId == accepted.Id &&
                        item.RecipientStaffUserId == target.Id, token);
                    await AssertRequestMailEvidenceAsync(row, accepted.Id, "automatic_assignment");
                    Assert.AreEqual(reason, row.SuppressionReason, scenario);
                    Assert.AreEqual(reason, (await ActivityEventsAsync(row.Id)).Single().ReasonCode);
                    Assert.AreEqual(reason is null, dispatch.EnqueuedIds.Contains(row.Id));
                    if (reason is not null)
                    {
                        Assert.AreEqual("suppressed", row.Status);
                        continue;
                    }
                    using var preview = await client.PostAsJsonAsync("/api/asap/staff/settings/email-preview", new
                    {
                        templateKey = key, subject, body = local.BodyTemplate ?? body,
                        orgId = scenario == "system" ? "system" : "2", completeExample = true
                    }, token);
                    preview.EnsureSuccessStatusCode();
                    var expected = await preview.Content.ReadFromJsonAsync<RenderedEmailTemplate>(token);
                    Assert.AreEqual("Your assignment • Casey Staff", row.Subject);
                    StringAssert.Contains(row.BodyText!, "Edition: October 15, 2026");
                    StringAssert.Contains(row.BodyText!, "Code: 012345678X");
                    Assert.AreEqual(expected!.Subject, row.Subject);
                    Assert.AreEqual(expected.BodyText, row.BodyText);
                    Assert.AreEqual(expected.BodyHtml, row.BodyHtml);
                }
                finally
                {
                    await DeletePostCommitSuggestionAsync(title, null);
                }
            }
        }
        finally
        {
            await db.FormatAutoClaimRules.Where(row => row.Id == rule.Id).ExecuteDeleteAsync();
            await db.EmailTemplates.Where(row => row.Id == local.Id).ExecuteDeleteAsync();
            parent.TemplateKey = key;
            (parent.SubjectTemplate, parent.BodyTemplate) = original;
            person.IsActive = false;
            await db.SaveChangesAsync();
        }
    }

    [TestMethod]
    [DataRow("preference", false)]
    [DataRow("preference", true)]
    [DataRow("address", false)]
    [DataRow("address", true)]
    [DataRow("identity", false)]
    [DataRow("identity", true)]
    [DataRow("inactive", false)]
    [DataRow("inactive", true)]
    [DataRow("scope", false)]
    [DataRow("scope", true)]
    public async Task AutomaticAssignmentChecksRecipientBeforePreparationAndSendIntent(string change, bool duringPreparation)
    {
        var token = TestContext.CancellationToken;
        var actor = await ReadConfiguredSuperAdminAsync();
        var target = await CreateCorrectiveStaffAsync(actor, StaffRole.Staff, 2);
        var patron = AddPostCommitCancellationPatron();
        var title = $"Dispatch 1{Guid.NewGuid():N}";
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var rule = await AddNoticeRuleAsync(db, target.Id);
        try
        {
            var service = CreatePostCommitSuggestionService(patron.Provider, new RecordingOutboxDispatcher());
            var id = (await service.CreateForStaffAsync(actor, 2, ActivitySuggestion(patron.Barcode, title, false), token)).Id;
            var notices = db.EmailOutbox.AsNoTracking().Where(row => row.TitleRequestId == id && row.RecipientStaffUserId == target.Id);
            var mail = await notices.SingleAsync(token);
            Assert.AreEqual("automatic_assignment", mail.MessageKind);
            var prepared = false;
            async Task RevokeAsync()
            {
                var person = await db.StaffUsers.SingleAsync(item => item.Id == target.Id, token);
                switch (change)
                {
                    case "preference": person.AutomaticAssignmentEmailEnabled = false; break;
                    case "address": person.NotificationEmail = "new@example.org"; break;
                    case "identity":
                        person.UserPrincipalName = $"new-{target.Id}@example.org";
                        person.NormalizedUserPrincipalName = person.UserPrincipalName.ToUpperInvariant();
                        break;
                    case "inactive": person.IsActive = false; break;
                    case "scope":
                        person.OrganizationId = await ReserveSettingsCourseLibraryIdAsync();
                        await UpsertTestOrganizationAsync(person.OrganizationId, "Assignment revoked", "ARV");
                        break;
                }
                await db.SaveChangesAsync(token);
            }
            if (!duringPreparation)
            {
                await RevokeAsync();
            }
            var sender = new ActivityEmailSender
            {
                OnReadiness = async _ =>
                {
                    prepared = true;
                    await RevokeAsync();
                    return EmailTransportReadiness.Configured;
                }
            };
            var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
            await jobs.DeliverAsync(mail.Id, token);
            await jobs.DeliverAsync(mail.Id, token);
            Assert.AreEqual(duringPreparation, prepared);
            Assert.AreEqual(0, sender.SendCount);
            var suppressed = await notices.SingleAsync(token);
            Assert.AreEqual(mail.Id, suppressed.Id);
            Assert.AreEqual("automatic_assignment", suppressed.MessageKind);
            Assert.AreEqual("suppressed", suppressed.Status);
            Assert.AreEqual("recipient_authorization_changed", suppressed.SuppressionReason);
            Assert.IsFalse((await ActivityEventsAsync(mail.Id)).Any(item => item.EventType is "send_intent" or "provider_accepted"));
        }
        finally
        {
            await DeletePostCommitSuggestionAsync(title, null);
            await db.FormatAutoClaimRules.Where(row => row.Id == rule.Id).ExecuteDeleteAsync();
            await DeactivateCorrectiveStaffAsync(target.Id);
        }
    }

    [TestMethod]
    [DataRow("edit", "suggestion", true, null)]
    [DataRow("purchase", "outstanding_purchase", true, "automatic_assignment")]
    [DataRow("purchase", "outstanding_purchase", true, "purchase_reminder")]
    [DataRow("purchase", "outstanding_purchase", true, "purchase_approved")]
    [DataRow("reject", "closed", false, null)]
    [DataRow("same", "suggestion", false, null)]
    [DataRow("opt_out", "suggestion", false, null)]
    [DataRow("unavailable", "suggestion", true, null)]
    public async Task AutomaticAssignmentUsesFinalStatusAndDistinctAcceptedTransfer(
        string scenario, string status, bool notify, string? failedDispatch)
    {
        var token = TestContext.CancellationToken;
        var actor = await ReadConfiguredSuperAdminAsync();
        var target = await CreateCorrectiveStaffAsync(actor, StaffRole.Staff, 2);
        var toId = scenario == "same" ? actor.Id : target.Id;
        var patron = AddPostCommitCancellationPatron();
        var title = $"Reassignment 1{Guid.NewGuid():N}";
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var initial = await AddNoticeRuleAsync(db, actor.Id);
        var next = await AddNoticeRuleAsync(db, toId, "dvd");
        try
        {
            if (scenario == "opt_out")
            {
                await db.StaffUsers.Where(row => row.Id == target.Id)
                    .ExecuteUpdateAsync(update => update.SetProperty(row => row.AutomaticAssignmentEmailEnabled, false), token);
            }
            var service = CreatePostCommitSuggestionService(patron.Provider, new RecordingOutboxDispatcher());
            var id = (await service.CreateForStaffAsync(actor, 2, ActivitySuggestion(patron.Barcode, title, false), token)).Id;
            var request = await db.TitleRequests.SingleAsync(row => row.Id == id, token);
            var version = request.RowVersion;
            var notices = db.EmailOutbox.AsNoTracking().Where(row => row.TitleRequestId == id);
            var original = await notices.OrderBy(row => row.Id).ToArrayAsync(token);
            Assert.AreEqual("automatic_assignment", original.Single(row => row.RecipientStaffUserId == actor.Id).MessageKind);
            Assert.AreEqual("new_patron_request", original.Single(row => row.RecipientStaffUserId == target.Id).MessageKind);
            var dispatch = new AssignmentDispatcher(db, failedDispatch);
            var sender = new ActivityEmailSender { ReadinessFailure = scenario == "unavailable" };
            var mutations = CreatePostCommitTitleMutationService(dispatch, emailSender: sender, patronProvider: patron.Provider);
            var command = new TitleRequestActionInput
            {
                Version = StaffVersion.Encode(version), Action = scenario is "purchase" or "reject" ? scenario : "edit",
                Format = "dvd", EmailPurchaseReminder = scenario == "purchase", Notes = "private-staff-note"
            }.ToCommand();
            var result = await mutations.ActionAsync(actor, id, command, token);
            Assert.AreEqual("updated", result.Code);
            Assert.AreEqual("stale_version", (await mutations.ActionAsync(actor, id, command, token)).Code);
            await db.Entry(request).ReloadAsync(token);
            Assert.AreEqual(status, request.Status);
            Assert.AreEqual(toId, request.ClaimedByStaffUserId);
            Assert.AreEqual(next.Id, request.ClaimRuleId);
            var detail = await ReadActivityDetailAsync(actor, id);
            Assert.AreEqual(1, detail.Activity.Count(item => item.EventType == "claim_auto_reassigned"));
            Assert.IsNull(detail.Activity.Single(item => item.EventType == "claim_auto_reassigned").ActionReference);
            Assert.AreEqual(detail.Activity.Single(item => item.EventType == "created").Id,
                detail.Activity.Single(item => item.EventType == "claim_auto_assigned").ActionReference);
            var all = await notices.OrderBy(row => row.Id).ToArrayAsync(token);
            CollectionAssert.AreEqual(original.Select(row => (row.Id, row.Subject, row.BodyText, row.BodyHtml)).ToArray(),
                all.Take(original.Length).Select(row => (row.Id, row.Subject, row.BodyText, row.BodyHtml)).ToArray());
            var added = all.Skip(original.Length).ToArray();
            Assert.AreEqual(notify ? 1 : 0, added.Count(row => row.MessageKind == "automatic_assignment"));
            Assert.AreEqual(0, added.Count(row => row.MessageKind == "new_patron_request"));
            if (notify)
            {
                var mail = added.Single(row => row.MessageKind == "automatic_assignment");
                Assert.AreEqual($"automatic-assignment:{id}:{Convert.ToHexString(version)}:{toId}", mail.BusinessKey);
                Assert.AreEqual(target.Id, mail.RecipientStaffUserId);
                Assert.AreEqual("automatic_assignment", mail.RecipientAddressKind);
                Assert.AreEqual(scenario == "unavailable" ? "suppressed" : "pending", mail.Status);
                Assert.AreEqual(scenario == "unavailable" ? "mail_readiness_unavailable" : null, mail.SuppressionReason);
                Assert.AreEqual(scenario != "unavailable", dispatch.EnqueuedIds.Contains(mail.Id));
                StringAssert.Contains(mail.BodyText!, "Format: DVD");
                StringAssert.Contains(mail.BodyText!, $"request={id}&stage={status}&scope=2");
                Assert.IsFalse(mail.BodyText!.Contains("private-staff-note", StringComparison.Ordinal));
                await AssertRequestMailEvidenceAsync(mail, id, "automatic_assignment");
            }
            if (scenario is "purchase" or "reject")
            {
                var patronMail = added.Single(row => row.DeliveryClass == "business_event");
                Assert.AreEqual(scenario == "purchase" ? "purchase_approved" : "rejection", patronMail.MessageKind);
                Assert.AreEqual("patron@example.org", patronMail.ToAddress);
                Assert.AreEqual(failedDispatch == "purchase_reminder" ? "dispatch_failed" : "queued", result.NotificationStatus);
                Assert.IsTrue(dispatch.EnqueuedIds.Contains(patronMail.Id));
            }
            if (scenario == "purchase")
            {
                Assert.AreEqual(failedDispatch == "purchase_approved" ? "dispatch_failed" : "queued", result.PatronNotificationStatus);
                Assert.AreEqual(actor.Id, added.Single(row => row.MessageKind == "purchase_reminder").RecipientStaffUserId);
                Assert.AreEqual(added.Single(row => row.MessageKind == failedDispatch).Id, dispatch.FailedId);
            }
            Assert.AreEqual(scenario switch { "purchase" => 3, "reject" => 1, _ => notify ? 1 : 0 }, added.Length);
            if (scenario is "edit" or "reject")
            {
                var queued = added.Single();
                sender.Readiness = EmailTransportReadiness.NotConfigured;
                var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
                await jobs.DeliverAsync(queued.Id, token);
                var failed = await ReadEmailOutcomeDispatchSnapshotAsync(queued.Id);
                Assert.AreEqual("failed", failed.Status);
                var operations = factory!.Services.GetRequiredService<EmailOperationsService>();
                Assert.AreEqual("queued", (await operations.RetryAsync(actor, queued.Id, StaffVersion.Encode(failed.RowVersion), token)).Code);
                sender.Readiness = EmailTransportReadiness.Configured;
                await jobs.DeliverAsync(queued.Id, token);
                await jobs.DeliverAsync(queued.Id, token);
                Assert.AreEqual(1, sender.SendCount);
                CollectionAssert.AreEqual(all.Select(row => row.Id).ToArray(), await notices.OrderBy(row => row.Id).Select(row => row.Id).ToArrayAsync(token));
                Assert.AreEqual(1, (await ActivityEventsAsync(queued.Id)).Count(entry => entry.EventType == "provider_accepted"));
            }
        }
        finally
        {
            await DeletePostCommitSuggestionAsync(title, null);
            await db.FormatAutoClaimRules.Where(row => row.Id == initial.Id || row.Id == next.Id).ExecuteDeleteAsync();
            await DeactivateCorrectiveStaffAsync(target.Id);
        }
    }

    private sealed class AssignmentDispatcher(AsapDbContext db, string? failKind) : IEmailOutboxDispatcher
    {
        public List<long> EnqueuedIds { get; } = [];
        public long? FailedId { get; private set; }

        public void Enqueue(long outboxId)
        {
            EnqueuedIds.Add(outboxId);
            if (failKind is not null && db.EmailOutbox.Any(row => row.Id == outboxId && row.MessageKind == failKind))
            {
                FailedId = outboxId;
                throw new InvalidOperationException("Selected queue operation unavailable.");
            }
        }
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task AutomaticAssignmentReplacesOnlyTheAssigneesInitialNoticeAndKeepsHistoryAcrossRetry(bool assisted)
    {
        var token = TestContext.CancellationToken;
        var actor = await ReadConfiguredSuperAdminAsync();
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var subscribers = await db.StaffUsers.Where(row => row.IsActive && row.NewPatronRequestEmailEnabled &&
            (row.OrganizationId == 1 || row.OrganizationId == 2)).Select(row => row.Id).ToArrayAsync(token);
        await db.StaffUsers.Where(row => subscribers.Contains(row.Id))
            .ExecuteUpdateAsync(update => update.SetProperty(row => row.NewPatronRequestEmailEnabled, false), token);
        var first = await CreateCorrectiveStaffAsync(actor, StaffRole.Staff, 2);
        var second = await CreateCorrectiveStaffAsync(actor, StaffRole.Admin, 2);
        var patron = AddPostCommitCancellationPatron();
        var session = assisted ? null : await IssueTestPatronSessionAsync(patron.Barcode);
        var title = $"Mixed Initial Selection 1{Guid.NewGuid():N}";
        try
        {
            await db.StaffUsers.Where(row => row.Id == first.Id)
                .ExecuteUpdateAsync(update => update.SetProperty(row => row.DisplayName, "Casey Reed")
                    .SetProperty(row => row.NotificationEmail, "assignee@example.org"), token);
            await db.StaffUsers.Where(row => row.Id == second.Id)
                .ExecuteUpdateAsync(update => update.SetProperty(row => row.NotificationEmail, "subscriber@example.org"), token);
            await AddNoticeRuleAsync(db, first.Id);
            var dispatch = new RecordingOutboxDispatcher();
            var service = CreatePostCommitSuggestionService(patron.Provider, dispatch);
            var requestId = assisted
                ? (await service.CreateForStaffAsync(actor, 2, ActivitySuggestion(patron.Barcode, title, false), token)).Id
                : (await service.CreateAsync(session!, Suggestion(title), token)).Id;
            var notices = db.EmailOutbox.AsNoTracking().Where(row => row.TitleRequestId == requestId &&
                row.DeliveryClass == "staff_authorization_sensitive");
            var rows = await notices.ToArrayAsync(token);
            Assert.HasCount(2, rows);
            var automatic = rows.Single(row => row.RecipientStaffUserId == first.Id);
            var broadcast = rows.Single(row => row.RecipientStaffUserId == second.Id);
            Assert.AreEqual("automatic_assignment", automatic.MessageKind);
            Assert.AreEqual("automatic_assignment", automatic.RecipientAddressKind);
            Assert.AreEqual("assignee@example.org", automatic.ToAddress);
            Assert.AreEqual("new_patron_request", broadcast.MessageKind);
            Assert.AreEqual("new_request", broadcast.RecipientAddressKind);
            Assert.AreEqual("subscriber@example.org", broadcast.ToAddress);
            Assert.AreEqual($"Automatically assigned to you • #{requestId} • {title}", automatic.Subject);
            StringAssert.Contains(automatic.BodyText!, "Hello Casey Reed,\n\nA purchase suggestion has been automatically assigned to you");
            StringAssert.Contains(broadcast.BodyText!, $"\nRequest #{requestId}\nAssignment: Auto-assigned to Casey Reed\n");
            StringAssert.Contains(broadcast.BodyHtml!, "Assignment: Auto-assigned to Casey Reed<br>");
            foreach (var row in rows)
            {
                Assert.AreEqual($"new-patron-request:{requestId}:{row.RecipientStaffUserId}", row.BusinessKey);
                Assert.AreEqual(2, row.AuthorizationOrganizationId);
                Assert.AreEqual("pending", row.Status);
                Assert.AreEqual(1, dispatch.EnqueuedIds.Count(id => id == row.Id));
                Assert.IsFalse(row.BodyText!.Contains(patron.Barcode, StringComparison.Ordinal));
                Assert.IsFalse(row.BodyHtml!.Contains("patron@example.org", StringComparison.Ordinal));
            }
            Assert.AreEqual(assisted ? 0 : 1, await db.EmailOutbox.CountAsync(row =>
                row.TitleRequestId == requestId && row.MessageKind == "confirmation", token));
            var operations = factory!.Services.GetRequiredService<EmailOperationsService>();
            var admin = await ReadCorrectiveStaffAsync(second);
            var staff = await ReadCorrectiveStaffAsync(first);
            async Task CheckHistory(string automaticStatus, string generalStatus)
            {
                var ordinary = await ReadActivityDetailAsync(staff, requestId);
                Assert.IsTrue(ordinary.Activity.Where(item => item.Email is not null).All(item => item.Email!.OperationsScope is null));
                Assert.IsTrue(ordinary.Activity.Where(item => item.Email?.MessageKind == "new_patron_request")
                    .All(item => item.Email!.IntendedRecipient is null));
                var detail = await ReadActivityDetailAsync(admin, requestId);
                Assert.AreEqual(1, detail.Activity.Count(entry => entry.EventType == "claim_auto_assigned"));
                var created = detail.Activity.Single(entry => entry.EventType == "created");
                Assert.AreEqual(assisted ? "staff" : "patron", created.ActorType);
                foreach (var entry in detail.Activity.Where(entry => entry.EventType is "created" or "claim_auto_assigned" ||
                             entry.Email?.MessageKind == "new_patron_request"))
                {
                    Assert.AreEqual(created.Id, entry.ActionReference, "Initial actions share the creation reference across retries.");
                }
                Assert.IsTrue(detail.Activity.Where(entry => entry.Email?.MessageKind is "automatic_assignment" or "confirmation")
                    .All(entry => entry.ActionReference is null));
                var activity = detail.Activity.Where(entry => entry.Email?.MessageKind is "new_patron_request" or "automatic_assignment")
                    .Select(entry => entry.Email!).ToArray();
                Assert.AreEqual(2, activity.Select(entry => entry.OperationReference).Distinct().Count());
                foreach (var row in rows)
                {
                    var reference = row.Id.ToString(CultureInfo.InvariantCulture);
                    var expectedLabel = row.Id == automatic.Id ? "Automatic assignment notification" : "New patron purchase request notification";
                    var updates = activity.Where(entry => entry.OperationReference == reference).ToArray();
                    Assert.AreEqual(1, updates.Count(entry => entry.Outcome == "queued"));
                    var status = row.Id == automatic.Id ? automaticStatus : generalStatus;
                    Assert.AreEqual(status == "sent" ? 1 : 0, updates.Count(entry => entry.Outcome == "provider_accepted"));
                    Assert.AreEqual(row.Id == automatic.Id && status != "pending" ? 1 : 0, updates.Count(entry => entry.Outcome == "failed_no_send"));
                    Assert.AreEqual(row.Id == automatic.Id && status == "sent" ? 1 : 0, updates.Count(entry => entry.Outcome == "retry_queued"));
                    Assert.IsTrue(updates.All(entry => entry.MessageType == expectedLabel && entry.MessageKind == row.MessageKind));
                    var page = (EmailOperationsPage)(await operations.ListAsync(admin, new EmailOperationsQuery(
                        LibraryScope.ForLibrary(2), Type: "staff_authorization_sensitive", Reference: reference), token)).Data!;
                    Assert.AreEqual(1L, page.Count);
                    var item = page.Items.Single();
                    Assert.AreEqual(reference, item.Id);
                    Assert.AreEqual(status, item.Status);
                    Assert.AreEqual("Staff notification", item.TypeLabel);
                    Assert.AreEqual(expectedLabel, item.NotificationLabel);
                    Assert.AreEqual(requestId.ToString(CultureInfo.InvariantCulture), item.RequestId);
                    Assert.IsTrue(updates.All(entry => entry.IntendedRecipient == row.ToAddress && entry.OperationsScope == "2"));
                    Assert.IsFalse(item.RecipientRestricted);
                    Assert.AreEqual(row.ToAddress, item.IntendedRecipient);
                    var listed = JsonSerializer.SerializeToElement(item);
                    Assert.IsFalse(listed.GetRawText().Contains(row.RecipientAuthenticationEmail!, StringComparison.OrdinalIgnoreCase));
                    Assert.IsFalse(listed.TryGetProperty("Subject", out _));
                    Assert.IsFalse(listed.TryGetProperty("BodyText", out _));
                    Assert.IsFalse(listed.TryGetProperty("BodyHtml", out _));
                    Assert.IsFalse(listed.TryGetProperty("Preview", out _));
                    var retained = await operations.DetailAsync(admin, LibraryScope.ForLibrary(2), reference, token);
                    Assert.AreEqual("ok", retained.Code);
                    var data = JsonSerializer.SerializeToElement(retained.Data);
                    Assert.AreEqual(listed.GetRawText(), data.GetProperty("operation").GetRawText());
                    Assert.AreEqual(row.Subject, data.GetProperty("subject").GetString());
                    Assert.AreEqual(row.BodyText, data.GetProperty("preview").GetString());
                    Assert.IsFalse(data.GetRawText().Contains(row.RecipientAuthenticationEmail!, StringComparison.OrdinalIgnoreCase));
                }
            }
            await CheckHistory("pending", "pending");
            var sender = new ActivityEmailSender { Readiness = EmailTransportReadiness.NotConfigured };
            var jobs = CreateEmailOutboxJobs(sender, EmailOutboxRuntimeOptions.Default);
            await jobs.DeliverAsync(automatic.Id, token);
            sender.Readiness = EmailTransportReadiness.Configured;
            await jobs.DeliverAsync(broadcast.Id, token);
            await CheckHistory("failed", "sent");
            var failed = await ReadEmailOutcomeDispatchSnapshotAsync(automatic.Id);
            Assert.AreEqual("queued", (await operations.RetryAsync(actor, automatic.Id, StaffVersion.Encode(failed.RowVersion), token)).Code);
            await Task.WhenAll(jobs.DeliverAsync(automatic.Id, token), jobs.DeliverAsync(automatic.Id, token));
            await CheckHistory("sent", "sent");
            Assert.AreEqual(2, sender.SendCount);
            Assert.AreEqual(2, await notices.CountAsync(token));
            Assert.AreEqual(1, (await ActivityEventsAsync(automatic.Id)).Count(entry => entry.EventType == "provider_accepted"));

            // A typed but unverified batch key is enough to display a send, never to join a batch.
            await db.EmailOutbox.Where(row => row.Id == broadcast.Id)
                .ExecuteUpdateAsync(update => update.SetProperty(row => row.BusinessKey, broadcast.BusinessKey + ":resend"), token);
            var claim = await db.TitleRequestEvents.SingleAsync(row => row.TitleRequestId == requestId &&
                row.EventType == "claim_auto_assigned", token);
            claim.MetadataJson = """{"trigger":"other","trigger":"submission","ruleId":1,"formatId":1}""";
            await db.SaveChangesAsync(token);
            var ambiguous = (await ReadActivityDetailAsync(admin, requestId)).Activity;
            Assert.IsNull(ambiguous.Single(entry => entry.EventType == "claim_auto_assigned").ActionReference);
            var unlinked = ambiguous.Where(entry => entry.Email?.MessageKind == "new_patron_request").ToArray();
            Assert.HasCount(4, unlinked);
            Assert.IsTrue(unlinked.All(entry => entry.ActionReference is null));
        }
        finally
        {
            await DeletePostCommitSuggestionAsync(title, session?.Id);
            await db.FormatAutoClaimRules.Where(row => row.StaffUserId == first.Id).ExecuteDeleteAsync();
            await DeactivateCorrectiveStaffAsync(first.Id);
            await DeactivateCorrectiveStaffAsync(second.Id);
            await db.StaffUsers.Where(row => subscribers.Contains(row.Id))
                .ExecuteUpdateAsync(update => update.SetProperty(row => row.NewPatronRequestEmailEnabled, true));
        }
    }
}
