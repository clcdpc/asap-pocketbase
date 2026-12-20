using System.Globalization;
using System.Net.Http.Json;
using System.Text.Json;
using Asap.Tests.Email;
using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    [DataRow(true, 99084)]
    [DataRow(true, null)]
    [DataRow(false, null)]
    public async Task PublicConfirmationAndAdoptedHoldKeepTheirOwnPickupAndOriginalReference(bool automatic, int? actual)
    {
        const int home = 99083;
        const string barcode = "00000000001234";
        const string portal = "https://trusted.example.org/patron/?libraryOrgId=2";
        const string common = "{{libraryName}} #{{requestId}} {{submissionDate}} {{patronPortalUrl}}";
        const string details = "{{identifier}} {{publication}} {{maskedBarcode}} {{autoHold}}";
        var title = $"Public Request 1{Guid.NewGuid():N}";
        var provider = factory!.Services.GetRequiredService<DeterministicTestingPatronProvider>();
        provider.AddPatron(new PatronSnapshot(7105, barcode, "patron-x@example.org", "Original patron", "Last",
            1, "Adult", home, home, "Different home", 101), [new PickupBranch(101, "Preferred <A>")], 2);
        provider.SetIdentifierResult("012345678X", 2, new(IdentifierLookupOutcome.DefinitiveNotFound));
        var now = timeProvider!.GetUtcNow();
        var dispatch = new RecordingOutboxDispatcher();
        await using var db = await ActivityContexts().CreateDbContextAsync();
        var source = await db.EmailTemplates.AsNoTracking().Where(item => item.OrganizationId == 1)
            .ToDictionaryAsync(item => item.TemplateKey);
        var workflow = await db.WorkflowSettings.SingleAsync(item => item.OrganizationId == 1);
        var any = workflow.AllowAnyRegisteredCardLogin;
        var optOut = workflow.AllowPatronAutoholdOptOut;
        var submission = new EmailTemplate
        {
            OrganizationId = 2, SourceTemplateId = source["suggestion_submitted"].Id, TemplateKey = "suggestion_submitted",
            SubjectTemplate = common + " " + details + " {{preferredPickupLocation}}",
            BodyTemplate = common + "\n" + details + "\nPreference: {{preferredPickupLocation}}\nEnd"
        };
        var hold = new EmailTemplate
        {
            OrganizationId = 2, SourceTemplateId = source["hold_placed"].Id, TemplateKey = "hold_placed",
            SubjectTemplate = common, BodyTemplate = "Start\nActual: {{pickupLocation}}\nEnd"
        };
        long? sessionId = null;
        try
        {
            timeProvider.SetUtcNow(new DateTimeOffset(2026, 11, 6, 1, 30, 0, TimeSpan.Zero));
            await UpsertTestOrganizationAsync(home, "Different home", "DIF");
            db.Organizations.Add(new Organization { Id = 99084, DisplayName = "Actual B",
                OrganizationCodeId = 3, ParentOrganizationId = 2, IsActive = true });
            workflow.AllowAnyRegisteredCardLogin = true;
            workflow.AllowPatronAutoholdOptOut = true;
            db.AddRange(submission, hold);
            await db.SaveChangesAsync();
            var session = await IssueNativePatronSessionAsync(factory.Services, barcode, 7105, 2, home);
            sessionId = session.Context.Id;
            var result = await CreatePostCommitSuggestionService(provider, dispatch).CreateAsync(session.Context,
                Suggestion(title) with { Isbn = "012345678X", Autohold = automatic }, CancellationToken.None);
            var request = await db.TitleRequests.SingleAsync(item => item.Id == result.Id);
            Assert.AreEqual(home, request.PatronOrganizationId);
            Assert.AreEqual("Preferred <A>", request.PreferredPickupBranchName);
            var mail = await db.EmailOutbox.SingleAsync(item => item.TitleRequestId == request.Id && item.MessageKind == "confirmation");
            Assert.AreEqual("pending", mail.Status);
            Assert.AreEqual("patron-x@example.org", mail.ToAddress);
            var reference = $"Test Library #{request.Id} November 5, 2026 ";
            var values = "012345678X Coming soon ••••1234 " + (automatic ? "Yes" : "No");
            Assert.AreEqual(reference + portal + " " + values + (automatic ? " Preferred <A>" : ""), mail.Subject);
            Assert.AreEqual(reference + portal + "\n" + values + (automatic ? "\nPreference: Preferred <A>" : "") + "\nEnd", mail.BodyText);
            Assert.AreEqual(reference + $"<a href=\"{portal}\">{portal}</a><br>" + System.Text.Encodings.Web.HtmlEncoder.Default.Encode(values) +
                (automatic ? "<br>Preference: Preferred &lt;A&gt;" : "") + "<br>End", mail.BodyHtml);
            if (!automatic)
            {
                return;
            }

            // Advance the accepted request to the existing-hold adoption boundary.
            timeProvider.SetUtcNow(timeProvider.GetUtcNow().AddDays(3));
            request.Status = "pending_hold";
            request.BibId = 9001;
            request.BibIdStaffVerified = true;
            await db.SaveChangesAsync();
            var scripted = ScriptedHoldProvider.AmbiguousCreate();
            scripted.Holds = [new PolarisHoldSnapshot(8123, 9001, 2, "Active", actual)];
            await using var scoped = AuditNotificationFactory(new AuditNotificationProvider(scripted), dispatch);
            var placed = await scoped.Services.GetRequiredService<HoldPlacementService>()
                .PlaceBackgroundAsync(request.Id, request.RowVersion, CancellationToken.None);
            Assert.AreEqual("updated", placed.Code);
            var confirmation = await db.EmailOutbox.SingleAsync(item => item.TitleRequestId == request.Id && item.MessageKind == "hold_placed");
            Assert.AreEqual(reference + portal, confirmation.Subject);
            Assert.AreEqual(actual is null ? "Start\nEnd" : "Start\nActual: Actual B\nEnd", confirmation.BodyText);
            Assert.AreEqual(actual is null ? "Start<br>End" : "Start<br>Actual: Actual B<br>End", confirmation.BodyHtml);
            Assert.AreEqual("patron-x@example.org", confirmation.ToAddress);
            Assert.AreEqual(0, scripted.CreateCount);
        }
        finally
        {
            timeProvider.SetUtcNow(now);
            db.ChangeTracker.Clear();
            var id = await db.TitleRequests.Where(item => item.Title == title).Select(item => (long?)item.Id).SingleOrDefaultAsync();
            if (id.HasValue)
            {
                await DeleteOwnedEmailFixtureAsync(db, db.EmailOutbox.Where(item => item.TitleRequestId == id));
                await DeleteRequestAsync(id.Value);
            }
            if (sessionId.HasValue)
            {
                await DeleteTestPatronSessionAsync(sessionId.Value);
            }
            await db.EmailTemplates.Where(item => item.Id == submission.Id || item.Id == hold.Id).ExecuteDeleteAsync();
            await db.WorkflowSettings.Where(item => item.OrganizationId == 1).ExecuteUpdateAsync(update => update
                .SetProperty(item => item.AllowAnyRegisteredCardLogin, any).SetProperty(item => item.AllowPatronAutoholdOptOut, optOut));
            await db.Organizations.Where(item => item.Id == home || item.Id == 99084).ExecuteDeleteAsync();
        }
    }

    [TestMethod]
    public async Task RejectedPreviewRendersBothStockAndAdditionalDraftsWithSyntheticRequestData()
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var before = await ReadCountAsync("SELECT COUNT(*) FROM [asap].[EmailOutbox];");
        var stock = BuiltInEmailTemplateExpectations.All.Single(item => item.Key == "rejected");
        const string tokens = "{{name}} {{firstName}} {{lastName}} {{title}} by {{author}} {{format}} {{barcode}} " +
            "{{libraryName}} #{{requestId}} {{submissionDate}} {{patronPortalUrl}}";
        foreach (var (subject, body) in new[] { (stock.Subject, stock.Body), (tokens, "<&>\r\n" + tokens) })
        {
            using var response = await client.PostAsJsonAsync("/api/asap/staff/settings/email-preview",
                new { templateKey = "rejected", subject, body, completeExample = true });
            response.EnsureSuccessStatusCode();
            var actual = await response.Content.ReadFromJsonAsync<RenderedEmailTemplate>();
            var patron = new PatronSnapshot(7, "00000000000000", null, "Alex", "Reader", null, null, 2, 2, "Library Two", null);
            var delivery = PatronEmailTemplateRenderer.Render(new EffectiveEmailTemplate("rejected", subject, body),
                patron, "Example title", "Example creator", "Video Game", patron.Barcode,
                new PatronEmailRequestValues(2, "Library Two", true, "https://trusted.example.org/staff/",
                    9007199254740993, new DateOnly(2026, 11, 5)));
            Assert.AreEqual(delivery, actual);
            Assert.IsFalse(delivery.BodyText.Contains("{{", StringComparison.Ordinal));
            StringAssert.Contains(delivery.Subject, "#9007199254740993");
            StringAssert.Contains(delivery.BodyText, "Library Two");
        }
        Assert.AreEqual(before, await ReadCountAsync("SELECT COUNT(*) FROM [asap].[EmailOutbox];"));
    }

    [TestMethod]
    public async Task HoldPreviewRendersTheDraftWithSyntheticDataWithoutQueuing()
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var before = await ReadCountAsync("SELECT COUNT(*) FROM [asap].[EmailOutbox];");
        var stock = BuiltInEmailTemplateExpectations.All.Single(item => item.Key == "hold_placed");
        using var response = await client.PostAsJsonAsync("/api/asap/staff/settings/email-preview",
            new { templateKey = stock.Key, subject = stock.Subject, body = stock.Body, completeExample = true });
        response.EnsureSuccessStatusCode();
        var actual = await response.Content.ReadFromJsonAsync<RenderedEmailTemplate>();
        Assert.AreEqual("Hold placed • Please wait for your pickup notice", actual!.Subject);
        Assert.AreEqual("Hello Alex Reader,\n\nLibrary Two has confirmed your hold.\n\n" +
            "Please wait for your pickup notice before visiting the library.\n\n" +
            "Example title by Example creator\nFormat: Video Game\nLibrary card: ••••0000\nRequest #9007199254740993", actual.BodyText);
        Assert.AreEqual("Hello Alex Reader,<br><br>Library Two has confirmed your hold.<br><br>" +
            "<strong>Please wait for your pickup notice before visiting the library.</strong><br><br>" +
            "Example title by Example creator<br>Format: Video Game<br>Library card: &#x2022;&#x2022;&#x2022;&#x2022;0000<br>Request #9007199254740993", actual.BodyHtml);
        using var custom = await client.PostAsJsonAsync("/api/asap/staff/settings/email-preview",
            new { templateKey = stock.Key, subject = "At {{pickupLocation}}", body = "<b>{{pickupLocation}}</b>", completeExample = true });
        custom.EnsureSuccessStatusCode();
        Assert.AreEqual(new RenderedEmailTemplate("At North Branch", "<b>North Branch</b>", "&lt;b&gt;North Branch&lt;/b&gt;"),
            await custom.Content.ReadFromJsonAsync<RenderedEmailTemplate>());
        Assert.AreEqual(before, await ReadCountAsync("SELECT COUNT(*) FROM [asap].[EmailOutbox];"));
    }

    [TestMethod]
    public async Task PatronActionSeededAndFallbackCopyAgreeWithoutAddingHoldDispatch()
    {
        const int library = 99082;
        var actor = await ReadConfiguredSuperAdminAsync();
        var provider = new ActionPatronEmailProvider();
        using var scoped = factory!.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IPatronProvider>();
            services.AddSingleton<IPatronProvider>(provider);
        }));
        var contexts = scoped.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        scoped.Services.GetRequiredService<DeterministicTestingPatronProvider>()
            .SetBib(9001, library, new BibValidationResult(true, "Default email BIB"));
        await using var seed = await contexts.CreateDbContextAsync();
        string[] actions = ["purchase_approved", "already_owned_pending", "already_owned_closed", "rejected"];
        var original = await seed.EmailTemplates.AsNoTracking().Where(item => item.OrganizationId == 1 && actions.Contains(item.TemplateKey))
            .ToListAsync();
        Assert.AreEqual(4, original.Count);
        seed.Organizations.Add(new Organization
        {
            Id = library, DisplayName = "Default action email library", OrganizationCodeId = 2,
            ParentOrganizationId = 1, IsActive = true
        });
        await seed.SaveChangesAsync();
        seed.EmailSettings.Add(new EmailSettings
        {
            OrganizationId = library, FromAddress = "default-notices@example.org", FromName = "Defaults"
        });
        await seed.SaveChangesAsync();
        var format = await seed.MaterialFormats.AsNoTracking().FirstAsync(item => item.OwnerOrganizationId == 1 && item.Code == "book");
        try
        {
            var mutations = scoped.Services.GetRequiredService<TitleRequestMutationService>();
            foreach (var fallback in new[] { false, true })
            {
                if (fallback)
                {
                    await seed.EmailTemplates.Where(item => item.OrganizationId == 1 && actions.Contains(item.TemplateKey))
                        .ExecuteUpdateAsync(update => update.SetProperty(item => item.SubjectTemplate, "")
                            .SetProperty(item => item.BodyTemplate, ""));
                }
                foreach (var (key, action) in new[]
                {
                    ("purchase_approved", "purchase"), ("already_owned_pending", "alreadyOwn"),
                    ("already_owned_closed", "alreadyOwn"), ("rejected", "reject")
                })
                {
                    var barcode = $"2{Guid.NewGuid():N}"[..14];
                    provider.PatronIds.Add(barcode, 990820 + provider.PatronIds.Count);
                    var request = new TitleRequest
                    {
                        LibraryOrganizationId = library, Barcode = barcode,
                        PatronIdSnapshot = provider.PatronIds[barcode], NameFirst = "Original",
                        Title = "Default copy title", Author = "Default author", MaterialFormatId = format.Id,
                        AutoHold = key == "already_owned_pending", Status = "suggestion", BibId = action == "alreadyOwn" ? 9001 : null,
                        BibIdStaffVerified = action == "alreadyOwn", CreatedUtc = timeProvider!.GetUtcNow().UtcDateTime,
                        UpdatedUtc = timeProvider.GetUtcNow().UtcDateTime
                    };
                    seed.TitleRequests.Add(request);
                    await seed.SaveChangesAsync();
                    var command = new TitleRequestActionInput { Version = Convert.ToBase64String(request.RowVersion), Action = action }.ToCommand();
                    var result = await mutations.ActionAsync(actor, request.Id, command, CancellationToken.None);
                    Assert.AreEqual("updated", result.Code, key);
                    if (action == "alreadyOwn")
                    {
                        var replay = await mutations.ActionAsync(actor, request.Id, command, CancellationToken.None);
                        Assert.AreNotEqual("updated", replay.Code);
                    }
                    await using var verify = await contexts.CreateDbContextAsync();
                    var kind = action == "alreadyOwn" ? "already_owned" : key == "rejected" ? "rejection" : key;
                    var prefix = key == "rejected" ? $"rejection:{request.Id}:" : $"staff-patron-action:{kind}:{request.Id}:";
                    var mail = await verify.EmailOutbox.AsNoTracking().SingleAsync(item => item.TitleRequestId == request.Id);
                    Assert.AreEqual(prefix + Convert.ToHexString(request.RowVersion), mail.BusinessKey);
                    Assert.AreEqual("current-patron@example.org", mail.ToAddress);
                    await AssertRequestMailEvidenceAsync(mail, request.Id, kind);
                    var expected = BuiltInEmailTemplateExpectations.All.Single(item => item.Key == key);
                    var patron = await provider.RefreshAsync(barcode, library, CancellationToken.None);
                    var rendered = PatronEmailTemplateRenderer.Render(
                        new EffectiveEmailTemplate(key, expected.Subject, expected.Body), patron,
                        request.Title, request.Author, format.Label, barcode,
                        new PatronEmailRequestValues(library, "Default action email library", true, null,
                            request.Id, DateOnly.FromDateTime(request.CreatedUtc)));
                    Assert.IsFalse(mail.BodyText!.Contains("{{", StringComparison.Ordinal));
                    Assert.IsFalse(mail.BodyText.Contains("ISBN/UPC:", StringComparison.Ordinal));
                    if (action == "alreadyOwn")
                    {
                        Assert.AreEqual(request.AutoHold ? "pending_hold" : "closed",
                            (await verify.TitleRequests.SingleAsync(item => item.Id == request.Id)).Status);
                        Assert.AreEqual(request.AutoHold, mail.BodyText.Contains("We’ll try to place a hold", StringComparison.Ordinal));
                        Assert.AreEqual(!request.AutoHold, mail.BodyText.Contains("without placing a hold", StringComparison.Ordinal));
                    }
                    Assert.AreEqual(rendered.Subject, mail.Subject, key + fallback);
                    Assert.AreEqual(rendered.BodyText, mail.BodyText, key + fallback);
                    Assert.AreEqual(rendered.BodyHtml, mail.BodyHtml, key + fallback);
                    Assert.IsFalse(await verify.HoldPlacementOperations.AnyAsync(item => item.TitleRequestId == request.Id));
                }
            }
        }
        finally
        {
            await using var cleanup = await contexts.CreateDbContextAsync();
            await cleanup.TitleRequestWorkflowTags.Where(item => cleanup.TitleRequests.Any(request =>
                request.Id == item.TitleRequestId && request.LibraryOrganizationId == library)).ExecuteDeleteAsync();
            await cleanup.TitleRequestEvents.Where(item => cleanup.TitleRequests.Any(request =>
                request.Id == item.TitleRequestId && request.LibraryOrganizationId == library)).ExecuteDeleteAsync();
            await DeleteOwnedEmailFixtureAsync(cleanup, cleanup.EmailOutbox.Where(item => item.OrganizationId == library));
            await cleanup.TitleRequests.Where(item => item.LibraryOrganizationId == library).ExecuteDeleteAsync();
            foreach (var saved in original)
            {
                var row = await cleanup.EmailTemplates.SingleAsync(item => item.Id == saved.Id);
                row.SubjectTemplate = saved.SubjectTemplate;
                row.BodyTemplate = saved.BodyTemplate;
            }
            await cleanup.SaveChangesAsync();
            await CleanupScalarSettingsTestDataAsync(library, "", "");
        }
    }

    [TestMethod]
    [TestCategory(TestCategories.Browser)]
    public async Task EmailDefaultsBrowserDisplaysPatronAndStaffSeedsAndPreservesInheritance()
    {
        const int library = 99081;
        factory!.UseKestrel(options => options.Listen(System.Net.IPAddress.Loopback, 0));
        using var client = factory.CreateClient();
        var actor = await ReadConfiguredSuperAdminAsync();
        var contexts = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var initialContext = await contexts.CreateDbContextAsync();
        var initialTemplates = await initialContext.EmailTemplates.AsNoTracking()
            .Where(item => item.OrganizationId == 1).ToListAsync();
        foreach (var expected in BuiltInEmailTemplateExpectations.All)
        {
            var row = initialTemplates.Single(item => item.TemplateKey == expected.Key);
            Assert.AreEqual(expected.Subject, row.SubjectTemplate, expected.Key);
            Assert.AreEqual(expected.Body, row.BodyTemplate, expected.Key);
        }
        foreach (var expected in BuiltInEmailTemplateExpectations.Staff)
        {
            var row = initialTemplates.Single(item => item.TemplateKey == expected.Key);
            Assert.AreEqual(expected.Subject, row.SubjectTemplate, expected.Key);
            Assert.AreEqual(expected.Body, row.BodyTemplate, expected.Key);
        }
        var settings = await initialContext.SystemSettings.SingleAsync(item => item.OrganizationId == 1, TestContext.CancellationToken);
        var originalPattern = settings.LeapBibUrlPattern;
        settings.LeapBibUrlPattern = "https://leap.example.org/record/{{bibid}}?id={{bibid}}&view=bib";
        initialContext.Organizations.Add(new Organization
        {
            Id = library, DisplayName = "Email defaults library", OrganizationCodeId = 2,
            ParentOrganizationId = 1, IsActive = true
        });
        await initialContext.SaveChangesAsync();
        try
        {
            await ExecuteNonQueryAsync("""
                INSERT INTO asap.ExternalSearchProviderOverride (LibraryOrganizationId, ExternalSearchProviderId, IsEnabled, Label, UrlTemplate)
                SELECT @library, Id, 1, 'Local catalog', 'https://local.test/?id={{identifier}}'
                FROM asap.ExternalSearchProvider WHERE ProviderKey = 'catalog_title_search'
                UNION ALL
                SELECT @library, Id, 1, 'Title and author', 'https://example.com/search?title={{title}}&author={{author}}'
                FROM asap.ExternalSearchProvider WHERE ProviderKey = 'external_search_4';
                """, ("@library", library));
            var root = Path.GetDirectoryName(TestArtifactPaths.FindRepositoryFile("Asap.sln"))!;
            var artifacts = Path.Combine(root, ".artifacts", "browser", $"email-defaults-{Guid.NewGuid():N}");
            Directory.CreateDirectory(artifacts);
            await File.WriteAllTextAsync(Path.Combine(artifacts, "expected.json"),
                JsonSerializer.Serialize(new
                {
                    patron = BuiltInEmailTemplateExpectations.All,
                    staff = BuiltInEmailTemplateExpectations.Staff
                },
                    new JsonSerializerOptions(JsonSerializerDefaults.Web)));
            var (exitCode, stdout, stderr) = await RunBrowserScriptAsync(root, "email-defaults.cjs",
                client.BaseAddress!.GetLeftPart(UriPartial.Authority), artifacts,
                library.ToString(CultureInfo.InvariantCulture), actor.Id.ToString(CultureInfo.InvariantCulture),
                actor.EntraTenantId.ToString(), actor.AuthenticationEmail);
            Assert.AreEqual(0, exitCode, $"Browser artifacts: {artifacts}{Environment.NewLine}{stdout}{Environment.NewLine}{stderr}");

            await using var verify = await contexts.CreateDbContextAsync();
            var savedSystem = await verify.EmailTemplates.AsNoTracking().Where(item => item.OrganizationId == 1).ToListAsync();
            foreach (var expected in BuiltInEmailTemplateExpectations.All)
            {
                var row = savedSystem.Single(item => item.TemplateKey == expected.Key);
                var original = initialTemplates.Single(item => item.TemplateKey == expected.Key);
                Assert.AreEqual(original.Id, row.Id);
                Assert.AreEqual(expected.Body + "\n\n{{firstName}} {{lastName}}", row.BodyTemplate);
                var suffix = expected.Key switch
                {
                    "suggestion_submitted" => " updated",
                    "already_owned_pending" => " pending",
                    _ => ""
                };
                Assert.AreEqual(expected.Subject + " {{barcode}}" + suffix, row.SubjectTemplate);
            }
            foreach (var expected in BuiltInEmailTemplateExpectations.Staff)
            {
                var row = savedSystem.Single(item => item.TemplateKey == expected.Key);
                var original = initialTemplates.Single(item => item.TemplateKey == expected.Key);
                Assert.AreEqual(original.Id, row.Id);
                Assert.AreEqual(expected.Key == StaffEmailTemplateCatalog.TitleAssignment
                    ? expected.Subject + " — System" : expected.Subject, row.SubjectTemplate);
                Assert.AreEqual(expected.Key == StaffEmailTemplateCatalog.TitleAssignment
                    ? expected.Body + "\nSystem body update after library pin" : expected.Body, row.BodyTemplate);
            }
            var libraryRow = await verify.EmailTemplates.AsNoTracking().SingleAsync(item => item.OrganizationId == library &&
                item.TemplateKey == "suggestion_submitted");
            Assert.AreEqual("suggestion_submitted", libraryRow.TemplateKey);
            Assert.AreEqual(initialTemplates.Single(item => item.TemplateKey == "suggestion_submitted").Id,
                libraryRow.SourceTemplateId);
            Assert.IsNull(libraryRow.SubjectTemplate, "A body-only edit must preserve sparse subject inheritance.");
            Assert.AreEqual("Library receipt {{title}} for {{name}}", libraryRow.BodyTemplate);
            Assert.IsFalse(libraryRow.IsCustom);
            var staffLibraryRow = await verify.EmailTemplates.AsNoTracking().SingleAsync(item => item.OrganizationId == library &&
                item.TemplateKey == StaffEmailTemplateCatalog.TitleAssignment);
            Assert.AreEqual("Library staff subject for {{recipientName}}", staffLibraryRow.SubjectTemplate);
            Assert.IsNull(staffLibraryRow.BodyTemplate);
            Assert.AreEqual(initialTemplates.Single(item => item.TemplateKey == StaffEmailTemplateCatalog.TitleAssignment).Id,
                staffLibraryRow.SourceTemplateId);
            Assert.IsFalse(staffLibraryRow.IsCustom);
        }
        finally
        {
            await using var restore = await contexts.CreateDbContextAsync();
            (await restore.SystemSettings.SingleAsync(item => item.OrganizationId == 1)).LeapBibUrlPattern = originalPattern;
            await restore.EmailTemplates.Where(item => item.OrganizationId == library).ExecuteDeleteAsync();
            foreach (var original in initialTemplates)
            {
                var row = await restore.EmailTemplates.SingleAsync(item => item.Id == original.Id);
                row.SubjectTemplate = original.SubjectTemplate;
                row.BodyTemplate = original.BodyTemplate;
            }
            await restore.SaveChangesAsync();
            await CleanupScalarSettingsTestDataAsync(library, "", "");
        }
    }
}
