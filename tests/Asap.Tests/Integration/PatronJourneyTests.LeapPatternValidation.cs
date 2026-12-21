using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    public async Task LeapPatternValidationRejectsWholeMixedSaveAndPreservesOmittedLegacyValues()
    {
        using var client = factory!.CreateClient();
        var actor = await ReadConfiguredSuperAdminAsync();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var contexts = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var initial = await contexts.CreateDbContextAsync();
        var system = await initial.SystemSettings.SingleAsync();
        var originalBib = system.LeapBibUrlPattern;
        var originalPatron = system.LeapPatronUrlPattern;
        var token = TestContext.CancellationToken;
        var originalMessage = system.MisconfiguredMessage;
        var workflow = await initial.WorkflowSettings.AsNoTracking().SingleAsync(row => row.OrganizationId == 1, token);
        var key = "rejection:invalid_leap_" + Guid.NewGuid().ToString("N");
        try
        {
            using var before = await ReadSettingsDocumentAsync(client, "system");
            var auditBefore = await ReadAuditHighWatermarkAsync();
            foreach (var (field, pattern) in new[]
            {
                ("leapBibUrlPattern", "https://leap.example.org/no-token"),
                ("leapBibUrlPattern", "javascript:alert('{{bibid}}')"),
                ("leapBibUrlPattern", "https:leap.example.org/{{bibid}}"),
                ("leapBibUrlPattern", "https://user:secret@leap.example.org/{{bibid}}"),
                ("leapBibUrlPattern", "https://leap.example.org/{{bibid}}/{{unknown}}"),
                ("leapBibUrlPattern", "https://leap.example.test/#bib/{{bibid}}?item={{identifier}}"),
                ("leapBibUrlPattern", "https://leap.example.test/#bib/{{bibid}}?item={{title}}"),
                ("leapBibUrlPattern", "https://leap.example.test/#bib/{{bibid}}?item={{author}}"),
                ("leapBibUrlPattern", "https://leap.example.test/#bib/{{bibid}}?item={{patron-id}}"),
                ("leapBibUrlPattern", "https://leap.example.test/#bib/{{bibid}}?item={{patronId}}"),
                ("leapBibUrlPattern", "https://leap.example.test/{{{bibid}}}"),
                ("leapBibUrlPattern", "https://leap.example.test/{{bibid}}/{other}"),
                ("leapBibUrlPattern", "https://{{bibid}}.example.test/"),
                ("leapBibUrlPattern", "https://@leap.example.test/{{bibid}}"),
                ("leapBibUrlPattern", "https://leap..example.test/#bib/{{bibid}}"),
                ("leapBibUrlPattern", "https://leap.０/#bib/{{bibid}}"),
                ("leapBibUrlPattern", "https://xn--abc.test/#bib/{{bibid}}"),
                ("leapBibUrlPattern", "https://leap\u200E.example.test/#bib/{{bibid}}"),
                ("leapBibUrlPattern", "https://leap\uFF20.example.test/#bib/{{bibid}}"),
                ("leapBibUrlPattern", "https://leap\uFF0F.example.test/#bib/{{bibid}}"),
                ("leapBibUrlPattern", "https://[::1]x/#bib/{{bibid}}"),
                ("leapBibUrlPattern", "https://[::ffff:192.0.2.012]/#bib/{{bibid}}"),
                ("leapBibUrlPattern", "https://[::ffff:192.0.2.09]/#bib/{{bibid}}"),
                ("leapPatronUrlPattern", "https://leap.example.org/{{bibid}}"),
                ("leapPatronUrlPattern", "data:text/plain,{{patron-id}}"),
                ("leapPatronUrlPattern", "https://{{patron-id}}" + "\r\n" + "bad")
            })
            {
                using var rejected = await client.PostAsJsonAsync("/api/asap/staff/settings", new
                {
                    orgId = "system", version = before.RootElement.GetProperty("version").GetString(),
                    systemSettings = new Dictionary<string, object?> { [field] = pattern },
                    workflow = new { suggestionLimitMessage = "Forbidden partial mutation" },
                    templates = new[] { new { key, name = "Forbidden partial template", subject = "Subject", body = "Body" } }
                });
                Assert.AreEqual(HttpStatusCode.BadRequest, rejected.StatusCode, await rejected.Content.ReadAsStringAsync());
                using var reloaded = await ReadSettingsDocumentAsync(client, "system");
                Assert.AreEqual(before.RootElement.GetProperty("version").GetString(), reloaded.RootElement.GetProperty("version").GetString());
                Assert.AreEqual(auditBefore, await ReadAuditHighWatermarkAsync());
                Assert.AreEqual(0, await initial.EmailTemplates.CountAsync(item => item.TemplateKey == key));
                var unchanged = await initial.SystemSettings.AsNoTracking().SingleAsync(token);
                Assert.AreEqual(originalBib, unchanged.LeapBibUrlPattern);
                Assert.AreEqual(originalPatron, unchanged.LeapPatronUrlPattern);
                CollectionAssert.AreEqual(system.RowVersion, unchanged.RowVersion);
                var unchangedWorkflow = await initial.WorkflowSettings.AsNoTracking().SingleAsync(row => row.OrganizationId == 1, token);
                Assert.AreEqual(workflow.SuggestionLimitMessage, unchangedWorkflow.SuggestionLimitMessage);
            }

            foreach (var (bib, patron) in new (string?, string?)[]
            {
                (" https://leap.example.org/#bib/{{bibid}}/{{bibid}} ", "http://leap.example.org/#patron/{{patron-id}}"),
                ("http://leap.example.org/{{bibid}}", "https://leap.example.org/{{patronId}}/{{patronId}}"),
                ("https://[::ffff:192.0.2.12]:8443/#bib/{{bibid}}", null),
                ("https://[2001:db8::0001]/#bib/{{bibid}}", null),
                ("", "   "), (null, null)
            })
            {
                using var current = await ReadSettingsDocumentAsync(client, "system");
                using var saved = await SaveSettingsDocumentAsync(client, current.RootElement, "system",
                    new Dictionary<string, object?> { ["systemSettings"] = new { leapBibUrlPattern = bib, leapPatronUrlPattern = patron } });
                await using var read = await contexts.CreateDbContextAsync();
                var persisted = await read.SystemSettings.AsNoTracking().SingleAsync();
                Assert.AreEqual(string.IsNullOrWhiteSpace(bib) ? null : bib.Trim(), persisted.LeapBibUrlPattern);
                Assert.AreEqual(string.IsNullOrWhiteSpace(patron) ? null : patron.Trim(), persisted.LeapPatronUrlPattern);
            }

            const string historical = " https://leap.example.test/#bib/{{bibid}}?item={{title}} ";
            await using (var legacyWrite = await contexts.CreateDbContextAsync())
            {
                var legacyRow = await legacyWrite.SystemSettings.SingleAsync();
                legacyRow.LeapBibUrlPattern = historical;
                legacyRow.LeapPatronUrlPattern = "legacy patron pattern";
                await legacyWrite.SaveChangesAsync();
            }
            using var legacy = await ReadSettingsDocumentAsync(client, "system");
            using var omitted = await SaveSettingsDocumentAsync(client, legacy.RootElement, "system",
                new Dictionary<string, object?> { ["systemSettings"] = new { misconfiguredMessage = "Other edit" } });
            await using var legacyRead = await contexts.CreateDbContextAsync();
            var preserved = await legacyRead.SystemSettings.AsNoTracking().SingleAsync();
            Assert.AreEqual("Other edit", preserved.MisconfiguredMessage);
            Assert.AreEqual(historical, preserved.LeapBibUrlPattern);
            Assert.AreEqual("legacy patron pattern", preserved.LeapPatronUrlPattern);
            const string body = "Record: {{leapBibUrl}}\nKeep";
            var missing = await PreviewDraftAsync(client, "system", true, "staff_purchase_reminder", "Test", body);
            Assert.AreEqual("Keep", missing.BodyText);
            const string replacement = "https://leap.example.test/#bib/{{bibid}}?item={{bibid}}";
            using var reloadedLegacy = await ReadSettingsDocumentAsync(client, "system");
            Assert.AreEqual(historical, reloadedLegacy.RootElement.GetProperty("stored").GetProperty("systemSettings")
                .GetProperty("leapBibUrlPattern").GetString());
            using var replaced = await SaveSettingsDocumentAsync(client, reloadedLegacy.RootElement, "system",
                new Dictionary<string, object?> { ["leapBibUrlPattern"] = replacement });
            Assert.AreEqual(replacement, (await legacyRead.SystemSettings.AsNoTracking().SingleAsync(token)).LeapBibUrlPattern);
            var preview = await PreviewDraftAsync(client, "system", true, "staff_purchase_reminder", "Test", body);
            Assert.AreEqual("Record: https://leap.example.test/#bib/123456?item=123456\nKeep", preview.BodyText);

            foreach (var (host, suffix) in new[] { ("leap.example.test", "\uFEFF"), ("leap.example.test", "%EF%BB%BF"),
                ("leap\uFEFF.example.test", "\uFEFF") })
            {
                var pattern = "https://" + host + "/#bib/{{bibid}}";
                using var current = await ReadSettingsDocumentAsync(client, "system");
                using var saved = await SaveSettingsDocumentAsync(client, current.RootElement, "system",
                    new Dictionary<string, object?> { ["systemSettings"] = new { leapBibUrlPattern = pattern + suffix } });
                var persisted = await legacyRead.SystemSettings.AsNoTracking().SingleAsync(token);
                Assert.AreEqual(pattern + suffix, persisted.LeapBibUrlPattern);
                var literal = await PreviewDraftAsync(client, "system", true, "staff_purchase_reminder", "Test", body);
                Assert.AreEqual("Record: https://leap.example.test/#bib/123456%EF%BB%BF\nKeep", literal.BodyText);
            }
        }
        finally
        {
            await using var restore = await contexts.CreateDbContextAsync();
            var row = await restore.SystemSettings.SingleAsync();
            row.LeapBibUrlPattern = originalBib;
            row.LeapPatronUrlPattern = originalPatron;
            row.MisconfiguredMessage = originalMessage;
            await restore.SaveChangesAsync();
        }
    }
}
