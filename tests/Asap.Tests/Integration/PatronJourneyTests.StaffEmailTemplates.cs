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
            ? "Orders: {{purchaseCount}}. Suggestions: {{submissionCount}}/{{myAssignedSubmissionCount}}/{{unassignedSubmissionCount}}/{{oldestSubmissionDays}}. " +
                "Tasks: {{additionalCopyCount}}/{{myAssignedAdditionalCopyCount}}/{{unassignedAdditionalCopyCount}}/{{oldestAdditionalCopyDays}}\n" +
                wording + ": {{submissionQueueUrl}}"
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
        foreach (var (template, wording, orgId) in new[] { (systemTemplate, label, "system"), (libraryTemplate, libraryLabel, "2") })
        {
            Assert.IsNotNull(template);
            Assert.AreEqual(Body(wording), template.Body);
            var delivery = weekly
                ? StaffEmailTemplateRenderer.RenderWeekly(template, new StaffEmailWeeklyValues(
                    2, staffUrl, "Casey Staff", "Library Two", new DateTime(2026, 11, 5), new DateTime(2026, 11, 12),
                    1, [new(requestId, 2, "Example title", null, null, false, "suggestion")],
                    0, [], 1, [new(taskId, 2, "Example copy", null, "123456", true, "additional_copies")],
                    new(1, 0, 12), new(0, 1, 0)))
                : StaffEmailTemplateRenderer.RenderRequest(template, new StaffEmailRequestValues(
                    2, staffUrl, "Casey Staff", "Morgan Staff", "Casey Staff", "Library Two", requestId,
                    task ? taskId : null, stage, task ? "123456" : null, "Example title", null, "Print"));
            var url = weekly ? staffUrl + "?stage=submitted&scope=2"
                : task ? staffUrl + "?request=9007199254740994&stage=additional_copies&scope=2"
                : staffUrl + "?request=9007199254740993&stage=" + stage + "&scope=2";
            var detail = weekly ? "Orders: 0. Suggestions: 1/1/0/12. Tasks: 1/0/1/0" : "Media: Print";
            Assert.AreEqual("Notice for Casey Staff", delivery.Subject);
            Assert.AreEqual($"{detail}\n{wording}: {url}", delivery.BodyText);
            Assert.AreEqual($"{detail}<br><a href=\"{url.Replace("&", "&amp;")}\">{wording.Replace("&", "&amp;")}</a>", delivery.BodyHtml);

            using var response = await client.PostAsJsonAsync("/api/asap/staff/settings/email-preview",
                new { template.TemplateKey, template.Subject, template.Body, orgId });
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
    public async Task CatalogAndOrdinaryProviderPatternsRoundTripAndPreviewInTheirSettingsScope()
    {
        const string endpoint = "/api/asap/staff/settings/email-preview";
        const string author = "O'Brien & D’Arcy";
        const string pathAuthor = "O'Brien%20%26%20D%E2%80%99Arcy";
        const string queryAuthor = "O%27Brien%20%26%20D%E2%80%99Arcy";
        const string body = "Title: {{title}}\nAuthor: {{author}}\n{{researchLinks}}";
        var super = await ReadConfiguredSuperAdminAsync();
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, super.Id, super.EntraTenantId, super.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var admin = await CreateCorrectiveStaffAsync(super, StaffRole.Admin, 2);
        using var libraryClient = factory.CreateClient();
        AddTestingStaffHeaders(libraryClient, admin.Id, super.EntraTenantId, admin.NormalizedUserPrincipalName!);
        libraryClient.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(libraryClient));
        var libraryId = await ReserveSettingsCourseLibraryIdAsync();
        var scope = libraryId.ToString(System.Globalization.CultureInfo.InvariantCulture);
        var auditBefore = await ReadAuditHighWatermarkAsync();
        await UpsertTestOrganizationAsync(libraryId, "Catalog provider test", "CPT");
        await using var db = await ActivityContexts().CreateDbContextAsync(TestContext.CancellationToken);
        var original = await db.ExternalSearchProviders.AsNoTracking().ToListAsync(TestContext.CancellationToken);
        var catalog = original.Single(item => item.ProviderKey == "catalog_title_search");
        var edition = original.Single(item => item.ProviderKey == "external_search_1");
        try
        {
            await ExecuteNonQueryAsync("UPDATE asap.ExternalSearchProvider SET IsEnabled = 0;");
            using var empty = await ReadSettingsDocumentAsync(client, "system");
            Assert.AreEqual("", ResearchExample(empty));
            await CheckPreviewAsync("system", false, []);
            foreach (var orgId in new[] { "system", scope })
            {
                if (orgId == scope)
                {
                    await CheckPreviewAsync(scope, false, [new("ISBN", "https://system.test/isbn/012345678X")]);
                }
                var host = orgId == "system" ? "https://system.test/" : "https://local.test/";
                foreach (var (pattern, expected, needsAuthor) in new[]
                {
                    ("?q={{title}}", "?q=Example%20title", false),
                    ("?id={{identifier}}", "?id=012345678X", false),
                    ("?by={{author}}", "?by=" + queryAuthor, true),
                    ("{{author}}?q={{title}}&id={{identifier}}&by={{author}}#{{author}}",
                        pathAuthor + "?q=Example%20title&id=012345678X&by=" + queryAuthor + "#" + pathAuthor, true)
                })
                {
                    using var before = await ReadSettingsDocumentAsync(client, orgId);
                    using var saved = await SaveSettingsDocumentAsync(client, before.RootElement, orgId, new Dictionary<string, object?>
                    {
                        ["providers"] = new[]
                        {
                            new { id = catalog.Id.ToString(), isEnabled = true, label = catalog.Label, urlTemplate = host + pattern },
                            new { id = edition.Id.ToString(), isEnabled = true, label = "ISBN", urlTemplate = host + "isbn/{{identifier}}" }
                        }
                    });
                    using var reopened = await ReadSettingsDocumentAsync(client, orgId);
                    var row = reopened.RootElement.GetProperty("effective").GetProperty("externalSearchProviders").EnumerateArray()
                        .Single(item => item.GetProperty("key").GetString() == catalog.ProviderKey);
                    Assert.AreEqual(catalog.Id.ToString(), row.GetProperty("id").GetString());
                    Assert.AreEqual(catalog.SortOrder, row.GetProperty("sortOrder").GetInt32());
                    Assert.AreEqual(host + pattern, row.GetProperty("urlTemplate").GetString());
                    Assert.AreEqual(orgId == scope, row.GetProperty("overridden").GetBoolean());
                    var search = new StaffResearchLink("Search the catalog", host + expected);
                    var isbn = new StaffResearchLink("ISBN", host + "isbn/012345678X");
                    Assert.AreEqual($"Search the catalog: {search.Url}\nISBN: {isbn.Url}", ResearchExample(reopened));
                    await CheckPreviewAsync(orgId, true, [search, isbn]);
                    await CheckPreviewAsync(orgId, false, needsAuthor ? [isbn] : [search, isbn]);
                }
            }
            await CheckPreviewAsync("system", false, [new("ISBN", "https://system.test/isbn/012345678X")]);
            using var own = await libraryClient.PostAsJsonAsync(endpoint,
                new { templateKey = StaffEmailTemplateCatalog.TitleAssignment, subject = "Allowed", body }, TestContext.CancellationToken);
            own.EnsureSuccessStatusCode();
            foreach (var orgId in new[] { "system", scope })
            {
                using var denied = await libraryClient.PostAsJsonAsync(endpoint,
                    new { templateKey = StaffEmailTemplateCatalog.TitleAssignment, subject = "Denied", body, orgId }, TestContext.CancellationToken);
                Assert.AreEqual(HttpStatusCode.Forbidden, denied.StatusCode);
            }
        }
        finally
        {
            await DeactivateCorrectiveStaffAsync(admin.Id);
            await ExecuteNonQueryAsync("DELETE FROM asap.AdministrativeAudit WHERE Id > @before;", ("@before", auditBefore));
            await CleanupScalarSettingsTestDataAsync(libraryId, "", "");
            foreach (var item in await db.ExternalSearchProviders.ToListAsync())
            {
                var saved = original.Single(row => row.Id == item.Id);
                item.IsEnabled = saved.IsEnabled;
                item.Label = saved.Label;
                item.UrlTemplate = saved.UrlTemplate;
            }
            await db.SaveChangesAsync();
        }

        static string? ResearchExample(JsonDocument settings) => settings.RootElement.GetProperty("staffTemplateDefinitions").EnumerateArray()
            .Single(item => item.GetProperty("templateKey").GetString() == StaffEmailTemplateCatalog.TitleAssignment)
            .GetProperty("placeholders").EnumerateArray().Single(item => item.GetProperty("key").GetString() == "researchLinks")
            .GetProperty("example").GetString();

        async Task CheckPreviewAsync(string orgId, bool completeExample, StaffResearchLink[] links)
        {
            foreach (var key in new[] { StaffEmailTemplateCatalog.NewPatronRequest, StaffEmailTemplateCatalog.TitleAssignment,
                StaffEmailTemplateCatalog.PurchaseReminder, StaffEmailTemplateCatalog.AdditionalCopyReminder,
                StaffEmailTemplateCatalog.AdditionalCopyAssignment })
            {
                var template = new EffectiveStaffEmailTemplate(key, "Preview", body, false);
                var delivery = StaffEmailTemplateRenderer.RenderRequest(template, new StaffEmailRequestValues(
                    2, null, null, null, null, null, null, null, null, null, "Example title", completeExample ? author : null, "Print", links));
                using var response = await client.PostAsJsonAsync(endpoint,
                    new { template.TemplateKey, template.Subject, template.Body, orgId, completeExample }, TestContext.CancellationToken);
                response.EnsureSuccessStatusCode();
                Assert.AreEqual(delivery, await response.Content.ReadFromJsonAsync<RenderedEmailTemplate>(TestContext.CancellationToken));
            }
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
                Assert.IsFalse(preview.RootElement.GetProperty("bodyText").GetString()!.Contains("catalog.example.org"));
                StringAssert.Contains(preview.RootElement.GetProperty("bodyHtml").GetString()!,
                    "<a href=\"https://www.worldcat.org/search?q=Example%20title\">Search WorldCat</a>");
            }
            CollectionAssert.DoesNotContain(staffKeys, "name");
            CollectionAssert.DoesNotContain(staffKeys, "taskId");
            CollectionAssert.Contains(initialSystem.RootElement.GetProperty("templatePlaceholders").GetProperty("suggestion_submitted").EnumerateArray()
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
