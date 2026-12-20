using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    [DataRow("public", false, null, "Preferred pickup location: {{preferredPickupLocation}}", "template_blank")]
    [DataRow("public", true, "\u001b{{identifier}}", null, "template_blank")]
    [DataRow("staff", true, null, " \nISBN: {{identifier}}\n\t", "template_blank")]
    [DataRow("staff", true, "{{identifier}}", null, "template_blank")]
    [DataRow("staff", true, null, "ISBN: {{identifier}}", "recipient_domain_not_allowed")]
    [DataRow("public", true, null, "Preferred pickup location: {{preferredPickupLocation}}", null)]
    [DataRow("staff", false, null, "First\nPreferred pickup location: {{preferredPickupLocation}}\nLast", null)]
    [DataRow("public", true, "ISBN No.: {{identifier}}", "Body", "template_blank")]
    [DataRow("staff", false, "Preferred: {{preferredPickupLocation}}", "Body", "template_blank")]
    [DataRow("staff", true, "Preferred: {{preferredPickupLocation}}", "Body", null)]
    public async Task SparseConfirmationPreservesCreationAndDispatchesOnlyUsableMail(
        string caller, bool automatic, string? subject, string? body, string? reason)
    {
        var token = TestContext.CancellationToken;
        var patron = AddPostCommitCancellationPatron();
        var address = reason == "recipient_domain_not_allowed" ? "patron@blocked.invalid" : "patron@example.org";
        patron.Provider.AddPatron(new PatronSnapshot(860_000_000, patron.Barcode, address, "Post", "Commit",
            1, "Adult", 101, 2, "Test Library", 101), [new PickupBranch(101, "Main Library")], 2);
        var title = $"Sparse Confirmation 1{Guid.NewGuid():N}";
        var dispatch = new RecordingOutboxDispatcher();
        var service = CreatePostCommitSuggestionService(patron.Provider, dispatch);
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var template = await SparseLibraryTemplateAsync(db, "suggestion_submitted", subject, body, token);
        var session = caller == "public" ? await IssueTestPatronSessionAsync(patron.Barcode) : null;
        try
        {
            db.EmailTemplates.Add(template);
            await db.SaveChangesAsync(token);
            var result = session is null
                ? await service.CreateForStaffAsync(await ReadConfiguredSuperAdminAsync(), 2,
                    ActivitySuggestion(patron.Barcode, title, true) with { Autohold = automatic }, token)
                : await service.CreateAsync(session, Suggestion(title) with { Autohold = automatic }, token);

            var request = await db.TitleRequests.SingleAsync(item => item.Title == title, token);
            Assert.AreEqual(result.Id, request.Id);
            Assert.AreEqual("suggestion", request.Status);
            Assert.AreEqual(automatic, request.AutoHold);
            Assert.AreEqual(1, await db.TitleRequestEvents.CountAsync(item =>
                item.TitleRequestId == result.Id && item.EventType == "created", token));
            var mail = await db.EmailOutbox.SingleAsync(item =>
                item.TitleRequestId == request.Id && item.MessageKind == "confirmation", token);
            Assert.AreEqual($"patron-submission:{request.Id}", mail.BusinessKey);
            Assert.AreEqual(address, mail.ToAddress);
            Assert.AreEqual(reason is null ? "queued" : "suppressed", result.NotificationStatus);
            await AssertSparsePatronMailAsync(mail, dispatch, reason, token);
            if (body == "Body")
            {
                Assert.AreEqual(reason is null ? "Preferred: Main Library" : "", mail.Subject);
                Assert.AreEqual("Body", mail.BodyText);
                Assert.AreEqual("Body", mail.BodyHtml);
            }
            else if (reason is null)
            {
                Assert.AreEqual($"We received your suggestion • Request #{request.Id}", mail.Subject);
                Assert.AreEqual(automatic ? "Preferred pickup location: Main Library" : "First\nLast", mail.BodyText);
                Assert.AreEqual(automatic ? "Preferred pickup location: Main Library" : "First<br>Last", mail.BodyHtml);
            }
        }
        finally
        {
            await DeletePostCommitSuggestionAsync(title, session?.Id);
            await db.EmailTemplates.Where(item => item.Id == template.Id).ExecuteDeleteAsync();
        }
    }

    [TestMethod]
    [DataRow("purchase", "purchase_approved", "outstanding_purchase", null, "Author: {{author}}", "template_blank")]
    [DataRow("purchase", "purchase_approved", "outstanding_purchase", "\u001b{{author}}", null, "template_blank")]
    [DataRow("purchase", "purchase_approved", "outstanding_purchase", null, "Author: {{author}}", "template_hidden")]
    [DataRow("alreadyOwn", "already_owned_pending", "pending_hold", null, "ISBN: {{identifier}}", "template_blank")]
    [DataRow("alreadyOwn", "already_owned_closed", "closed", "{{identifier}}", null, "template_blank")]
    [DataRow("reject", "rejected", "closed", null, "Author: {{author}}", "template_blank")]
    [DataRow("reject", "rejected", "closed", "{{author}}", null, "template_hidden")]
    [DataRow("reject", "rejection:sparse", "closed", "{{author}}", "Body", "template_blank")]
    [DataRow("reject", "rejection:sparse", "closed", "Notice", "Author: {{author}}", "template_blank")]
    [DataRow("reject", "rejection:sparse", "closed", "Notice", "First\nAuthor: {{author}}\nLast", null)]
    [DataRow("purchase", "purchase_approved", "outstanding_purchase", "Preferred: {{preferredPickupLocation}}", "Body", "template_blank")]
    [DataRow("purchase", "purchase_approved", "outstanding_purchase", "Preferred: {{preferredPickupLocation}}", "Body", "template_hidden")]
    [DataRow("purchase", "purchase_approved", "outstanding_purchase", "Automatic: {{autoHold}}", "Body", null)]
    [DataRow("alreadyOwn", "already_owned_pending", "pending_hold", "ISBN: {{identifier}}", "Body", "template_blank")]
    [DataRow("alreadyOwn", "already_owned_closed", "closed", "ISBN No.: {{identifier}}", "Body", "template_blank")]
    [DataRow("reject", "rejected", "closed", "Creator: {{author}}", "Body", "template_blank")]
    [DataRow("reject", "rejection:sparse", "closed", "Creator: {{author}}", "Body", "template_blank")]
    public async Task SparseActionPreservesDecisionAndDispatchesOnlyUsableMail(
        string action, string key, string status, string? subject, string? body, string? reason)
    {
        var token = TestContext.CancellationToken;
        var actor = await ReadConfiguredSuperAdminAsync();
        var patron = AddPostCommitCancellationPatron();
        var dispatch = new RecordingOutboxDispatcher();
        var mutations = CreatePostCommitTitleMutationService(dispatch, patronProvider: patron.Provider);
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var template = await SparseLibraryTemplateAsync(db, key, subject, body, token);
        template.IsHidden = reason == "template_hidden";
        var now = timeProvider!.GetUtcNow().UtcDateTime;
        var request = NewRequest(2, patron.Barcode, "suggestion", now, now);
        request.PatronIdSnapshot = await patron.Provider.GetPatronIdAsync(patron.Barcode, 2, token);
        request.MaterialFormatId = await db.MaterialFormats.Where(item => item.Code == "book").Select(item => item.Id).SingleAsync(token);
        request.Author = null;
        if (action == "alreadyOwn")
        {
            patron.Provider.SetBib(9001, 2, new(true, "Owned title"));
            request.BibId = 9001;
            request.BibIdStaffVerified = true;
            request.AutoHold = key == "already_owned_pending";
        }
        try
        {
            db.AddRange(template, request);
            await db.SaveChangesAsync(token);
            var command = new TitleRequestActionInput
            {
                Version = Convert.ToBase64String(request.RowVersion), Action = action,
                RejectionTemplateId = template.IsCustom ? template.Id.ToString() : null
            }.ToCommand();
            var result = await mutations.ActionAsync(actor, request.Id, command, token);
            Assert.AreEqual("updated", result.Code);
            Assert.AreEqual("stale_version", (await mutations.ActionAsync(actor, request.Id, command, token)).Code);
            Assert.AreEqual(status, await db.TitleRequests.Where(item => item.Id == request.Id).Select(item => item.Status).SingleAsync(token));
            Assert.AreEqual(1, await db.TitleRequestEvents.CountAsync(item =>
                item.TitleRequestId == request.Id && item.EventType == "status_changed", token));
            var mail = await db.EmailOutbox.SingleAsync(item => item.TitleRequestId == request.Id, token);
            var kind = action == "reject" ? "rejection" : action == "purchase" ? "purchase_approved" : "already_owned";
            var prefix = action == "reject" ? "rejection" : $"staff-patron-action:{kind}";
            Assert.AreEqual(kind, mail.MessageKind);
            Assert.AreEqual($"{prefix}:{request.Id}:{Convert.ToHexString(request.RowVersion)}", mail.BusinessKey);
            Assert.AreEqual("patron@example.org", mail.ToAddress);
            await AssertSparsePatronMailAsync(mail, dispatch, reason, token);
            Assert.AreEqual(reason is null ? "queued" : "suppressed",
                action == "purchase" ? result.PatronNotificationStatus : result.NotificationStatus);
            Assert.AreEqual(reason, action == "purchase" ? result.PatronNotificationReason : result.NotificationReason);
            CollectionAssert.AreEqual(dispatch.EnqueuedIds, result.DispatchOutboxIds!.ToArray());
            Assert.AreEqual(reason is null ? 1 : 0, dispatch.EnqueuedIds.Count);
            if (body == "Body")
            {
                Assert.AreEqual(reason is null ? "Automatic: No" : "", mail.Subject);
                Assert.AreEqual("Body", mail.BodyText);
                Assert.AreEqual("Body", mail.BodyHtml);
            }
            else if (reason is null)
            {
                Assert.AreEqual("Notice", mail.Subject);
                Assert.AreEqual("First\nLast", mail.BodyText);
                Assert.AreEqual("First<br>Last", mail.BodyHtml);
            }
        }
        finally
        {
            await DeleteOwnedEmailFixtureAsync(db, db.EmailOutbox.Where(item => item.TitleRequestId == request.Id));
            await DeleteRequestAsync(request.Id);
            await db.EmailTemplates.Where(item => item.Id == template.Id).ExecuteDeleteAsync();
        }
    }

    private static async Task<EmailTemplate> SparseLibraryTemplateAsync(
        AsapDbContext db, string key, string? subject, string? body, CancellationToken token)
    {
        var custom = key.StartsWith("rejection:", StringComparison.Ordinal);
        return new EmailTemplate
        {
            OrganizationId = 2, TemplateKey = key, SubjectTemplate = subject, BodyTemplate = body,
            IsCustom = custom, SourceTemplateId = custom ? null : await db.EmailTemplates
                .Where(item => item.OrganizationId == 1 && item.TemplateKey == key).Select(item => item.Id).SingleAsync(token)
        };
    }

    private async Task AssertSparsePatronMailAsync(EmailOutbox mail, RecordingOutboxDispatcher dispatch,
        string? reason, CancellationToken token)
    {
        var outcome = reason is null ? "queued" : "suppressed";
        Assert.AreEqual(reason is null ? "pending" : "suppressed", mail.Status);
        Assert.AreEqual(reason, mail.SuppressionReason);
        Assert.AreEqual(reason is null, mail.NextAttemptUtc.HasValue);
        Assert.AreEqual(reason is not null, mail.SuppressedUtc.HasValue);
        Assert.AreEqual(reason is null ? 1 : 0, dispatch.EnqueuedIds.Count(id => id == mail.Id));
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var evidence = await db.EmailDeliveryEvents.SingleAsync(item => item.EmailOutboxId == mail.Id, token);
        Assert.AreEqual("initial", evidence.LocalEventKey);
        Assert.AreEqual(outcome, evidence.EventType);
        Assert.AreEqual(reason, evidence.ReasonCode);
    }
}
