using System.Net;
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
    [TestMethod]
    [DataRow(StaffEmailTemplateCatalog.TitleAssignment, "Review this suggestion")]
    [DataRow(StaffEmailTemplateCatalog.NewPatronRequest, "Review suggestion in ASAP")]
    [DataRow(StaffEmailTemplateCatalog.PurchaseReminder, "Open purchase in ASAP")]
    [DataRow(StaffEmailTemplateCatalog.AdditionalCopyReminder, "Open task in ASAP")]
    [DataRow(StaffEmailTemplateCatalog.AdditionalCopyAssignment, "Open task in ASAP")]
    [DataRow(StaffEmailTemplateCatalog.WeeklySummary, "View suggestions")]
    public async Task StaffEmailPreviewsMatchDeliveryRenderingForSystemAndLibraryLabels(string key, string label)
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));

        var weekly = key == StaffEmailTemplateCatalog.WeeklySummary;
        string Body(string wording) => weekly
            ? "Orders: {{purchaseCount}}\n" + wording + ": {{submissionQueueUrl}}"
            : "Written by: {{author}}\nMedia: {{format}}\n" + wording + ": {{requestUrl}}";
        var libraryLabel = "Library & staff: " + label;
        await using var context = await factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync();
        await using var transaction = await context.Database.BeginTransactionAsync();
        var system = await context.EmailTemplates.SingleAsync(item => item.OrganizationId == 1 && item.TemplateKey == key);
        system.SubjectTemplate = "Notice for {{recipientName}}";
        system.BodyTemplate = Body(label);
        context.EmailTemplates.Add(new EmailTemplate
        {
            OrganizationId = 2, SourceTemplateId = system.Id, TemplateKey = key, BodyTemplate = Body(libraryLabel)
        });
        await context.SaveChangesAsync();
        var systemTemplate = await StaffEmailTemplateCatalog.LoadEffectiveAsync(context, 1, key, CancellationToken.None);
        var libraryTemplate = await StaffEmailTemplateCatalog.LoadEffectiveAsync(context, 2, key, CancellationToken.None);
        await transaction.RollbackAsync();

        const string staffUrl = "https://staff.example.org/staff/";
        const string requestId = "9007199254740993", taskId = "9007199254740994";
        var task = key is StaffEmailTemplateCatalog.AdditionalCopyAssignment or StaffEmailTemplateCatalog.AdditionalCopyReminder;
        var stage = key == StaffEmailTemplateCatalog.PurchaseReminder ? "outstanding_purchase" : "suggestion";
        foreach (var (template, wording) in new[] { (systemTemplate, label), (libraryTemplate, libraryLabel) })
        {
            Assert.IsNotNull(template);
            Assert.AreEqual(Body(wording), template.Body);
            var delivery = weekly
                ? StaffEmailTemplateRenderer.RenderWeekly(template, new StaffEmailWeeklyValues(
                    2, staffUrl, "Casey Staff", "Library Two", new DateTime(2026, 11, 5), new DateTime(2026, 11, 12),
                    1, [new(requestId, 2, "Example title", null, null, false, "suggestion")],
                    0, [], 1, [new(taskId, 2, "Example copy", null, "123456", true, "additional_copies")]))
                : StaffEmailTemplateRenderer.RenderRequest(template, new StaffEmailRequestValues(
                    2, staffUrl, "Casey Staff", "Morgan Staff", "Casey Staff", "Library Two", requestId,
                    task ? taskId : null, stage, task ? "123456" : null, "Example title", null, "Print"));
            var url = weekly ? staffUrl + "?stage=submitted&scope=2"
                : task ? staffUrl + "?request=9007199254740994&stage=additional_copies&scope=2"
                : staffUrl + "?request=9007199254740993&stage=" + stage + "&scope=2";
            var detail = weekly ? "Orders: 0" : "Media: Print";
            Assert.AreEqual("Notice for Casey Staff", delivery.Subject);
            Assert.AreEqual($"{detail}\n{wording}: {url}", delivery.BodyText);
            Assert.AreEqual($"{detail}<br><a href=\"{url.Replace("&", "&amp;")}\">{wording.Replace("&", "&amp;")}</a>", delivery.BodyHtml);

            using var response = await client.PostAsJsonAsync("/api/asap/staff/settings/email-preview",
                new { template.TemplateKey, template.Subject, template.Body });
            response.EnsureSuccessStatusCode();
            Assert.AreEqual(delivery, await response.Content.ReadFromJsonAsync<RenderedEmailTemplate>());
        }
    }

    [TestMethod]
    public async Task StaffTemplateRequiredContentRejectsWhitespaceAndPersistsExactNonblankTextInBothScopes()
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var token = TestContext.CancellationToken;
        await using var context = await factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>()
            .CreateDbContextAsync(token);
        const string key = StaffEmailTemplateCatalog.WeeklySummary;
        var templates = context.EmailTemplates.AsNoTracking().Where(item => item.TemplateKey == key);
        var system = await templates.SingleAsync(item => item.OrganizationId == 1, token);
        var libraryId = await ReserveSettingsCourseLibraryIdAsync();
        var auditBefore = await ReadAuditHighWatermarkAsync();
        await UpsertTestOrganizationAsync(libraryId, "Staff template content", "STC");
        try
        {
            foreach (var org in new[] { 1, libraryId })
            {
                var scope = org == 1 ? "system" : org.ToString(System.Globalization.CultureInfo.InvariantCulture);
                var sourceId = org == 1 ? (long?)null : system.Id;
                foreach (var (subject, body, valid) in new[]
                {
                    ("A", "\uFEFF", true), ("\u0085", "A", false), ("A", "\u0085", false),
                    ("\u00A0", "A", false), ("A", "\u00A0", false), ("\uFEFF", "A", true),
                    (" \u0085\uFEFF\u00A0 ", "\r\n\uFEFF\r\n", true)
                })
                {
                    using var current = await ReadSettingsDocumentAsync(client, scope);
                    var previous = await templates.SingleOrDefaultAsync(item => item.OrganizationId == org, token);
                    using var response = await client.PostAsJsonAsync("/api/asap/staff/settings", new
                    {
                        orgId = scope,
                        version = current.RootElement.GetProperty("version").GetString(),
                        templates = new[] { new { templateKey = key, sourceTemplateId = sourceId, subject, body } }
                    }, token);
                    using var result = JsonDocument.Parse(await response.Content.ReadAsStringAsync(token));
                    var stored = await templates.SingleAsync(item => item.OrganizationId == org, token);
                    if (!valid)
                    {
                        Assert.AreEqual(HttpStatusCode.BadRequest, response.StatusCode);
                        Assert.AreEqual("settings_invalid", result.RootElement.GetProperty("code").GetString());
                        StringAssert.Contains(result.RootElement.GetProperty("message").GetString()!, org == 1
                            ? "requires both subject and body content" : "subject and body are required");
                        CollectionAssert.AreEqual(previous!.RowVersion, stored.RowVersion);
                        continue;
                    }

                    Assert.AreEqual(HttpStatusCode.OK, response.StatusCode, result.RootElement.ToString());
                    Assert.AreEqual("saved", result.RootElement.GetProperty("code").GetString());
                    Assert.AreEqual(sourceId, stored.SourceTemplateId);
                    Assert.AreEqual(subject, stored.SubjectTemplate);
                    Assert.AreEqual(body, stored.BodyTemplate);
                }
            }
        }
        finally
        {
            await ExecuteNonQueryAsync("""
                DELETE FROM [asap].[AdministrativeAudit] WHERE [Id] > @auditBefore;
                DELETE FROM [asap].[EmailTemplate] WHERE [OrganizationId] = @library;
                DELETE FROM [asap].[Organization] WHERE [Id] = @library;
                UPDATE [asap].[EmailTemplate] SET [SubjectTemplate] = @subject, [BodyTemplate] = @body WHERE [Id] = @id;
                """, ("@auditBefore", auditBefore), ("@library", libraryId), ("@id", system.Id),
                ("@subject", system.SubjectTemplate!), ("@body", system.BodyTemplate!));
        }
    }

    [TestMethod]
    public async Task StaffEmailTemplatesUseLibraryOverridesAndRejectInvalidOrUnauthorizedWrites()
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));

        var libraryId = await ReserveSettingsCourseLibraryIdAsync();
        var libraryScope = libraryId.ToString(System.Globalization.CultureInfo.InvariantCulture);
        var suffix = Guid.NewGuid().ToString("N");
        var customTemplateKey = $"rejection:staff_template_{suffix}";
        await UpsertTestOrganizationAsync(libraryId, "Staff template scope witness", "STW");
        await using (var setup = await factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync())
        {
            setup.EmailTemplates.Add(new EmailTemplate
            {
                OrganizationId = libraryId,
                TemplateKey = customTemplateKey,
                DisplayName = "Library owned rejection",
                SubjectTemplate = "Owned subject",
                BodyTemplate = "Owned body",
                IsCustom = true,
                IsHidden = false
            });
            await setup.SaveChangesAsync();
        }

        long systemTemplateId = 0;
        string? originalSystemBody = null;
        var auditBefore = await ReadAuditHighWatermarkAsync();
        StaffUser? deniedActor = null;
        try
        {
            using var initialSystem = await ReadSettingsDocumentAsync(client, "system");
            var systemTemplate = initialSystem.RootElement.GetProperty("stored").GetProperty("configuredSystem")
                .GetProperty("templates").EnumerateArray().Single(item =>
                    item.GetProperty("templateKey").GetString() == StaffEmailTemplateCatalog.TitleAssignment);
            var templateId = systemTemplate.GetProperty("id").GetString()!;
            systemTemplateId = long.Parse(templateId, System.Globalization.CultureInfo.InvariantCulture);
            originalSystemBody = systemTemplate.GetProperty("body").GetString();
            var staffDefinition = initialSystem.RootElement.GetProperty("staffTemplateDefinitions").EnumerateArray()
                .Single(item => item.GetProperty("templateKey").GetString() == StaffEmailTemplateCatalog.TitleAssignment);
            var staffKeys = staffDefinition.GetProperty("placeholders").EnumerateArray()
                .Select(item => item.GetProperty("key").GetString()).ToArray();
            CollectionAssert.Contains(staffKeys, "recipientName");
            CollectionAssert.Contains(staffKeys, "requestUrl");
            CollectionAssert.Contains(staffKeys, "researchLinks");
            foreach (var key in new[] { StaffEmailTemplateCatalog.NewPatronRequest, StaffEmailTemplateCatalog.TitleAssignment })
            {
                using var response = await client.PostAsJsonAsync("/api/asap/staff/settings/email-preview",
                    new { templateKey = key, subject = "Preview", body = "Title: {{title}}\n{{researchLinks}}" });
                response.EnsureSuccessStatusCode();
                using var preview = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
                StringAssert.Contains(preview.RootElement.GetProperty("bodyText").GetString()!,
                    "Search the catalog: https://catalog.example.org/search?q=Example%20title");
                StringAssert.Contains(preview.RootElement.GetProperty("bodyHtml").GetString()!,
                    "<a href=\"https://www.worldcat.org/search?q=Example%20title\">Search WorldCat</a>");
            }
            CollectionAssert.DoesNotContain(staffKeys, "name");
            CollectionAssert.DoesNotContain(staffKeys, "taskId");
            CollectionAssert.Contains(initialSystem.RootElement.GetProperty("templatePlaceholders").EnumerateArray()
                .Select(item => item.GetString()).ToArray(), "name");

            using var initialLibrary = await ReadSettingsDocumentAsync(client, libraryScope);
            var initialLibraryOverrides = initialLibrary.RootElement.GetProperty("stored").GetProperty("libraryOverride")
                .GetProperty("templates").EnumerateArray().ToArray();
            Assert.IsFalse(initialLibraryOverrides.Any(item => item.TryGetProperty("sourceTemplateId", out var id) &&
                id.GetString() == templateId));

            using (var pinned = await SaveSettingsDocumentAsync(client, initialLibrary.RootElement, libraryScope,
                       new Dictionary<string, object?>
                       {
                           ["templates"] = new object[]
                           {
                               new
                               {
                                   templateKey = StaffEmailTemplateCatalog.TitleAssignment,
                                   sourceTemplateId = templateId,
                                   subject = "Library notice for {{recipientName}}",
                                   body = (string?)null
                               }
                           }
                       }))
            {
                Assert.AreEqual("saved", pinned.RootElement.GetProperty("code").GetString());
            }

            using var pinnedLibrary = await ReadSettingsDocumentAsync(client, libraryScope);
            var pinnedOverride = pinnedLibrary.RootElement.GetProperty("stored").GetProperty("libraryOverride")
                .GetProperty("templates").EnumerateArray().Single(item =>
                    item.GetProperty("sourceTemplateId").GetString() == templateId);
            Assert.AreEqual("Library notice for {{recipientName}}", pinnedOverride.GetProperty("subject").GetString());
            Assert.AreEqual(JsonValueKind.Null, pinnedOverride.GetProperty("body").ValueKind,
                "A null body inherits the system default while the subject remains pinned.");

            var libraryVersion = pinnedLibrary.RootElement.GetProperty("version").GetString()!;
            using (var stale = await client.PostAsJsonAsync("/api/asap/staff/settings", new
                   {
                       orgId = libraryScope,
                       version = initialLibrary.RootElement.GetProperty("version").GetString(),
                       templates = new[]
                       {
                           new { templateKey = StaffEmailTemplateCatalog.TitleAssignment, sourceTemplateId = templateId,
                               subject = "Stale library draft" }
                       }
                   }))
            {
                Assert.AreEqual(HttpStatusCode.Conflict, stale.StatusCode);
                using var result = JsonDocument.Parse(await stale.Content.ReadAsStringAsync());
                Assert.AreEqual("stale_version", result.RootElement.GetProperty("code").GetString());
            }

            async Task AssertInvalidStaffTemplateAsync(object template, string expectedMessage)
            {
                using var response = await client.PostAsJsonAsync("/api/asap/staff/settings", new
                {
                    orgId = libraryScope,
                    version = libraryVersion,
                    templates = new[] { template }
                });
                Assert.AreEqual(HttpStatusCode.BadRequest, response.StatusCode);
                using var result = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
                Assert.AreEqual("settings_invalid", result.RootElement.GetProperty("code").GetString());
                StringAssert.Contains(result.RootElement.GetProperty("message").GetString()!, expectedMessage);
            }

            await AssertInvalidStaffTemplateAsync(new
            {
                templateKey = StaffEmailTemplateCatalog.TitleAssignment,
                sourceTemplateId = templateId,
                body = ""
            }, "subject and body are required");
            await AssertInvalidStaffTemplateAsync(new
            {
                templateKey = StaffEmailTemplateCatalog.TitleAssignment,
                sourceTemplateId = templateId,
                subject = "Hello {{name}}"
            }, "unsupported placeholder {{name}}");
            await AssertInvalidStaffTemplateAsync(new
            {
                templateKey = StaffEmailTemplateCatalog.TitleAssignment,
                sourceTemplateId = templateId,
                body = "Résumé {{recipientName}} {{naïve}}"
            }, "unsupported placeholder {{naïve}}");
            await AssertInvalidStaffTemplateAsync(new
            {
                templateKey = StaffEmailTemplateCatalog.TitleAssignment,
                libraryCustom = true,
                subject = "Custom staff subject",
                body = "Custom staff body"
            }, "Built-in staff templates cannot be saved as library-owned custom templates");
            using var unchangedLibrary = await ReadSettingsDocumentAsync(client, libraryScope);
            Assert.AreEqual(libraryVersion, unchangedLibrary.RootElement.GetProperty("version").GetString(),
                "Rejected blank and unsupported content must not mutate the accepted override.");

            var newSystemBody = originalSystemBody + "\nSystem version update {{requestUrl}}";
            using (var systemEdit = await SaveSettingsDocumentAsync(client, initialSystem.RootElement, "system",
                       new Dictionary<string, object?>
                       {
                           ["templates"] = new object[]
                           {
                               new { templateKey = StaffEmailTemplateCatalog.TitleAssignment, body = newSystemBody }
                           }
                       }))
            {
                Assert.AreEqual("saved", systemEdit.RootElement.GetProperty("code").GetString());
            }

            var contexts = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
            await using (var verify = await contexts.CreateDbContextAsync())
            {
                var effective = await StaffEmailTemplateCatalog.LoadEffectiveAsync(verify, libraryId,
                    StaffEmailTemplateCatalog.TitleAssignment, CancellationToken.None);
                Assert.IsNotNull(effective);
                Assert.AreEqual("Library notice for {{recipientName}}", effective!.Subject);
                Assert.AreEqual(newSystemBody, effective.Body,
                    "Null is inheritance; an override follows a later system-body edit.");
                var rendered = StaffEmailTemplateRenderer.RenderRequest(effective,
                    new StaffEmailRequestValues(libraryId, "https://staff.example.org/staff/", "Casey", "Morgan", "Casey",
                        "Template scope witness", "9007199254740993", null, "suggestion", null, "Example title", null, "Print"));
                Assert.AreEqual("Library notice for Casey", rendered.Subject);
                StringAssert.Contains(rendered.BodyText!, "System version update https://staff.example.org/staff/?request=9007199254740993&stage=suggestion&scope=" + libraryScope);
            }

            using var currentLibrary = await ReadSettingsDocumentAsync(client, libraryScope);
            using (var resetSubject = await SaveSettingsDocumentAsync(client, currentLibrary.RootElement, libraryScope,
                       new Dictionary<string, object?>
                       {
                           ["templates"] = new object[]
                           {
                               new { templateKey = StaffEmailTemplateCatalog.TitleAssignment,
                                   sourceTemplateId = templateId, subject = (string?)null }
                           }
                       }))
            {
                Assert.AreEqual("saved", resetSubject.RootElement.GetProperty("code").GetString());
            }
            using var resetSubjectLibrary = await ReadSettingsDocumentAsync(client, libraryScope);
            var subjectResetOverride = resetSubjectLibrary.RootElement.GetProperty("stored").GetProperty("libraryOverride")
                .GetProperty("templates").EnumerateArray().Single(item => item.GetProperty("sourceTemplateId").GetString() == templateId);
            Assert.AreEqual(JsonValueKind.Null, subjectResetOverride.GetProperty("subject").ValueKind);
            Assert.AreEqual(JsonValueKind.Null, subjectResetOverride.GetProperty("body").ValueKind);

            using (var resetTemplate = await SaveSettingsDocumentAsync(client, resetSubjectLibrary.RootElement, libraryScope,
                       new Dictionary<string, object?>
                       {
                           ["templates"] = new object[]
                           {
                               new { templateKey = StaffEmailTemplateCatalog.TitleAssignment,
                                   sourceTemplateId = templateId, reset = true }
                           }
                       }))
            {
                Assert.AreEqual("saved", resetTemplate.RootElement.GetProperty("code").GetString());
            }
            using var afterReset = await ReadSettingsDocumentAsync(client, libraryScope);
            var retainedLibraryRows = afterReset.RootElement.GetProperty("stored").GetProperty("libraryOverride")
                .GetProperty("templates").EnumerateArray().ToArray();
            Assert.IsFalse(retainedLibraryRows.Any(item => item.TryGetProperty("sourceTemplateId", out var id) && id.GetString() == templateId));
            Assert.IsTrue(retainedLibraryRows.Any(item => item.GetProperty("templateKey").GetString() == customTemplateKey &&
                item.GetProperty("isCustom").GetBoolean()), "Resetting the staff override preserves library-owned templates.");

            deniedActor = await CreateCorrectiveStaffAsync(actor, StaffRole.Staff, 2);
            using var deniedClient = factory.CreateClient();
            AddTestingStaffHeaders(deniedClient, deniedActor.Id, actor.EntraTenantId,
                deniedActor.NormalizedUserPrincipalName!);
            deniedClient.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(deniedClient));
            using var latestSystem = await ReadSettingsDocumentAsync(client, "system");
            using (var forbidden = await deniedClient.PostAsJsonAsync("/api/asap/staff/settings", new
                   {
                       orgId = "system",
                       version = latestSystem.RootElement.GetProperty("version").GetString(),
                       templates = new[]
                       {
                           new { templateKey = StaffEmailTemplateCatalog.TitleAssignment, subject = "Unauthorized edit" }
                       }
                   }))
            {
                Assert.AreEqual(HttpStatusCode.Forbidden, forbidden.StatusCode);
                using var result = JsonDocument.Parse(await forbidden.Content.ReadAsStringAsync());
                Assert.AreEqual("staff_scope_forbidden", result.RootElement.GetProperty("code").GetString());
            }
        }
        finally
        {
            if (deniedActor is not null)
            {
                await DeactivateCorrectiveStaffAsync(deniedActor.Id);
            }
            if (systemTemplateId > 0 && originalSystemBody is not null)
            {
                await using var restore = await factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>().CreateDbContextAsync();
                var template = await restore.EmailTemplates.SingleAsync(item => item.Id == systemTemplateId);
                template.BodyTemplate = originalSystemBody;
                await restore.SaveChangesAsync();
            }
            await ExecuteNonQueryAsync("DELETE FROM [asap].[AdministrativeAudit] WHERE [Id] > @auditBefore; DELETE FROM [asap].[EmailTemplate] WHERE [OrganizationId] = @library; DELETE FROM [asap].[Organization] WHERE [Id] = @library;",
                ("@auditBefore", auditBefore), ("@library", libraryId));
        }
    }
}
