using System.Text.Encodings.Web;
using Asap.Tests.Email;
using Asap.Tests.Integration;
using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Development;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;

namespace Asap.Tests.Sql;

[TestClass]
[DoNotParallelize]
public sealed partial class EmailDefaultsDeploymentTests
{
    private string databaseName = null!;
    private string master = null!;
    private string target = null!;

    [TestInitialize]
    public void Initialize()
    {
        master = new SqlConnectionStringBuilder(
            Environment.GetEnvironmentVariable("ASAP_TEST_SQL_CONNECTION_STRING") ??
            "Server=localhost;Database=master;Integrated Security=True;TrustServerCertificate=True")
        {
            InitialCatalog = "master"
        }.ConnectionString;
        databaseName = $"AsapEmailDefaults_{Guid.NewGuid():N}";
        target = new SqlConnectionStringBuilder(master) { InitialCatalog = databaseName }.ConnectionString;
        Deploy();
    }

    [TestCleanup]
    public async Task Cleanup()
    {
        Assert.IsTrue(databaseName.StartsWith("AsapEmailDefaults_", StringComparison.Ordinal));
        await using var connection = new SqlConnection(master);
        await connection.OpenAsync();
        var quoted = new SqlCommandBuilder().QuoteIdentifier(databaseName);
        await using var command = new SqlCommand(
            $"IF DB_ID(@name) IS NOT NULL BEGIN ALTER DATABASE {quoted} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE {quoted}; END;", connection);
        command.Parameters.AddWithValue("@name", databaseName);
        await command.ExecuteNonQueryAsync();
    }

    [TestMethod]
    public async Task FreshDacpacSeedsSixPatronAndSevenStaffTemplatesAndRedeploymentPreservesCopies()
    {
        var initial = await ReadTemplatesAsync();
        Assert.AreEqual(13, initial.Count);
        var patron = new PatronSnapshot(7, "20000000000007", "reader@example.org", "Ada", "Reader",
            null, null, 2, 2, "Library Two", null);
        foreach (var expected in BuiltInEmailTemplateExpectations.All)
        {
            var row = initial.Single(item => item.Key == expected.Key);
            Assert.AreEqual(1, row.OrganizationId);
            Assert.IsNull(row.SourceId);
            Assert.AreEqual(expected.Name, row.Name);
            Assert.AreEqual(expected.Subject, row.Subject);
            Assert.AreEqual(expected.Body, row.Body);
            Assert.AreEqual(expected.SortOrder, row.SortOrder);
            Assert.IsFalse(row.Hidden);
            Assert.IsFalse(row.Custom);
            var template = new EffectiveEmailTemplate(row.Key, row.Subject!, row.Body!);
            const string portal = "https://example.org/patron/?libraryOrgId=2";
            var request = new PatronEmailRequestValues(2, "Library Two", true, "https://example.org/staff/", 9007199254740993,
                new DateOnly(2026, 11, 5), AutoHold: true, PreferredPickupLocation: "Preferred", Identifier: "012345678X");
            var rendered = PatronEmailTemplateRenderer.Render(template, patron,
                "Sample <Title>", "Writer & Editor", "Print", patron.Barcode, request);
            string ReplaceTokens(string text, bool escape)
            {
                foreach (var (token, value) in new[]
                {
                    ("name", "Ada Reader"), ("title", "Sample <Title>"),
                    ("author", "Writer & Editor"), ("format", "Print"), ("barcode", patron.Barcode),
                    ("requestId", "9007199254740993"), ("libraryName", "Library Two"), ("maskedBarcode", "••••0007"),
                    ("submissionDate", "November 5, 2026"), ("autoHold", "Yes"), ("preferredPickupLocation", "Preferred"),
                    ("identifier", "012345678X"), ("patronPortalUrl", portal)
                })
                {
                    text = text.Replace("{{" + token + "}}", escape ? HtmlEncoder.Default.Encode(value) : value,
                        StringComparison.Ordinal);
                }
                return escape ? text.Replace("’", "&#x2019;", StringComparison.Ordinal) : text;
            }
            Assert.AreEqual(ReplaceTokens(expected.Subject, false), rendered.Subject, row.Key);
            Assert.AreEqual(ReplaceTokens(expected.Body, false), rendered.BodyText, row.Key);
            var expectedHtml = ReplaceTokens(expected.Body, true).Replace("\n", "<br>", StringComparison.Ordinal)
                .Replace(portal, $"<a href=\"{portal}\">{portal}</a>", StringComparison.Ordinal);
            if (row.Key == "hold_placed")
            {
                const string reminder = "Please wait for your pickup notice before visiting the library.";
                expectedHtml = expectedHtml.Replace(reminder, $"<strong>{reminder}</strong>", StringComparison.Ordinal);
            }
            Assert.AreEqual(expectedHtml, rendered.BodyHtml, row.Key);
            var missingAuthor = PatronEmailTemplateRenderer.Render(template, patron,
                "Sample", null, "Print", patron.Barcode, request);
            Assert.IsFalse(missingAuthor.BodyText.Contains(" by ", StringComparison.Ordinal), row.Key);
            Assert.IsFalse(missingAuthor.BodyText.Contains("{{", StringComparison.Ordinal), row.Key);
        }
        foreach (var expected in BuiltInEmailTemplateExpectations.Staff)
        {
            var row = initial.Single(item => item.Key == expected.Key);
            Assert.AreEqual(1, row.OrganizationId);
            Assert.IsNull(row.SourceId);
            Assert.AreEqual(expected.Name, row.Name);
            Assert.AreEqual(expected.Subject, row.Subject);
            Assert.AreEqual(expected.Body, row.Body);
            Assert.AreEqual(expected.SortOrder, row.SortOrder);
            Assert.IsFalse(row.Hidden);
            Assert.IsFalse(row.Custom);
            Assert.IsNull(StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(row.Key, row.Subject));
            Assert.IsNull(StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(row.Key, row.Body));

            var template = new EffectiveStaffEmailTemplate(row.Key, row.Subject!, row.Body!, row.Hidden);
            RenderedEmailTemplate rendered;
            if (row.Key == StaffEmailTemplateCatalog.WeeklySummary)
            {
                rendered = StaffEmailTemplateRenderer.RenderWeekly(template, new StaffEmailWeeklyValues(
                    2, "https://staff.example.org/staff/", "Casey Staff", "Library Two",
                    new DateTime(2026, 11, 5), new DateTime(2026, 11, 12), 1,
                    [new StaffEmailSummaryItem("9007199254740993", 2, "Sample <Title>", "Writer & Editor", null, false, "suggestion")],
                    1, [new StaffEmailSummaryItem("9007199254740994", 2, "Purchase", "Creator", null, false, "outstanding_purchase")],
                    1, [new StaffEmailSummaryItem("9007199254740995", 2, "Copy", "Creator", "123456", true, "additional_copies")],
                    new(1, 0, 12), new(0, 1, 0)));
            }
            else
            {
                var additionalCopy = row.Key is StaffEmailTemplateCatalog.AdditionalCopyReminder or StaffEmailTemplateCatalog.AdditionalCopyAssignment;
                rendered = StaffEmailTemplateRenderer.RenderRequest(template, new StaffEmailRequestValues(
                    2, "https://staff.example.org/staff/", "Casey Staff", "Morgan Staff", "Casey Staff", "Library Two",
                    "9007199254740993", additionalCopy ? "9007199254740994" : null, "suggestion", "123456",
                    "Sample <Title>", "Writer & Editor", "Print"));
            }
            Assert.IsFalse(rendered.Subject.Contains("{{", StringComparison.Ordinal), row.Key);
            Assert.IsFalse(rendered.BodyText.Contains("{{", StringComparison.Ordinal), row.Key);
            Assert.IsTrue(rendered.BodyText.Contains("https://staff.example.org/staff/?", StringComparison.Ordinal), row.Key);
        }
        var rejection = RejectionTemplatePolicy.Default([], 2);
        var expectedRejection = BuiltInEmailTemplateExpectations.All.Single(item => item.Key == "rejected");
        Assert.AreEqual(expectedRejection.Subject, rejection.Subject);
        Assert.AreEqual(expectedRejection.Body, rejection.Body);
        Deploy();
        CollectionAssert.AreEqual(initial, await ReadTemplatesAsync(), "Repeat deployment must preserve IDs, versions and all copy.");
        Deploy();
        CollectionAssert.AreEqual(initial, await ReadTemplatesAsync());
    }

    [TestMethod]
    public async Task HoldUpgradeReplacesBothFullCardDefaultsOnlyAsIntactSystemPairs()
    {
        const string subject = "Hold placed for {{title}}";
        const string first = "Hello {{name}},\n\n{{title}} by {{author}} in {{format}} format is now available in the catalog.\n\n" +
            "We have placed a hold on card {{barcode}}. You will receive the usual pickup notice when the item is ready.\n\n" +
            "Thank you for your suggestion.";
        const string second = "Hello {{name}},\n\nA hold has been placed on your card ({{barcode}}).\n\n" +
            "Title: {{title}} by {{author}}\nFormat: {{format}}\n\nPlease wait for your pickup notice before visiting the library.";
        var expected = BuiltInEmailTemplateExpectations.All.Single(row => row.Key == "hold_placed");
        var stock = (await ReadTemplatesAsync()).Single(row => row.Key == "hold_placed");
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await using var seed = new SqlCommand("""
            INSERT INTO asap.Organization (Id, DisplayName, OrganizationCodeId, ParentOrganizationId, IsActive)
            VALUES (2, N'Hold upgrade', 2, 1, 1), (3, N'Hold pin', 2, 1, 1);
            INSERT INTO asap.EmailTemplate
                (OrganizationId, SourceTemplateId, TemplateKey, SortOrder, SubjectTemplate, BodyTemplate, IsCustom, IsHidden)
            VALUES (2, @id, N'hold_placed', 40, @subject, NULL, 0, 0),
                   (3, @id, N'hold_placed', 40, @subject, @body, 0, 0);
            """, connection);
        seed.Parameters.AddWithValue("@id", stock.Id);
        seed.Parameters.AddWithValue("@subject", subject);
        seed.Parameters.AddWithValue("@body", second);
        await seed.ExecuteNonQueryAsync();
        var library = (await ReadTemplatesAsync()).Where(row => row.OrganizationId != 1).ToArray();
        foreach (var (subjectText, body, hidden, upgrade) in new[]
        {
            (subject + " ", first, false, false), (subject, second + " ", false, false),
            ("Custom", second, false, false), (subject, "Custom", false, false),
            (subject, second, true, false), (subject, first, false, true), (subject, second, false, true)
        })
        {
            await using var update = new SqlCommand("""
                UPDATE asap.EmailTemplate SET SubjectTemplate = @subject, BodyTemplate = @body, IsHidden = @hidden WHERE Id = @id;
                """, connection);
            update.Parameters.AddWithValue("@id", stock.Id);
            update.Parameters.AddWithValue("@subject", subjectText);
            update.Parameters.AddWithValue("@body", body);
            update.Parameters.AddWithValue("@hidden", hidden);
            await update.ExecuteNonQueryAsync();
            var before = (await ReadTemplatesAsync()).Single(row => row.Id == stock.Id);
            Deploy();
            var after = await ReadTemplatesAsync();
            var result = after.Single(row => row.Id == stock.Id);
            Assert.AreEqual(upgrade ? stock with { Subject = expected.Subject, Body = expected.Body, Version = result.Version } : before, result);
            CollectionAssert.AreEqual(library, after.Where(row => row.OrganizationId != 1).ToArray());
        }
        var once = await ReadTemplatesAsync();
        Deploy();
        CollectionAssert.AreEqual(once, await ReadTemplatesAsync());
    }

    [TestMethod]
    public async Task RejectedUpgradeRecognizesOnlyExactShippedPairsAndPreservesOverrides()
    {
        const string subject = "Update on your suggestion: {{title}}";
        const string first = "Hello {{name}},\n\nThank you for suggesting {{title}} by {{author}} in {{format}} format.\n\n" +
            "After review, we are not able to add this item to the collection at this time. We appreciate you taking the time to share your suggestion with us.\n\n" +
            "Thank you for helping us build a collection that reflects our community.";
        const string second = "Hello {{name}},\n\nThank you for suggesting this item for the collection.\n\nTitle: {{title}} by {{author}}\nFormat: {{format}}\n\n" +
            "After review, we are unable to add it at this time. We appreciate your suggestion.";
        var current = BuiltInEmailTemplateExpectations.All.Single(row => row.Key == "rejected");
        var stock = (await ReadTemplatesAsync()).Single(row => row.Key == "rejected");
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await using var seed = new SqlCommand("""
            INSERT INTO asap.Organization (Id, DisplayName, OrganizationCodeId, ParentOrganizationId, IsActive)
            VALUES (2, N'Rejection upgrade', 2, 1, 1);
            INSERT INTO asap.EmailTemplate
                (OrganizationId, SourceTemplateId, TemplateKey, SortOrder, SubjectTemplate, BodyTemplate, IsCustom, IsHidden)
            VALUES (2, @id, N'rejected', 50, NULL, @body, 0, 0),
                   (2, NULL, N'rejection:custom', 51, @subject, @body, 1, 0);
            INSERT INTO asap.WorkflowSettings (OrganizationId, OutstandingTimeoutRejectionTemplateId, UpdatedUtc)
            SELECT 2, Id, SYSUTCDATETIME() FROM asap.EmailTemplate WHERE OrganizationId = 2 AND IsCustom = 1;
            """, connection);
        seed.Parameters.AddWithValue("@id", stock.Id);
        seed.Parameters.AddWithValue("@subject", subject);
        seed.Parameters.AddWithValue("@body", second);
        await seed.ExecuteNonQueryAsync();
        var library = (await ReadTemplatesAsync()).Where(row => row.OrganizationId == 2).ToArray();
        foreach (var (subjectText, body, hidden, upgrade) in new[]
        {
            (subject, first, false, true), (subject, second, false, true),
            (subject + " ", second, false, false), (subject, first + " ", false, false),
            ("Custom", first, false, false), (subject, "Custom", false, false),
            (subject, second, true, false)
        })
        {
            await using var update = new SqlCommand("""
                UPDATE asap.EmailTemplate SET SubjectTemplate = @subject, BodyTemplate = @body, IsHidden = @hidden WHERE Id = @id;
                """, connection);
            update.Parameters.AddWithValue("@id", stock.Id);
            update.Parameters.AddWithValue("@subject", subjectText);
            update.Parameters.AddWithValue("@body", body);
            update.Parameters.AddWithValue("@hidden", hidden);
            await update.ExecuteNonQueryAsync();
            var before = (await ReadTemplatesAsync()).Single(row => row.Id == stock.Id);
            Deploy();
            var after = await ReadTemplatesAsync();
            var result = after.Single(row => row.Id == stock.Id);
            Assert.AreEqual(upgrade ? stock with { Subject = current.Subject, Body = current.Body, Version = result.Version } : before, result);
            CollectionAssert.AreEqual(library, after.Where(row => row.OrganizationId == 2).ToArray());
        }
        await using var selected = new SqlCommand(
            "SELECT OutstandingTimeoutRejectionTemplateId FROM asap.WorkflowSettings WHERE OrganizationId = 2", connection);
        Assert.AreEqual(library.Single(item => item.Custom).Id, (long)(await selected.ExecuteScalarAsync())!);
        var once = await ReadTemplatesAsync();
        Deploy();
        CollectionAssert.AreEqual(once, await ReadTemplatesAsync());
    }

    [TestMethod]
    public async Task StaffNoticeUpgradeKeepsOlderTasksWithoutInventingVerificationOrPublicationDates()
    {
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await using var seed = new SqlCommand("""
            ALTER TABLE asap.AdditionalCopyRequest DROP CONSTRAINT CK_AdditionalCopyRequest_TrustedBibId;
            ALTER TABLE asap.AdditionalCopyRequest DROP COLUMN TrustedBibId, ExactPublicationDate;
            INSERT INTO asap.Organization (Id, DisplayName, OrganizationCodeId, ParentOrganizationId, IsActive)
            VALUES (2, N'Task upgrade', 2, 1, 1);
            INSERT INTO asap.TitleRequest (LibraryOrganizationId, Barcode, Title, AutoHold, MaterialFormatId,
                Status, BibId, BibIdStaffVerified, ExactPublicationDate, CreatedUtc, UpdatedUtc)
            VALUES (2, N'123', N'Parent', 1, (SELECT MIN(Id) FROM asap.MaterialFormat),
                N'pending_hold', 81, 1, '20261101', SYSUTCDATETIME(), SYSUTCDATETIME());
            DECLARE @source bigint = SCOPE_IDENTITY();
            INSERT INTO asap.AdditionalCopyRequest (LibraryOrganizationId, SourceTitleRequestId, BibId, Title, Identifier,
                Publication, Status, CreatedUtc, UpdatedUtc)
            SELECT 2, sourceId, 81, N'Older task', N'0000123456', N'Fall', N'open', SYSUTCDATETIME(), SYSUTCDATETIME()
            FROM (VALUES (@source), (NULL)) sources(sourceId);
            """, connection);
        await seed.ExecuteNonQueryAsync();
        for (var iteration = 0; iteration < 2; iteration++)
        {
            Deploy();
            await using var context = new AsapDbContext(new DbContextOptionsBuilder<AsapDbContext>().UseSqlServer(target).Options);
            var tasks = await context.AdditionalCopyRequests.AsNoTracking().ToArrayAsync();
            Assert.HasCount(2, tasks);
            Assert.HasCount(1, tasks.Where(task => task.SourceTitleRequestId.HasValue).ToArray());
            foreach (var task in tasks)
            {
                Assert.AreEqual(81, task.BibId);
                Assert.AreEqual("0000123456", task.Identifier);
                Assert.AreEqual("Fall", task.Publication);
                Assert.IsNull(task.ExactPublicationDate);
                Assert.IsNull(task.TrustedBibId);
            }
        }
    }

    [TestMethod]
    public async Task StaffNoticeUpgradeOnlyRefreshesIntactHistoricalSystemPairs()
    {
        (string Key, string Subject, string Body)[] first =
        [
            ("staff_title_assignment", "ASAP request assigned",
                "Hello {{recipientName}},\n\n{{title}} has been assigned to you.\n\nAssigned by: {{actorName}}\nAssignee: {{assigneeName}}\nLibrary: {{libraryName}}\nTitle request: {{requestId}}\n\nTitle: {{title}}\nAuthor/creator: {{author}}\nFormat: {{format}}\n\nView request: {{requestUrl}}"),
            ("staff_purchase_reminder", "ASAP purchase reminder",
                "Hello {{recipientName}},\n\nPurchase requested for {{title}}.\n\nRequested by: {{actorName}}\nLibrary: {{libraryName}}\nTitle request: {{requestId}}\n\nTitle: {{title}}\nAuthor/creator: {{author}}\nFormat: {{format}}\nBIB: {{bibId}}\n\nView request: {{requestUrl}}"),
            ("staff_additional_copy_reminder", "ASAP additional-copy reminder",
                "Hello {{recipientName}},\n\nAdditional-copy task {{taskId}} for {{title}} (BIB {{bibId}}) was created.\n\nCreated by: {{actorName}}\nLibrary: {{libraryName}}\nTitle request: {{requestId}}\n\nTitle: {{title}}\nAuthor/creator: {{author}}\nFormat: {{format}}\n\nView task: {{requestUrl}}"),
            ("staff_additional_copy_assignment", "ASAP additional-copy task assigned",
                "Hello {{recipientName}},\n\nAdditional-copy task {{taskId}} for {{title}} has been assigned to you.\n\nAssigned by: {{actorName}}\nAssignee: {{assigneeName}}\nLibrary: {{libraryName}}\nTitle request: {{requestId}}\n\nTitle: {{title}}\nAuthor/creator: {{author}}\nFormat: {{format}}\nBIB: {{bibId}}\n\nView task: {{requestUrl}}"),
            ("staff_new_patron_request", "New purchase request: {{title}}",
                "Hello {{recipientName}},\n\nA new patron purchase request was submitted to {{libraryName}}.\n\nTitle request: {{requestId}}\nTitle: {{title}}\nAuthor/creator: {{author}}\nFormat: {{format}}\n\nView request: {{requestUrl}}")
        ];
        (string Key, string Subject, string Body)[] beforeResearch =
        [
            ("staff_title_assignment", "Title request assigned: {{title}}",
                "Hello {{recipientName}},\n\nA title request at {{libraryName}} has been assigned to you.\n\nAssigned by: {{actorName}}\nAssignee: {{assigneeName}}\n\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nRequest ID: {{requestId}}\n\nView request in ASAP: {{requestUrl}}"),
            ("staff_new_patron_request", "New purchase request — {{title}}",
                "Hello {{recipientName}},\n\nA patron submitted a new purchase request to {{libraryName}}.\n\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nRequest ID: {{requestId}}\n\nView request in ASAP: {{requestUrl}}")
        ];
        var previous = BuiltInEmailTemplateExpectations.PreviousStaff.Select(row => (row.Key, row.Subject, row.Body)).ToArray();
        (string Key, string Subject, string Body)[] beforeAssignmentStatus =
        [
            ("staff_new_patron_request", "New suggestion • #{{requestId}} • {{title}}",
                "Hello {{recipientName}},\n\n{{libraryName}} received a purchase suggestion on {{submissionDate}}.\n\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nISBN/UPC: {{identifier}}\nPublication: {{publication}}\nRequest #{{requestId}}\nAutomatic hold requested: {{autoHold}}\n\nReview suggestion in ASAP: {{requestUrl}}\n{{researchLinks}}")
        ];
        var initial = await ReadTemplatesAsync();
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await using var seed = new SqlCommand("""
            INSERT INTO asap.Organization (Id, DisplayName, OrganizationCodeId, ParentOrganizationId, IsActive)
            VALUES (2, N'Notice upgrade', 2, 1, 1);
            INSERT INTO asap.EmailTemplate
                (OrganizationId, SourceTemplateId, TemplateKey, SortOrder, SubjectTemplate, BodyTemplate, IsCustom, IsHidden)
            SELECT 2, Id, TemplateKey, SortOrder, NULL, @body, 0, 0
            FROM asap.EmailTemplate WHERE OrganizationId = 1 AND TemplateKey = N'staff_title_assignment'
            UNION ALL
            SELECT 2, Id, TemplateKey, SortOrder, NULL, @beforeStatus, 0, 0
            FROM asap.EmailTemplate WHERE OrganizationId = 1 AND TemplateKey = N'staff_new_patron_request'
            UNION ALL
            SELECT 2, Id, TemplateKey, SortOrder, SubjectTemplate, NULL, 0, 0
            FROM asap.EmailTemplate WHERE OrganizationId = 1 AND TemplateKey = N'staff_automatic_assignment';
            """, connection);
        seed.Parameters.AddWithValue("@body", beforeResearch[0].Body);
        seed.Parameters.AddWithValue("@beforeStatus", beforeAssignmentStatus[0].Body);
        await seed.ExecuteNonQueryAsync();
        var library = (await ReadTemplatesAsync()).Where(item => item.OrganizationId == 2).ToArray();
        Assert.HasCount(3, library);
        foreach (var (pairs, change) in new[]
        {
            (first, ""), (beforeResearch, "subject"), (beforeResearch, ""),
            (previous, "trailing subject"), (previous, "trailing body"), (previous, "subject"),
            (previous, "body"), (previous, "hidden"), (previous, ""),
            (beforeAssignmentStatus, "trailing subject"), (beforeAssignmentStatus, "trailing body"),
            (beforeAssignmentStatus, "subject"), (beforeAssignmentStatus, "body"),
            (beforeAssignmentStatus, "hidden"), (beforeAssignmentStatus, "")
        })
        {
            foreach (var (key, subject, body) in pairs)
            {
                await using var update = new SqlCommand("""
                    UPDATE asap.EmailTemplate SET SubjectTemplate = @subject, BodyTemplate = @body, IsHidden = @hidden
                    WHERE OrganizationId = 1 AND TemplateKey = @key;
                    """, connection);
                update.Parameters.AddWithValue("@subject", subject + (change switch { "trailing subject" => " ", "subject" => "!", _ => "" }));
                update.Parameters.AddWithValue("@body", body + (change switch { "trailing body" => " ", "body" => "!", _ => "" }));
                update.Parameters.AddWithValue("@hidden", change == "hidden");
                update.Parameters.AddWithValue("@key", key);
                Assert.AreEqual(1, await update.ExecuteNonQueryAsync());
            }
            var before = await ReadTemplatesAsync();
            Deploy();
            var after = await ReadTemplatesAsync();
            CollectionAssert.AreEqual(library, after.Where(item => item.OrganizationId == 2).ToArray());
            foreach (var pair in pairs)
            {
                var row = initial.Single(item => item.Key == pair.Key);
                var current = BuiltInEmailTemplateExpectations.Staff.Single(item => item.Key == pair.Key);
                var result = after.Single(item => item.Id == row.Id);
                Assert.AreEqual(change.Length > 0 ? before.Single(item => item.Id == row.Id) :
                    row with { Subject = current.Subject, Body = current.Body, Version = result.Version }, result, pair.Key + change);
            }
        }
        var upgraded = await ReadTemplatesAsync();
        Deploy();
        CollectionAssert.AreEqual(upgraded, await ReadTemplatesAsync());
    }

    [TestMethod]
    public async Task RedeployRefreshesExactStockInPlaceAndPreservesLineageAndNearMatches()
    {
        const string priorSubject = "New purchase request: {{title}}";
        const string priorBody = "Hello {{recipientName}},\n\nA new patron purchase request was submitted to {{libraryName}}.\n\n" +
            "Title request: {{requestId}}\nTitle: {{title}}\nAuthor/creator: {{author}}\nFormat: {{format}}\n\nView request: {{requestUrl}}";
        var fresh = await ReadTemplatesAsync();
        var system = fresh.Single(item => item.Key == StaffEmailTemplateCatalog.NewPatronRequest);
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await using var seed = new SqlCommand("""
            INSERT INTO [asap].[Organization] ([Id], [DisplayName], [OrganizationCodeId], [ParentOrganizationId], [IsActive])
            VALUES (2, N'Template upgrade library', 2, 1, 1);
            INSERT INTO [asap].[EmailTemplate]
                (OrganizationId, SourceTemplateId, TemplateKey, DisplayName, SortOrder, SubjectTemplate, BodyTemplate, IsCustom, IsHidden)
            SELECT 2, Id, TemplateKey, DisplayName, SortOrder, NULL, @body, 0, 0 FROM [asap].[EmailTemplate] WHERE Id = @id;
            UPDATE [asap].[EmailTemplate] SET SubjectTemplate = N'Suggestion received: {{title}}',
                BodyTemplate = @historical WHERE TemplateKey = 'suggestion_submitted';
            """, connection);
        seed.Parameters.AddWithValue("@id", system.Id);
        seed.Parameters.AddWithValue("@body", priorBody);
        seed.Parameters.AddWithValue("@historical", BuiltInEmailTemplateExpectations.HistoricalSubmissionBody);
        await seed.ExecuteNonQueryAsync();
        var library = (await ReadTemplatesAsync()).Single(item => item.OrganizationId == 2);
        foreach (var (subject, body, hidden, name) in new[]
        {
            (priorSubject, priorBody, false, system.Name), (priorSubject.ToUpperInvariant(), priorBody, false, system.Name),
            (priorSubject, priorBody + " ", false, system.Name), (priorSubject, priorBody + "\0", false, system.Name),
            (priorSubject, "", false, system.Name), (priorSubject, priorBody, true, system.Name),
            (priorSubject, priorBody, false, "Renamed")
        })
        {
            await using var update = new SqlCommand("""
                UPDATE [asap].[EmailTemplate] SET SubjectTemplate = @subject, BodyTemplate = @body,
                    IsHidden = @hidden, DisplayName = @name WHERE Id = @id;
                """, connection);
            update.Parameters.AddWithValue("@id", system.Id);
            update.Parameters.AddWithValue("@subject", subject);
            update.Parameters.AddWithValue("@body", body);
            update.Parameters.AddWithValue("@hidden", hidden);
            update.Parameters.AddWithValue("@name", name!);
            await update.ExecuteNonQueryAsync();
            var before = (await ReadTemplatesAsync()).Single(item => item.Id == system.Id);
            Deploy();
            var after = await ReadTemplatesAsync();
            var upgraded = after.Single(item => item.Id == system.Id);
            if (subject == priorSubject && body == priorBody && !hidden && name == system.Name)
            {
                Assert.AreEqual(system with { Version = upgraded.Version }, upgraded);
                await using var context = new AsapDbContext(new DbContextOptionsBuilder<AsapDbContext>().UseSqlServer(target).Options);
                var effective = await StaffEmailTemplateCatalog.LoadEffectiveAsync(context, 2, system.Key, CancellationToken.None);
                Assert.AreEqual(system.Subject, effective!.Subject);
                Assert.AreEqual(priorBody, effective.Body);
            }
            else
            {
                Assert.AreEqual(before, upgraded);
            }
            Assert.AreEqual(library, after.Single(item => item.Id == library.Id));
            Assert.AreEqual(fresh.Single(item => item.Key == "suggestion_submitted").Body,
                after.Single(item => item.Key == "suggestion_submitted").Body);
        }
    }

    [TestMethod]
    public async Task AutomaticAssignmentUpgradePreservesExistingSubscriptionsAndIndependentOptOuts()
    {
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await using var prepare = new SqlCommand("""
            ALTER TABLE asap.StaffUser DROP CONSTRAINT DF_StaffUser_AutomaticAssignmentEmailEnabled;
            ALTER TABLE asap.StaffUser DROP COLUMN AutomaticAssignmentEmailEnabled;
            INSERT INTO asap.StaffUser (UserPrincipalName, NormalizedUserPrincipalName, Role, OrganizationId, IsActive,
                NewPatronRequestEmailEnabled)
            VALUES ('first@example.org', 'FIRST@EXAMPLE.ORG', 'super_admin', 1, 1, 0),
                   ('second@example.org', 'SECOND@EXAMPLE.ORG', 'super_admin', 1, 0, 1);
            DELETE FROM asap.EmailTemplate WHERE TemplateKey = 'staff_automatic_assignment';
            """, connection);
        await prepare.ExecuteNonQueryAsync();
        Deploy();
        await using var db = new AsapDbContext(new DbContextOptionsBuilder<AsapDbContext>().UseSqlServer(target).Options);
        var users = await db.StaffUsers.OrderBy(item => item.Id).ToArrayAsync();
        Assert.IsFalse(users[0].NewPatronRequestEmailEnabled);
        Assert.IsTrue(users[1].NewPatronRequestEmailEnabled);
        Assert.IsTrue(users.All(item => item.AutomaticAssignmentEmailEnabled));
        users[1].AutomaticAssignmentEmailEnabled = false;
        var automatic = await db.EmailTemplates.SingleAsync(item => item.TemplateKey == "staff_automatic_assignment");
        var stock = BuiltInEmailTemplateExpectations.Staff.Single(item => item.Key == automatic.TemplateKey);
        Assert.AreEqual(stock.Subject, automatic.SubjectTemplate);
        Assert.AreEqual(stock.Body, automatic.BodyTemplate);
        automatic.SubjectTemplate = "Edited {{title}} ";
        automatic.IsHidden = true;
        await db.SaveChangesAsync();
        var templates = await ReadTemplatesAsync();
        Deploy();
        Deploy();
        CollectionAssert.AreEqual(templates, await ReadTemplatesAsync());
        var saved = await db.StaffUsers.AsNoTracking().OrderBy(item => item.Id).ToArrayAsync();
        Assert.IsFalse(saved[0].NewPatronRequestEmailEnabled);
        Assert.IsTrue(saved[0].AutomaticAssignmentEmailEnabled);
        Assert.IsTrue(saved[1].NewPatronRequestEmailEnabled);
        Assert.IsFalse(saved[1].AutomaticAssignmentEmailEnabled);
    }

    [TestMethod]
    public async Task StaffRequestPreferenceBackfillsExistingAccountsAndRedeploymentPreservesOptOuts()
    {
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await using (var prepareOldSchema = new SqlCommand("""
                         ALTER TABLE [asap].[StaffUser] DROP CONSTRAINT [DF_StaffUser_NewPatronRequestEmailEnabled];
                         ALTER TABLE [asap].[StaffUser] DROP COLUMN [NewPatronRequestEmailEnabled];
                         INSERT INTO [asap].[StaffUser]
                             ([UserPrincipalName], [NormalizedUserPrincipalName], [NotificationEmail], [Role], [OrganizationId], [IsActive])
                         VALUES
                             (N'existing-staff@example.org', N'EXISTING-STAFF@EXAMPLE.ORG', N'existing-staff@example.org', N'super_admin', 1, 1);
                         """, connection))
        {
            await prepareOldSchema.ExecuteNonQueryAsync();
        }

        Deploy();
        var existing = await ReadPreferenceAsync(connection, "EXISTING-STAFF@EXAMPLE.ORG");
        Assert.IsTrue(existing, "Adding the non-null default must initialize an existing account as subscribed.");

        await using (var optOut = new SqlCommand(
                         "UPDATE [asap].[StaffUser] SET [NewPatronRequestEmailEnabled] = 0 WHERE [NormalizedUserPrincipalName] = N'EXISTING-STAFF@EXAMPLE.ORG';",
                         connection))
        {
            await optOut.ExecuteNonQueryAsync();
        }
        Deploy();
        Assert.IsFalse(await ReadPreferenceAsync(connection, "EXISTING-STAFF@EXAMPLE.ORG"),
            "A later DACPAC deployment must not reset an explicit opt-out.");

        using var modelContext = new AsapDbContext(new DbContextOptionsBuilder<AsapDbContext>().UseSqlServer(target).Options);
        var property = modelContext.Model.FindEntityType(typeof(StaffUser))!
            .FindProperty(nameof(StaffUser.NewPatronRequestEmailEnabled))!;
        Assert.AreEqual(true, property.GetDefaultValue());
        Assert.AreEqual(true, property.Sentinel);
        await using (var context = new AsapDbContext(new DbContextOptionsBuilder<AsapDbContext>().UseSqlServer(target).Options))
        {
            var newDefault = new StaffUser
            {
                UserPrincipalName = "new-default@example.org",
                NormalizedUserPrincipalName = "NEW-DEFAULT@EXAMPLE.ORG",
                NotificationEmail = "new-default@example.org",
                Role = StaffRole.SuperAdmin,
                OrganizationId = 1,
                IsActive = true
            };
            var newOptOut = new StaffUser
            {
                UserPrincipalName = "explicit-opt-out@example.org",
                NormalizedUserPrincipalName = "EXPLICIT-OPT-OUT@EXAMPLE.ORG",
                NotificationEmail = "explicit-opt-out@example.org",
                Role = StaffRole.SuperAdmin,
                OrganizationId = 1,
                IsActive = true,
                NewPatronRequestEmailEnabled = false,
                AutomaticAssignmentEmailEnabled = false
            };
            context.StaffUsers.AddRange(newDefault, newOptOut);
            await context.SaveChangesAsync();
            Assert.IsTrue((await context.StaffUsers.AsNoTracking().SingleAsync(item => item.Id == newDefault.Id)).AutomaticAssignmentEmailEnabled);
            Assert.IsFalse((await context.StaffUsers.AsNoTracking().SingleAsync(item => item.Id == newOptOut.Id)).AutomaticAssignmentEmailEnabled);
            Assert.IsTrue(await context.StaffUsers.AsNoTracking()
                .Where(item => item.Id == newDefault.Id)
                .Select(item => item.NewPatronRequestEmailEnabled)
                .SingleAsync());
            Assert.IsFalse(await context.StaffUsers.AsNoTracking()
                .Where(item => item.Id == newOptOut.Id)
                .Select(item => item.NewPatronRequestEmailEnabled)
                .SingleAsync(), "EF must send an explicit false value instead of using the database default.");
        }
    }


    [TestMethod]
    public async Task PatronDefaultsAndExplicitOverridesRemainUnchangedOnRedeployment()
    {
        var old = new[]
        {
            "You have successfully submitted your material suggestion! Check your email inbox for status updates.<div>Thank you for using our suggestion service.</div>",
            "This suggestion has already been submitted from your account. Your previous request was submitted on {{duplicate_date}} and is currently {{duplicate_status}}.<div>Thank you for using this library's suggestion service.</div>",
            "<p>This is an eBook suggestion, please use Libby to notify us of your interest.</p><p><a href=\"https://help.libbyapp.com/en-us/6260.htm\" target=\"_blank\" rel=\"noreferrer\">Learn how to suggest a purchase using Libby here.</a></p>",
            "<p>This is an eAudiobook suggestion, please use Libby to notify us of your interest.</p><p><a href=\"https://help.libbyapp.com/en-us/6260.htm\" target=\"_blank\" rel=\"noreferrer\">Learn how to suggest a purchase using Libby here.</a></p>"
        };
        var expected = new[]
        {
            "You have successfully submitted your material suggestion! Check your email inbox for status updates.\n\nThank you for using our suggestion service.",
            "This suggestion has already been submitted from your account. Your previous request was submitted on {{duplicate_date}} and is currently {{duplicate_status}}.\n\nThank you for using this library's suggestion service.",
            "This is an eBook suggestion, please use Libby to notify us of your interest.\n\nLearn how to suggest a purchase using Libby here:\nhttps://help.libbyapp.com/en-us/6260.htm",
            "This is an eAudiobook suggestion, please use Libby to notify us of your interest.\n\nLearn how to suggest a purchase using Libby here:\nhttps://help.libbyapp.com/en-us/6260.htm"
        };
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        var fresh = await ReadPatronMessagesAsync(connection);
        CollectionAssert.AreEqual(expected, fresh[1].Messages);
        // Every other editable PatronSettings default is already ordinary text.
        await using (var command = new SqlCommand("SELECT * FROM [asap].[PatronSettings] WHERE [OrganizationId] = 1;", connection))
        await using (var reader = await command.ExecuteReaderAsync())
        {
            Assert.IsTrue(await reader.ReadAsync());
            for (var index = 0; index < reader.FieldCount; index++)
            {
                if (!reader.IsDBNull(index) && reader.GetFieldType(index) == typeof(string))
                {
                    Assert.IsFalse(reader.GetString(index).Contains('<'), reader.GetName(index));
                }
            }
        }
        for (var organizationId = 1; organizationId <= 8; organizationId++)
        {
            await using var command = connection.CreateCommand();
            command.CommandText = """
                IF @org <> 1
                BEGIN
                    INSERT INTO [asap].[Organization] ([Id], [DisplayName], [OrganizationCodeId], [ParentOrganizationId], [IsActive])
                    VALUES (@org, N'Patron message regression', 2, 1, 1);
                    INSERT INTO [asap].[PatronSettings] ([OrganizationId], [UpdatedUtc]) VALUES (@org, SYSUTCDATETIME());
                END;
                UPDATE [asap].[PatronSettings] SET [SuccessMessage] = @success, [AlreadySubmittedMessage] = @duplicate,
                    [EbookMessage] = @ebook, [EaudiobookMessage] = @audio WHERE [OrganizationId] = @org;
                """;
            command.Parameters.AddWithValue("@org", organizationId);
            for (var index = 0; index < old.Length; index++)
            {
                string? value = organizationId switch
                {
                    3 => old[index] + "\nCustomized",
                    4 => old[index] + " ",
                    5 => old[index].ToUpperInvariant(),
                    6 => string.Empty,
                    7 => null,
                    8 => old[index] + "\0",
                    _ => old[index]
                };
                command.Parameters.AddWithValue(new[] { "@success", "@duplicate", "@ebook", "@audio" }[index], (object?)value ?? DBNull.Value);
            }
            await command.ExecuteNonQueryAsync();
        }
        await using (var command = new SqlCommand("""
            UPDATE [asap].[MaterialFormat] SET [Message] = @ebook WHERE [OwnerOrganizationId] = 1 AND [Code] = N'ebook';
            INSERT INTO [asap].[MaterialFormatOverride] ([LibraryOrganizationId], [MaterialFormatId], [Message])
            SELECT 2, [Id], @audio FROM [asap].[MaterialFormat] WHERE [OwnerOrganizationId] = 1 AND [Code] = N'eaudiobook';
            """, connection))
        {
            command.Parameters.AddWithValue("@ebook", old[2]);
            command.Parameters.AddWithValue("@audio", old[3]);
            await command.ExecuteNonQueryAsync();
        }
        var before = await ReadPatronMessagesAsync(connection);
        Deploy();
        var after = await ReadPatronMessagesAsync(connection);
        foreach (var id in new[] { 1, 2 })
        {
            CollectionAssert.AreEqual(before[id].Messages, after[id].Messages);
            Assert.AreEqual(before[id].Version, after[id].Version);
        }
        foreach (var id in Enumerable.Range(3, 6))
        {
            CollectionAssert.AreEqual(before[id].Messages, after[id].Messages, $"Custom/blank/inherited scope {id}");
            Assert.AreEqual(before[id].Version, after[id].Version, "Nondefault rows must not be touched.");
        }
        var formatVersions = new List<string>();
        for (var iteration = 0; iteration < 2; iteration++)
        {
            await using var command = new SqlCommand("""
                SELECT [Message], CONVERT(varchar(20), [RowVersion], 2) FROM [asap].[MaterialFormat]
                WHERE [OwnerOrganizationId] = 1 AND [Code] = N'ebook'
                UNION ALL SELECT [Message], CONVERT(varchar(20), [RowVersion], 2) FROM [asap].[MaterialFormatOverride];
                """, connection);
            await using var reader = await command.ExecuteReaderAsync();
            var rows = new List<string>();
            while (await reader.ReadAsync())
            {
                Assert.AreEqual(old[rows.Count + 2], reader.GetString(0));
                rows.Add(reader.GetString(1));
            }
            Assert.AreEqual(2, rows.Count);
            if (iteration == 0)
            {
                formatVersions = rows;
                await reader.DisposeAsync();
                Deploy();
            }
            else
            {
                CollectionAssert.AreEqual(formatVersions, rows);
            }
        }
        var repeated = await ReadPatronMessagesAsync(connection);
        foreach (var id in after.Keys)
        {
            CollectionAssert.AreEqual(after[id].Messages, repeated[id].Messages);
            Assert.AreEqual(after[id].Version, repeated[id].Version, "Reconciliation is idempotent, including rowversions.");
        }
    }

    private static async Task<Dictionary<int, (string?[] Messages, string Version)>> ReadPatronMessagesAsync(SqlConnection connection)
    {
        await using var command = new SqlCommand("""
            SELECT [OrganizationId], [SuccessMessage], [AlreadySubmittedMessage], [EbookMessage], [EaudiobookMessage],
                CONVERT(varchar(20), [RowVersion], 2) FROM [asap].[PatronSettings] ORDER BY [OrganizationId];
            """, connection);
        await using var reader = await command.ExecuteReaderAsync();
        var rows = new Dictionary<int, (string?[], string)>();
        while (await reader.ReadAsync())
        {
            rows.Add(reader.GetInt32(0), (Enumerable.Range(1, 4).Select(index => reader.IsDBNull(index) ? null : reader.GetString(index)).ToArray(), reader.GetString(5)));
        }
        return rows;
    }

    private void Deploy() => new DacpacDeploymentService().Deploy(target, TestArtifactPaths.FindDacpac());

    private sealed record TemplateRow(long Id, int OrganizationId, string Key, long? SourceId, string? Name,
        string? Subject, string? Body, bool Hidden, bool Custom, int SortOrder, string Version);

    private async Task<List<TemplateRow>> ReadTemplatesAsync()
    {
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await using var command = new SqlCommand("""
            SELECT [Id], [OrganizationId], [TemplateKey], [SourceTemplateId], [DisplayName],
                   [SubjectTemplate], [BodyTemplate], [IsHidden], [IsCustom], [SortOrder], [RowVersion]
            FROM [asap].[EmailTemplate] ORDER BY [Id];
            """, connection);
        await using var reader = await command.ExecuteReaderAsync();
        var rows = new List<TemplateRow>();
        while (await reader.ReadAsync())
        {
            string? Text(int index) => reader.IsDBNull(index) ? null : reader.GetString(index);
            rows.Add(new(reader.GetInt64(0), reader.GetInt32(1), reader.GetString(2),
                reader.IsDBNull(3) ? null : reader.GetInt64(3), Text(4), Text(5), Text(6),
                reader.GetBoolean(7), reader.GetBoolean(8), reader.GetInt32(9), Convert.ToBase64String((byte[])reader[10])));
        }
        return rows;
    }

    private static async Task<bool> ReadPreferenceAsync(SqlConnection connection, string normalizedEmail)
    {
        await using var command = new SqlCommand(
            "SELECT [NewPatronRequestEmailEnabled] FROM [asap].[StaffUser] WHERE [NormalizedUserPrincipalName] = @email;",
            connection);
        command.Parameters.Add("@email", System.Data.SqlDbType.NVarChar, 320).Value = normalizedEmail;
        return Convert.ToBoolean(await command.ExecuteScalarAsync());
    }

    private static async Task<List<string>> ReadSendersAsync(SqlConnection connection)
    {
        await using var command = new SqlCommand("""
            SELECT [OrganizationId], [FromAddress], [FromName], [UpdatedUtc]
            FROM [asap].[EmailSettings] ORDER BY [OrganizationId];
            """, connection);
        await using var reader = await command.ExecuteReaderAsync();
        var rows = new List<string>();
        while (await reader.ReadAsync())
        {
            rows.Add($"{reader.GetInt32(0)}|{reader.GetString(1)}|{reader.GetString(2)}|{reader.GetDateTime(3):O}");
        }
        return rows;
    }

    private static async Task<List<string>> ReadEmailVersionsAsync(SqlConnection connection)
    {
        await using var command = new SqlCommand("SELECT CONVERT(varchar(20), [RowVersion], 2) FROM [asap].[EmailSettings] ORDER BY [OrganizationId];", connection);
        await using var reader = await command.ExecuteReaderAsync();
        var rows = new List<string>();
        while (await reader.ReadAsync())
        {
            rows.Add(reader.GetString(0));
        }
        return rows;
    }

    private static async Task ExecuteAsync(SqlConnection connection, string sql)
    {
        await using var command = new SqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync();
    }
}
