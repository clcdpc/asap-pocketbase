using System.Net;
using System.Net.Http.Json;
using Asap.Tests.Email;
using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Testing;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    private const string PreviewEndpoint = "/api/asap/staff/settings/email-preview";

    private async Task<RenderedEmailTemplate> PreviewDraftAsync(HttpClient client, string orgId, bool completeExample,
        string templateKey, string subject, string body, bool? autoAssigned = null)
    {
        var token = TestContext.CancellationToken;
        object draft = autoAssigned is null
            ? new { orgId, completeExample, templateKey, subject, body }
            : new { orgId, completeExample, templateKey, subject, body, autoAssigned };
        using var response = await client.PostAsJsonAsync(PreviewEndpoint, draft, token);
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<RenderedEmailTemplate>(token))!;
    }

    [TestMethod]
    public async Task PatronSubmissionRequiredContentUsesRawTextAndRejectsBlankUpdatesWithoutChangingVersions()
    {
        const string key = "suggestion_submitted";
        var token = TestContext.CancellationToken;
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, await ReadConfiguredSuperAdminAsync());
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var templates = db.EmailTemplates.AsNoTracking().Where(row => row.OrganizationId == 1 && row.TemplateKey == key);
        var original = await templates.SingleAsync(token);
        var audit = await ReadAuditHighWatermarkAsync();
        var outbox = await db.EmailOutbox.CountAsync(token);
        try
        {
            foreach (var role in new[] { "subject", "body" })
            {
                foreach (var (value, valid) in new[] { ("\u0085", false), ("\uFEFF", true), ("\u00A0", false), ("A", true) })
                {
                    var before = await templates.SingleAsync(token);
                    using var settings = await ReadSettingsDocumentAsync(client, "system");
                    var subject = role == "subject" ? value : before.SubjectTemplate!;
                    var body = role == "body" ? value : before.BodyTemplate!;
                    await PreviewDraftAsync(client, "system", true, key, subject, body);
                    CollectionAssert.AreEqual(before.RowVersion, (await templates.SingleAsync(token)).RowVersion);
                    var edit = new Dictionary<string, string> { ["templateKey"] = key, [role] = value };
                    using var response = await client.PostAsJsonAsync("/api/asap/staff/settings", new
                    {
                        orgId = "system",
                        version = settings.RootElement.GetProperty("version").GetString(),
                        templates = new[] { edit }
                    }, token);
                    var result = await response.Content.ReadAsStringAsync(token);
                    Assert.AreEqual(valid ? HttpStatusCode.OK : HttpStatusCode.BadRequest, response.StatusCode, result);
                    if (!valid)
                    {
                        StringAssert.Contains(result, "requires both subject and body content");
                    }
                    var saved = await templates.SingleAsync(token);
                    Assert.AreEqual(valid ? subject : before.SubjectTemplate, saved.SubjectTemplate);
                    Assert.AreEqual(valid ? body : before.BodyTemplate, saved.BodyTemplate);
                    Assert.AreEqual(!valid, before.RowVersion.SequenceEqual(saved.RowVersion));
                }
            }
            Assert.AreEqual(outbox, await db.EmailOutbox.CountAsync(token));
            Assert.HasCount(0, dispatcher!.EnqueuedIds);
        }
        finally
        {
            await ExecuteNonQueryAsync("""
                UPDATE [asap].[EmailTemplate] SET [SubjectTemplate] = @subject, [BodyTemplate] = @body WHERE [Id] = @id;
                DELETE FROM [asap].[AdministrativeAudit] WHERE [Id] > @audit;
                """, ("@subject", original.SubjectTemplate!), ("@body", original.BodyTemplate!), ("@id", original.Id), ("@audit", audit));
        }
    }

    [TestMethod]
    public async Task EmailPreviewReadCancellationDoesNotChangeWritesOrHideOtherFailures()
    {
        var aborted = new CancellationToken(canceled: true);
        var middleware = new StaffReadCancellationMiddleware(context => throw new OperationCanceledException(context.RequestAborted));
        var context = new DefaultHttpContext { RequestAborted = aborted };
        foreach (var (method, path) in new[] { ("POST", "/api/asap/staff/settings"), ("POST", "/api/asap/staff/settings/reset"),
            ("PUT", PreviewEndpoint), ("GET", PreviewEndpoint), ("POST", PreviewEndpoint + "/"), ("POST", PreviewEndpoint + "-save") })
        {
            context.Request.Method = method;
            context.Request.Path = path;
            await Assert.ThrowsAsync<OperationCanceledException>(() => middleware.InvokeAsync(context));
        }
        context.Request.Path = PreviewEndpoint;
        context.Request.QueryString = new QueryString("?save=1");
        await Assert.ThrowsAsync<OperationCanceledException>(() => middleware.InvokeAsync(context));
        context.Request.QueryString = QueryString.Empty;
        context.RequestAborted = CancellationToken.None;
        await Assert.ThrowsAsync<OperationCanceledException>(() => middleware.InvokeAsync(context));
        context.RequestAborted = aborted;
        var failure = new StaffReadCancellationMiddleware(_ => throw new InvalidOperationException());
        await Assert.ThrowsAsync<InvalidOperationException>(() => failure.InvokeAsync(context));
        await middleware.InvokeAsync(context);
        Assert.AreEqual(StatusCodes.Status499ClientClosedRequest, context.Response.StatusCode);
    }

    [TestMethod]
    public async Task EmailPreviewRequiresTheSelectedSettingsScopeForEveryFamily()
    {
        var super = await ReadConfiguredSuperAdminAsync();
        var actor = await CreateCorrectiveStaffAsync(super, StaffRole.Admin, 2);
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, super.EntraTenantId, actor.NormalizedUserPrincipalName!);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        try
        {
            foreach (var key in new[] { "hold_placed", "rejected", "staff_weekly_summary", "staff_title_assignment",
                "staff_purchase_reminder", "staff_additional_copy_reminder", "staff_automatic_assignment", "staff_new_patron_request" })
            {
                foreach (var (orgId, expected) in new[] { ("system", HttpStatusCode.Forbidden),
                    ("99331", HttpStatusCode.Forbidden), ("bad", HttpStatusCode.BadRequest), ("2", HttpStatusCode.OK) })
                {
                    using var response = await client.PostAsJsonAsync(PreviewEndpoint,
                        new { templateKey = key, subject = "Draft", body = "Draft", orgId }, TestContext.CancellationToken);
                    Assert.AreEqual(expected, response.StatusCode, $"{key} / {orgId}");
                }
            }
        }
        finally
        {
            await DeactivateCorrectiveStaffAsync(actor.Id);
        }
    }

    [TestMethod]
    [DataRow(true, true, "Auto-assigned to Casey Reed")]
    [DataRow(false, true, "Auto-assigned")]
    [DataRow(true, false, "Unclaimed")]
    [DataRow(false, false, "Unclaimed")]
    public async Task EmailPreviewSeparatesAssignmentFromOptionalDetails(bool complete, bool autoAssigned, string assignment)
    {
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, await ReadConfiguredSuperAdminAsync());
        foreach (var scope in new[] { "system", "2" })
        {
            var actual = await PreviewDraftAsync(client, scope, complete, "staff_new_patron_request",
                "{{assignmentStatus}} • {{title}}", "Assignment: {{assignmentStatus}}\nEdition: {{publication}}\nHold: {{autoHold}}", autoAssigned);
            var text = "Assignment: " + assignment + (complete ? "\nEdition: October 15, 2026\nHold: Yes" : "\nHold: No");
            Assert.AreEqual(new RenderedEmailTemplate(assignment + " • Example title", text, text.Replace("\n", "<br>")), actual, scope);
        }
    }

    [TestMethod]
    public async Task EmailPreviewRejectsAssignmentChoicesOnUnrelatedTemplates()
    {
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, await ReadConfiguredSuperAdminAsync());
        foreach (var templateKey in new[] { "staff_automatic_assignment", "staff_title_assignment", "suggestion_submitted", "staff_weekly_summary" })
        {
            using var response = await client.PostAsJsonAsync(PreviewEndpoint,
                new { orgId = "2", templateKey, subject = "Draft", body = "Draft", autoAssigned = false }, TestContext.CancellationToken);
            Assert.AreEqual(HttpStatusCode.BadRequest, response.StatusCode, templateKey);
        }
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task EmailPreviewUsesFictionalDeliveryInputsAndLeavesSettingsAndQueuesAlone(bool complete)
    {
        var token = TestContext.CancellationToken;
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, actor);
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var system = await db.SystemSettings.SingleAsync(token);
        var originals = (system.StaffApplicationUrl, system.LeapBibUrlPattern);
        const string url = "https://settings.example.org/staff/";
        try
        {
            system.StaffApplicationUrl = url;
            system.LeapBibUrlPattern = "https://catalog.example.org/#/bib/{{bibid}}";
            await db.SaveChangesAsync(token);
            var versions = await db.EmailTemplates.AsNoTracking().OrderBy(t => t.Id).Select(t => t.RowVersion).ToArrayAsync(token);
            var audit = await ReadAuditHighWatermarkAsync();
            var count = await db.EmailOutbox.CountAsync(token);
            var history = await db.EmailDeliveryEvents.CountAsync(token);
            var dispatch = dispatcher!.EnqueuedIds.ToArray();
            var sender = (RecordingEmailSender)factory!.Services.GetRequiredService<IEmailSender>();
            var sent = sender.Envelopes.Count;
            var provider = factory.Services.GetRequiredService<DeterministicTestingPatronProvider>();
            var calls = provider.Calls.ToArray();
            Assert.AreEqual(13, BuiltInEmailTemplateExpectations.All.Length + BuiltInEmailTemplateExpectations.Staff.Length);
            foreach (var scope in new[] { "system", "2" })
            {
                using var before = await ReadSettingsDocumentAsync(client, scope);
                var library = scope == "system" ? "Library Two" : "Test Library";
                var patron = new PatronSnapshot(7, complete ? "00000000000000" : "1234", null,
                    complete ? "Alex" : null, complete ? "Reader" : null, null, null, 3, 3, "Home", null);
                var values = new PatronEmailRequestValues(2, library, complete, url, 9007199254740993,
                    new DateOnly(2026, 11, 5), complete ? "North Branch" : null, complete, complete ? "South Branch" : null,
                    complete ? "012345678X" : null, complete ? "Coming soon" : null);
                foreach (var stock in BuiltInEmailTemplateExpectations.All)
                {
                    var expected = PatronEmailTemplateRenderer.Render(new EffectiveEmailTemplate(stock.Key, stock.Subject, stock.Body),
                        patron, "Example title", complete ? "Example creator" : null, "Video Game", patron.Barcode, values);
                    var actual = await PreviewDraftAsync(client, scope, complete, stock.Key, stock.Subject, stock.Body);
                    Assert.AreEqual(expected, actual, stock.Key);
                    Assert.IsFalse(actual.BodyText.Contains("{{"));
                }
                var draft = await PreviewDraftAsync(client, scope, complete, "suggestion_submitted",
                    "{{publication}} {{autoHold}}", "Edition: {{identifier}}\nPickup: {{preferredPickupLocation}}\nCard: {{maskedBarcode}}\nEnd");
                Assert.AreEqual(complete ? "Coming soon Yes" : "No", draft.Subject);
                Assert.AreEqual(complete ? "Edition: 012345678X\nPickup: South Branch\nCard: ••••0000\nEnd" : "End", draft.BodyText);
                var missing = await PreviewDraftAsync(client, scope, complete, "hold_placed", "{{pickupLocation}}", "{{pickupLocation}}");
                Assert.AreEqual(complete ? new RenderedEmailTemplate("North Branch", "North Branch", "North Branch")
                    : new RenderedEmailTemplate("", "", ""), missing);

                // Only rejection subjects are trimmed before the optional by-author phrase is removed.
                var byTitle = complete ? "By Example creator • Example title" : "By  • Example title";
                foreach (var (subject, expected) in new[]
                {
                    (" by {{author}} ", complete ? "by Example creator" : "by"),
                    ("\u0085By {{author}} • {{title}}", byTitle),
                    ("By {{author}} • {{title}}", byTitle),
                    (" {{title}} by {{author}} ", complete ? "Example title by Example creator" : "Example title"),
                    ("\uFEFF By {{author}} • {{title}}", complete ? "\uFEFF By Example creator • Example title" : "\uFEFF • Example title"),
                    ("{{author}}", complete ? "Example creator" : ""),
                    ("\u0085", "")
                })
                {
                    var rejection = await PreviewDraftAsync(client, scope, complete, "rejected", subject, " by {{author}} / {{title}} ");
                    var body = complete ? " by Example creator / Example title " : " / Example title ";
                    Assert.AreEqual(new RenderedEmailTemplate(expected, body, body), rejection, subject);
                }
                var ordinary = await PreviewDraftAsync(client, scope, complete, "purchase_approved", " by {{author}}", "Decision");
                Assert.AreEqual(complete ? "by Example creator" : "", ordinary.Subject);

                var request = scope == "system" ? 1 : 2;
                var providers = await PatronConfigurationService.LoadExternalSearchProvidersAsync(db, [request], token);
                const string title = "Example title", identifier = "012345678X", id = "9007199254740993", task = "9007199254740994";
                var author = complete ? "O'Brien & D’Arcy" : null;
                var weekly = new StaffEmailWeeklyValues(request, url, "Casey Staff", library,
                    new DateTime(2026, 11, 5), new DateTime(2026, 11, 12),
                    complete ? 1 : 0, complete ? [new(id, 2, title, author, null, false, "suggestion")] : [],
                    1, [new("9007199254740995", 2, "Example purchase", null, null, false, "outstanding_purchase")],
                    complete ? 1 : 0, complete ? [new(task, 2, "Example copy", null, "123456", true, "additional_copies")] : [],
                    complete ? new(1, 0, 12) : new(0, 0, null), complete ? new(0, 1, 0) : new(0, 0, null));
                foreach (var stock in BuiltInEmailTemplateExpectations.Staff)
                {
                    var template = new EffectiveStaffEmailTemplate(stock.Key, stock.Subject, stock.Body, false);
                    var isTask = stock.Key.StartsWith("staff_additional_copy_", StringComparison.Ordinal);
                    var isReminder = stock.Key is "staff_purchase_reminder" or "staff_additional_copy_reminder";
                    var created = new DateOnly(2026, 11, isTask ? 6 : 5);
                    var notified = complete ? new DateOnly(2026, 11, 7) : created;
                    var expected = stock.Key == "staff_weekly_summary"
                        ? StaffEmailTemplateRenderer.RenderWeekly(template, weekly)
                        : StaffEmailTemplateRenderer.RenderRequest(template, new StaffEmailRequestValues(
                            2, url, "Casey Staff", isReminder ? "Casey Staff" : "Morgan Staff", "Casey Staff", library,
                            isTask && !complete ? null : id, isTask ? task : null,
                            stock.Key == "staff_purchase_reminder" ? "outstanding_purchase" : "suggestion",
                            isTask || complete ? "123456" : null, title, author, "Print",
                            StaffSearchProvider.Resolve(providers[request], title, identifier, author))
                        {
                            CreatedDate = created, NotificationDate = notified, AssignmentDate = notified,
                            Identifier = identifier, ExactPublicationDate = complete ? new DateOnly(2026, 10, 15) : null,
                            AssignmentStatus = complete ? "Auto-assigned to Casey Reed" : "Unclaimed",
                            AutoHold = complete, TrustedBibId = complete ? 123456 : null, LeapBibUrlPattern = system.LeapBibUrlPattern
                        });
                    var actual = await PreviewDraftAsync(client, scope, complete, stock.Key, stock.Subject, stock.Body);
                    Assert.AreEqual(expected, actual, stock.Key);
                    Assert.IsFalse(actual.BodyText.Contains("{{"));
                    if (isReminder)
                    {
                        const string names = "{{recipientName}} / {{actorName}}";
                        const string self = "Casey Staff / Casey Staff";
                        var reminder = await PreviewDraftAsync(client, scope, complete, stock.Key, names, names);
                        Assert.AreEqual(new RenderedEmailTemplate(self, self, self), reminder, stock.Key);
                    }
                }
                var lists = new EffectiveStaffEmailTemplate("staff_weekly_summary", "{{submissionCount}}/{{purchaseCount}}/{{additionalCopyCount}}",
                    "{{submissionItems}}\n{{purchaseItems}}\n{{additionalCopyItems}}", false);
                var recent = await PreviewDraftAsync(client, scope, complete, "staff_weekly_summary", lists.Subject, lists.Body);
                Assert.AreEqual(StaffEmailTemplateRenderer.RenderWeekly(lists, weekly), recent);
                Assert.AreEqual(complete ? "1/1/1" : "0/1/0", recent.Subject);
                var purchase = "1. Example purchase\nView request: " + url + "?request=9007199254740995&stage=outstanding_purchase&scope=2";
                Assert.AreEqual(complete
                    ? "1. Example title — O'Brien & D’Arcy\nView request: " + url + "?request=9007199254740993&stage=suggestion&scope=2\n" +
                      purchase + "\n1. Example copy — 123456\nView task: " + url + "?request=9007199254740994&stage=additional_copies&scope=2"
                    : "None\n" + purchase + "\nNone", recent.BodyText);
                using var current = await ReadSettingsDocumentAsync(client, scope);
                Assert.AreEqual(before.RootElement.GetProperty("version").GetString(),
                    current.RootElement.GetProperty("version").GetString(), scope);
            }
            Assert.AreEqual(audit, await ReadAuditHighWatermarkAsync());
            var after = await db.EmailTemplates.AsNoTracking().OrderBy(t => t.Id).Select(t => t.RowVersion).ToArrayAsync(token);
            CollectionAssert.AreEqual(versions.Select(Convert.ToHexString).ToArray(), after.Select(Convert.ToHexString).ToArray());
            Assert.AreEqual(count, await db.EmailOutbox.CountAsync(token));
            Assert.AreEqual(history, await db.EmailDeliveryEvents.CountAsync(token));
            CollectionAssert.AreEqual(dispatch, dispatcher.EnqueuedIds.ToArray());
            Assert.AreEqual(sent, sender.Envelopes.Count);
            CollectionAssert.AreEqual(calls, provider.Calls.ToArray());
        }
        finally
        {
            (system.StaffApplicationUrl, system.LeapBibUrlPattern) = originals;
            await db.SaveChangesAsync();
        }
    }
}
