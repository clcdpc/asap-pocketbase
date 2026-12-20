using System.Net.Http.Json;
using Asap.Web.Features.Email;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    [DataRow("staff_title_assignment", "Submitted: {{submissionDate}}\nAssigned: {{assignmentDate}}\nHold: {{autoHold}}\nAge: {{daysOpen}}",
        "Submitted: November 5, 2026\nAssigned: November 7, 2026\nHold: Yes\nAge: 2", "Submitted: November 5, 2026\nAssigned: November 5, 2026\nHold: No\nAge: 0")]
    [DataRow("staff_new_patron_request", "Submitted: {{submissionDate}}\nHold: {{autoHold}}\nAssignment: {{assignmentStatus}}",
        "Submitted: November 5, 2026\nHold: Yes\nAssignment: Auto-assigned to Casey Reed",
        "Submitted: November 5, 2026\nHold: No\nAssignment: Unclaimed")]
    [DataRow("staff_automatic_assignment", "Assigned to you\nSubmitted: {{submissionDate}}",
        "Assigned to you\nSubmitted: November 5, 2026", "Assigned to you\nSubmitted: November 5, 2026")]
    [DataRow("staff_purchase_reminder", "Submitted: {{submissionDate}}\nAge: {{daysOpen}}",
        "Submitted: November 5, 2026\nAge: 2", "Submitted: November 5, 2026\nAge: 0")]
    [DataRow("staff_additional_copy_reminder", "Created: {{taskCreatedDate}}\nAge: {{daysOpen}}\nSource: {{requestId}}",
        "Created: November 6, 2026\nAge: 1\nSource: 9007199254740993", "Created: November 6, 2026\nAge: 0")]
    [DataRow("staff_additional_copy_assignment", "Created: {{taskCreatedDate}}\nAssigned: {{assignmentDate}}\nAge: {{daysOpen}}\nSource: {{requestId}}",
        "Created: November 6, 2026\nAssigned: November 7, 2026\nAge: 1\nSource: 9007199254740993", "Created: November 6, 2026\nAssigned: November 6, 2026\nAge: 0")]
    public async Task StaffNoticeExamplesKeepNoAndZeroAndOmitOnlyUnavailableDetails(
        string templateKey, string fields, string full, string sparse)
    {
        using var client = await PolarisQueueClientAsync(await ReadConfiguredSuperAdminAsync());
        const string subject = "Edition {{identifier}}";
        var supportsLeap = templateKey is not ("staff_new_patron_request" or "staff_automatic_assignment");
        var token = TestContext.CancellationToken;
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var system = await db.SystemSettings.SingleAsync(token);
        var original = system.LeapBibUrlPattern;
        try
        {
            system.LeapBibUrlPattern = "https://leap.example.org/record/{{bibid}}?id={{bibid}}&view=bib";
            await db.SaveChangesAsync(token);
            foreach (var orgId in new[] { "system", "2" })
            {
                var label = orgId == "system" ? "Catalog" : "Local & staff";
                var body = "Published: {{publication}}\n" + fields + (supportsLeap ? "\n" + label + ": {{leapBibUrl}}" : "");
                foreach (var completeExample in new[] { false, true })
                {
                    using var response = await client.PostAsJsonAsync("/api/asap/staff/settings/email-preview",
                        new { templateKey, subject, body, orgId, completeExample }, TestContext.CancellationToken);
                    response.EnsureSuccessStatusCode();
                    var actual = await response.Content.ReadFromJsonAsync<RenderedEmailTemplate>(TestContext.CancellationToken);
                    var details = completeExample ? "Published: October 15, 2026\n" + full : sparse;
                    var leap = supportsLeap && completeExample;
                    Assert.AreEqual("Edition 012345678X", actual!.Subject);
                    Assert.AreEqual(details + (leap ? "\n" + label + ": https://leap.example.org/record/123456?id=123456&view=bib" : ""), actual.BodyText);
                    Assert.AreEqual(details.Replace("\n", "<br>") + (leap
                        ? $"<br><a href=\"https://leap.example.org/record/123456?id=123456&amp;view=bib\">{label.Replace("&", "&amp;")}</a>"
                        : ""), actual.BodyHtml);
                }
            }
            system.LeapBibUrlPattern = "https://example.org/no-record";
            await db.SaveChangesAsync(token);
            if (supportsLeap)
            {
                var omitted = await PreviewDraftAsync(client, "2", true, templateKey, subject, "Before\nRecord: {{leapBibUrl}}\nAfter");
                Assert.AreEqual(new RenderedEmailTemplate("Edition 012345678X", "Before\nAfter", "Before<br>After"), omitted);
            }
        }
        finally
        {
            system.LeapBibUrlPattern = original;
            await db.SaveChangesAsync();
        }
    }

    [TestMethod]
    [DataRow(false, "Catalog title 9001", "9780000000001")]
    [DataRow(true, "Verified purchase title", "SAVED-BIB")]
    public async Task StaffNoticeQueueRemindersUseAcceptedBibAndTaskFields(bool purchase, string title, string identifier)
    {
        var token = TestContext.CancellationToken;
        await using var fixture = await SeedPolarisQueueAsync();
        if (purchase)
        {
            await SetSavedPurchaseBibAsync(fixture, autoHold: false);
        }
        await using var db = await fixture.Contexts.CreateDbContextAsync(token);
        var system = await db.SystemSettings.SingleAsync(token);
        var original = system.LeapBibUrlPattern;
        var parent = await db.EmailTemplates.SingleAsync(row => row.OrganizationId == 1 &&
            row.TemplateKey == StaffEmailTemplateCatalog.AdditionalCopyReminder, token);
        var local = new EmailTemplate
        {
            OrganizationId = 2, SourceTemplateId = parent.Id, TemplateKey = parent.TemplateKey,
            BodyTemplate = parent.BodyTemplate + "\nEdition: {{publication}}\nAge: {{daysOpen}}\n{{researchLinks}}"
        };
        try
        {
            db.EmailTemplates.Add(local);
            system.LeapBibUrlPattern = "https://leap.example.test/#bib/{{bibid}}";
            db.Attach(fixture.Source);
            fixture.Source.ExactPublicationDate = new DateOnly(2027, 2, 1);
            await db.SaveChangesAsync(token);
            var command = purchase ? PurchaseTaskCommand(fixture.Source, reminder: true) : QueueCommand(fixture.Source, "additionalCopy", true);
            var result = await QueueService().ActionAsync(fixture.Actor, fixture.Source.Id, command, token);
            Assert.AreEqual("updated", result.Code);
            var queued = await db.EmailOutbox.AsNoTracking().SingleAsync(row =>
                row.BusinessKey == "additional-copy-reminder:" + result.AdditionalCopyRequestId, token);
            Assert.AreEqual($"Purchase reminder • Additional copy of {title}", queued.Subject);
            StringAssert.Contains(queued.BodyText!, $"Title: {title}\nAuthor / creator: Staff author\nFormat: book\nISBN/UPC: {identifier}\nBIB: 9001");
            StringAssert.Contains(queued.BodyText!, "View record in LEAP: https://leap.example.test/#bib/9001\nEdition: February 1, 2027\nAge: 0");
            StringAssert.Contains(queued.BodyHtml!, "<a href=\"https://leap.example.test/#bib/9001\">View record in LEAP</a><br>Edition: February 1, 2027<br>Age: 0");
            StringAssert.Contains(queued.BodyText!, "Search WorldCat: https://www.worldcat.org/search?q=" + title.Replace(" ", "%20"));
        }
        finally
        {
            await db.EmailTemplates.Where(row => row.Id == local.Id).ExecuteDeleteAsync();
            system.LeapBibUrlPattern = original;
            await db.SaveChangesAsync();
        }
    }

    [TestMethod]
    public async Task StaffNoticeDatesTrustAndEditionSurviveReassignmentAndTaskDetachment()
    {
        var token = TestContext.CancellationToken;
        timeProvider!.SetUtcNow(new DateTimeOffset(2026, 11, 6, 4, 59, 0, TimeSpan.Zero)); // Nov 5 in New York
        await using var fixture = await SeedPolarisQueueAsync("pending_hold", true);
        var admin = await ReadConfiguredSuperAdminAsync();
        using var client = await PolarisQueueClientAsync(admin);
        await using var db = await fixture.Contexts.CreateDbContextAsync(token);
        var source = await db.TitleRequests.SingleAsync(row => row.Id == fixture.Source.Id, token);
        var system = await db.SystemSettings.SingleAsync(token);
        var original = (system.StaffApplicationUrl, system.LeapBibUrlPattern);
        const string edition = "ISBN: {{identifier}}\nPublished: {{publication}}\n";
        const string details = "Age: {{daysOpen}}\nLEAP <record> & edition: {{leapBibUrl}}\n{{researchLinks}}";
        const string subject = "{{title}} • {{identifier}}";
        var bodies = new Dictionary<string, string>
        {
            ["staff_title_assignment"] = edition + "Submitted: {{submissionDate}}\nAssigned: {{assignmentDate}}\nHold: {{autoHold}}\n" + details,
            ["staff_additional_copy_reminder"] = edition + "Created: {{taskCreatedDate}}\n" + details,
            ["staff_additional_copy_assignment"] = edition + "Created: {{taskCreatedDate}}\nAssigned: {{assignmentDate}}\nRelated: {{requestId}}\n" + details + "\nTask: {{requestUrl}}"
        };
        var overrides = new List<EmailTemplate>();
        var catalog = await db.ExternalSearchProviders.SingleAsync(item => item.ProviderKey == "catalog_title_search", token);
        var customSearch = new ExternalSearchProviderOverride
        {
            LibraryOrganizationId = 2, ExternalSearchProviderId = catalog.Id, IsEnabled = true, Label = "Local <catalog>",
            UrlTemplate = "https://local.test/?id={{identifier}}&by={{author}}"
        };
        long? taskId = null;
        try
        {
            foreach (var (key, body) in bodies)
            {
                var parent = await db.EmailTemplates.SingleAsync(item => item.TemplateKey == key && item.OrganizationId == 1, token);
                overrides.Add(new() { TemplateKey = key, OrganizationId = 2, SourceTemplateId = parent.Id,
                    SubjectTemplate = subject, BodyTemplate = body });
            }
            db.EmailTemplates.AddRange(overrides);
            db.ExternalSearchProviderOverrides.Add(customSearch);
            system.StaffApplicationUrl = "https://staff.example.org/staff/";
            system.LeapBibUrlPattern = "https://leap.example.org/record/{{bibid}}?id={{bibid}}&view=bib";
            source.BibId = source.AutoVerifiedBibId = 123456;
            source.Title = "Example title";
            source.Author = "O'Brien & D’Arcy";
            source.Identifier = "012345678X";
            source.AutoVerifiedIdentifier = "012345678x"; // Positive BIB but mismatched evidence.
            source.ExactPublicationDate = new DateOnly(2026, 10, 15);
            await db.SaveChangesAsync(token);

            async Task<EmailOutbox> AssignAsync(long assignee)
            {
                var version = StaffVersion.Encode(source.RowVersion);
                var assigned = await QueueService().AssignAsync(admin, source.Id, new(version, assignee), token);
                Assert.AreEqual("updated", assigned.Code);
                await db.Entry(source).ReloadAsync(token);
                return await db.EmailOutbox.AsNoTracking().SingleAsync(row => row.TitleRequestId == source.Id &&
                    row.RecipientStaffUserId == assignee && row.MessageKind == "assignment", token);
            }

            var first = await AssignAsync(fixture.Actor.Id);
            StringAssert.Contains(first.BodyText!, "Submitted: November 5, 2026\nAssigned: November 5, 2026\nHold: Yes\nAge: 0");
            Assert.IsFalse(first.BodyHtml!.Contains("LEAP"));
            Assert.IsFalse(first.BodyText!.Contains("leap.example.org"));
            source.AutoVerifiedIdentifier = source.Identifier;
            await db.SaveChangesAsync(token);
            timeProvider.SetUtcNow(new DateTimeOffset(2026, 11, 6, 5, 1, 0, TimeSpan.Zero));
            var copies = factory!.Services.GetRequiredService<AdditionalCopyService>();
            var created = await copies.CreateAsync(fixture.Actor, source.Id, new(StaffVersion.Encode(source.RowVersion), true), token);
            Assert.AreEqual("created", created.Code);
            taskId = created.RequestId;
            var reminder = await db.EmailOutbox.AsNoTracking().SingleAsync(row => row.BusinessKey == $"additional-copy-reminder:{taskId}", token);
            StringAssert.Contains(reminder.BodyText!, "Created: November 6, 2026\nAge: 0");
            await db.Entry(source).ReloadAsync(token);
            timeProvider.SetUtcNow(new DateTimeOffset(2026, 11, 8, 4, 59, 0, TimeSpan.Zero)); // Nov 7
            var reassigned = await AssignAsync(admin.Id);
            StringAssert.Contains(reassigned.BodyText!, "Submitted: November 5, 2026\nAssigned: November 7, 2026\nHold: Yes\nAge: 2");
            using var response = await client.PostAsJsonAsync("/api/asap/staff/settings/email-preview",
                new { templateKey = "staff_title_assignment", subject, body = bodies["staff_title_assignment"], orgId = "2", completeExample = true }, token);
            response.EnsureSuccessStatusCode();
            Assert.AreEqual(new RenderedEmailTemplate(reassigned.Subject!, reassigned.BodyText!, reassigned.BodyHtml!),
                await response.Content.ReadFromJsonAsync<RenderedEmailTemplate>(token));

            var task = await db.AdditionalCopyRequests.SingleAsync(item => item.Id == taskId, token);
            source.Author = source.Identifier = source.Publication = "Different edition";
            source.ExactPublicationDate = null;
            source.BibId = 9999;
            task.SourceTitleRequestId = null;
            await db.SaveChangesAsync(token);
            var assignedTask = await copies.AssignAsync(admin, task.Id, new(StaffVersion.Encode(task.RowVersion), fixture.Actor.Id), token);
            Assert.AreEqual("updated", assignedTask.Code);
            var assignment = await db.EmailOutbox.AsNoTracking().SingleAsync(row => row.Id == assignedTask.DispatchOutboxId, token);
            Assert.IsNull(assignment.TitleRequestId);
            Assert.IsNull(assignment.MessageKind);
            StringAssert.Contains(assignment.BodyText!, "Created: November 6, 2026\nAssigned: November 7, 2026\nAge: 1");
            StringAssert.Contains(assignment.BodyText!, $"Task: https://staff.example.org/staff/?request={task.Id}&stage=additional_copies&scope=2");
            Assert.IsFalse(assignment.BodyText!.Contains("Related:"));
            Assert.IsFalse(assignment.BodyHtml!.Contains("Related:"));
            foreach (var mail in new[] { reminder, reassigned, assignment })
            {
                Assert.AreEqual("pending", mail.Status);
                Assert.AreEqual("Example title • 012345678X", mail.Subject);
                StringAssert.StartsWith(mail.BodyText!, "ISBN: 012345678X\nPublished: October 15, 2026\n");
                StringAssert.Contains(mail.BodyText!, "LEAP <record> & edition: https://leap.example.org/record/123456?id=123456&view=bib");
                StringAssert.Contains(mail.BodyHtml!, "<a href=\"https://leap.example.org/record/123456?id=123456&amp;view=bib\">LEAP &lt;record&gt; &amp; edition</a>");
                StringAssert.Contains(mail.BodyText!, "Local <catalog>: https://local.test/?id=012345678X&by=O%27Brien%20%26%20D%E2%80%99Arcy");
                StringAssert.Contains(mail.BodyHtml!, "<a href=\"https://local.test/?id=012345678X&amp;by=O%27Brien%20%26%20D%E2%80%99Arcy\">Local &lt;catalog&gt;</a>");
                Assert.IsFalse(mail.BodyText!.Contains(source.Barcode));
                Assert.IsFalse(mail.BodyText.Contains(source.Notes!));
            }
        }
        finally
        {
            await using var cleanup = await fixture.Contexts.CreateDbContextAsync();
            await DeleteOwnedEmailFixtureAsync(cleanup, cleanup.EmailOutbox.Where(row => row.TitleRequestId == source.Id));
            await cleanup.AdditionalCopyRequests.Where(row => row.Id == taskId).ExecuteDeleteAsync();
            var ids = overrides.Select(item => item.Id).ToArray();
            await cleanup.EmailTemplates.Where(row => ids.Contains(row.Id)).ExecuteDeleteAsync();
            await cleanup.ExternalSearchProviderOverrides.Where(row => row.LibraryOrganizationId == 2 && row.ExternalSearchProviderId == catalog.Id).ExecuteDeleteAsync();
            var settings = await cleanup.SystemSettings.SingleAsync();
            (settings.StaffApplicationUrl, settings.LeapBibUrlPattern) = original;
            await cleanup.SaveChangesAsync();
        }
    }
}
