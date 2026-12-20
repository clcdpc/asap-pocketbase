using System.Diagnostics;
using System.Text.Json;
using Asap.Web.Infrastructure.Testing;
using Microsoft.Data.SqlClient;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    [TestCategory(TestCategories.Browser)]
    [DataRow(false)]
    [DataRow(true)]
    public async Task Campaign2SettingsEditorPreservesIdentityOwnershipAndConditionalFieldsThroughSqlAndReload(bool libraryAdmin)
    {
        factory!.UseKestrel(options => options.Listen(System.Net.IPAddress.Loopback, 0));
        var superAdmin = await ReadConfiguredSuperAdminAsync();
        using var client = factory.CreateClient();
        AddTestingStaffHeaders(client, superAdmin.Id, superAdmin.EntraTenantId, superAdmin.AuthenticationEmail);
        var libraryId = await ReserveSettingsCourseLibraryIdAsync();
        var originalFormat = await ReadSystemFormatEvidenceAsync("book");
        long originalIdentity;
        object originalSuccessMessage;
        object originalSubmissionBody;
        string originalWeeklySubject;
        string originalWeeklyBody;
        var rawWeeklySubject = libraryAdmin ? "Weekly {{na\r\nïve}}" : "Weekly {{wr\nong}}";
        const string rawLibrarySubject = "Library {{na\r\nïve}}";
        const string weeklyBody = "Résumé — 東京 {{submissionCount}} {{x-y}} {{𐐀}}";
        const string rawSubmissionBody = "  Campaign submission line one\r\nCampaign submission line two  ";
        const string rawCustomBody = "  Raw line one\r\nRaw line two {{name}} & é  ";
        var auditBefore = await ReadAuditHighWatermarkAsync();
        var outboxBefore = await ReadCountAsync("SELECT COUNT(*) FROM [asap].[EmailOutbox];");
        var suffix = Guid.NewGuid().ToString("N");
        var email = $"campaign2-{suffix}@example.org";
        var staffId = superAdmin.Id;
        Assert.AreEqual(0, await ReadCountAsync("""
            SELECT COUNT(*) FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1
              AND [TemplateKey] IN (N'rejection:template_1', N'rejection:template_2', N'rejection:template_3');
            """), "The isolated fixture must not replace an existing named-template witness.");
        await using (var connection = new SqlConnection(databaseConnectionString))
        {
            await connection.OpenAsync(TestContext.CancellationToken);
            await using var command = connection.CreateCommand();
            command.CommandText = "SELECT CONVERT(bigint, IDENT_CURRENT(N'[asap].[EmailTemplate]'));";
            originalIdentity = (long)(await command.ExecuteScalarAsync(TestContext.CancellationToken))!;
            command.CommandText = "SELECT [SuccessMessage] FROM [asap].[PatronSettings] WHERE [OrganizationId] = 1;";
            originalSuccessMessage = (await command.ExecuteScalarAsync(TestContext.CancellationToken))!;
            command.CommandText = "SELECT [BodyTemplate] FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1 AND [TemplateKey] = N'suggestion_submitted';";
            originalSubmissionBody = (await command.ExecuteScalarAsync(TestContext.CancellationToken))!;
            command.CommandText = "SELECT [SubjectTemplate], [BodyTemplate] FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1 AND [TemplateKey] = N'staff_weekly_summary';";
            await using var weekly = await command.ExecuteReaderAsync(TestContext.CancellationToken);
            Assert.IsTrue(await weekly.ReadAsync(TestContext.CancellationToken));
            originalWeeklySubject = weekly.GetString(0);
            originalWeeklyBody = weekly.GetString(1);
        }
        try
        {
            await ExecuteNonQueryAsync("""
                INSERT INTO [asap].[Organization]
                    ([Id], [DisplayName], [Abbreviation], [OrganizationCodeId], [ParentOrganizationId], [IsActive])
                VALUES (@org, N'Campaign 2 library', N'C2', 2, 1, 1);
                INSERT INTO [asap].[EmailTemplate]
                    ([OrganizationId], [TemplateKey], [SourceTemplateId], [SubjectTemplate], [IsHidden], [IsCustom], [SortOrder])
                SELECT @org, [TemplateKey], [Id], @librarySubject, 0, 0, [SortOrder]
                FROM [asap].[EmailTemplate]
                WHERE @libraryAdmin = 0 AND [OrganizationId] = 1 AND [TemplateKey] = N'staff_weekly_summary';
                SET IDENTITY_INSERT [asap].[EmailTemplate] ON;
                INSERT INTO [asap].[EmailTemplate]
                    ([Id], [OrganizationId], [TemplateKey], [DisplayName], [SubjectTemplate], [BodyTemplate], [IsHidden], [IsCustom], [SortOrder])
                VALUES (9007199254740993, 1, N'rejection:template_1', N'Campaign 2 first', N'First {{title}}', N'  First body {{title}}' + NCHAR(13) + NCHAR(10) + N'Second line  ', 0, 0, 9810),
                       (9007199254740995, 1, N'rejection:template_3', N'Campaign 2 third', N'Third {{title}}', N'Third body {{title}}', 0, 0, 9830);
                SET IDENTITY_INSERT [asap].[EmailTemplate] OFF;
                UPDATE [asap].[EmailTemplate] SET [BodyTemplate] = @submissionBody
                WHERE [OrganizationId] = 1 AND [TemplateKey] = N'suggestion_submitted';
                UPDATE [asap].[EmailTemplate] SET [SubjectTemplate] = @weeklySubject
                WHERE [OrganizationId] = 1 AND [TemplateKey] = N'staff_weekly_summary';
                """, ("@org", libraryId), ("@submissionBody", rawSubmissionBody), ("@weeklySubject", rawWeeklySubject),
                ("@libraryAdmin", libraryAdmin), ("@librarySubject", rawLibrarySubject));
            if (libraryAdmin)
            {
                await using var connection = new SqlConnection(databaseConnectionString);
                await connection.OpenAsync();
                await using var command = connection.CreateCommand();
                command.CommandText = """
                    INSERT INTO [asap].[StaffUser]
                        ([EntraTenantId], [EntraObjectId], [UserPrincipalName], [NormalizedUserPrincipalName],
                         [DisplayName], [NotificationEmail], [Role], [OrganizationId], [IsActive])
                    OUTPUT INSERTED.[Id]
                    VALUES (@tenant, NEWID(), @email, UPPER(@email), N'Campaign 2 admin', @email, N'admin', @org, 1);
                    """;
                command.Parameters.AddWithValue("@tenant", superAdmin.EntraTenantId);
                command.Parameters.AddWithValue("@email", email);
                command.Parameters.AddWithValue("@org", libraryId);
                staffId = (long)(await command.ExecuteScalarAsync())!;
            }

            var repository = Path.GetDirectoryName(TestArtifactPaths.FindRepositoryFile("Asap.sln"))!;
            var artifacts = Path.Combine(repository, ".artifacts", "browser", $"settings-campaign2-{suffix}");
            Directory.CreateDirectory(artifacts);
            var startInfo = new ProcessStartInfo
            {
                FileName = "node", WorkingDirectory = repository,
                RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false
            };
            foreach (var argument in new[]
            {
                Path.Combine(repository, "tests", "browser", "settings.cjs"),
                client.BaseAddress!.GetLeftPart(UriPartial.Authority), artifacts, staffId.ToString(),
                superAdmin.EntraTenantId.ToString(), libraryAdmin ? email : superAdmin.AuthenticationEmail,
                libraryAdmin ? "campaign2-library-admin" : "campaign2", libraryId.ToString(), suffix
            })
            {
                startInfo.ArgumentList.Add(argument);
            }
            var (exitCode, stdout, stderr) = await OwnedTestProcess.RunAsync(startInfo, TestContext.CancellationToken, TimeSpan.FromMinutes(4));
            var output = stdout + Environment.NewLine + stderr;
            Assert.AreEqual(0, exitCode, output);
            using var report = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(artifacts, "settings-browser-results.json")));
            Assert.IsTrue(report.RootElement.GetProperty(libraryAdmin ? "campaign2LibraryAdmin" : "campaign2SystemAndInheritance").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("unicodeTemplateValidation").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("staffTemplateRequiredContent").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("namedOverrideEditsBackToSystem").GetBoolean());
            Assert.AreEqual(0, report.RootElement.GetProperty("externalRequests").GetInt32());
            Assert.AreEqual(0, report.RootElement.GetProperty("pageErrors").GetArrayLength());
            Assert.HasCount(16, report.RootElement.GetProperty("states").EnumerateArray().ToArray());
            var templateCards = report.RootElement.GetProperty("emailTemplateCards");
            CollectionAssert.AreEqual(new[] { "email-template-subject", "email-template-body-forced-colors",
                    "email-template-additional-subject-forced-colors", "email-template-additional-body-forced-colors" },
                templateCards.GetProperty("pickerFields").EnumerateArray().Select(item => item.GetString()).ToArray());
            Assert.IsTrue(templateCards.GetProperty("nativeHistory").GetBoolean());
            Assert.IsTrue(templateCards.GetProperty("collapsedValidation").GetBoolean());
            Assert.IsTrue(templateCards.GetProperty("stableRows").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("customTemplateDeleteRoundTrip").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("customTemplateOrderingRoundTrip").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("templateRawTextPreserved").GetBoolean());
            CollectionAssert.AreEqual(new[] { "email-template-desktop", "email-template-mobile", "email-template-forced-colors",
                    "email-template-invalid", "email-template-additional-desktop", "email-template-additional-mobile" },
                templateCards.GetProperty("contexts").EnumerateArray().Select(item => item.GetProperty("name").GetString()).ToArray());
            Assert.IsTrue(report.RootElement.GetProperty("patronTextRoundTrip").GetBoolean());
            if (!libraryAdmin)
            {
                Assert.IsTrue(report.RootElement.GetProperty("providerIdentityRoundTrip").GetBoolean());
            }
            Assert.AreEqual(outboxBefore, await ReadCountAsync("SELECT COUNT(*) FROM [asap].[EmailOutbox];"));
            Assert.AreEqual(1, await ReadCountWithParameterAsync("""
                SELECT COUNT(*) FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1
                  AND [TemplateKey] = N'staff_weekly_summary' AND [SubjectTemplate] = @subject AND [BodyTemplate] = @body;
                """, ("@subject", rawWeeklySubject), ("@body", libraryAdmin ? originalWeeklyBody : weeklyBody)),
                "Saving the weekly body must preserve the raw System subject.");
            Assert.AreEqual(1, await ReadCountWithParameterAsync("""
                SELECT COUNT(*) FROM [asap].[EmailTemplate] WHERE [OrganizationId] = @org
                  AND [TemplateKey] = N'staff_weekly_summary' AND [BodyTemplate] = @body
                  AND [SubjectTemplate] IS NOT DISTINCT FROM @subject;
                """, ("@org", libraryId), ("@body", weeklyBody), ("@subject", libraryAdmin ? DBNull.Value : rawLibrarySubject)),
                "The library keeps the explicit Body pin and either inherits Subject or retains its raw override.");
            Assert.AreEqual(1, await ReadCountWithParameterAsync("""
                SELECT COUNT(*) FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1
                  AND [TemplateKey] = N'suggestion_submitted' AND [BodyTemplate] = @body;
                """, ("@body", rawSubmissionBody)), "Unrelated template changes preserve raw built-in CRLF/whitespace text.");
            Assert.AreEqual(1, await ReadCountWithParameterAsync("""
                SELECT COUNT(*) FROM [asap].[EmailTemplate] WHERE [OrganizationId] = @org
                  AND [TemplateKey] = N'purchase_approved' AND [IsCustom] = 1 AND [BodyTemplate] = @body;
                """, ("@org", libraryId), ("@body", rawCustomBody)), "Sibling order/delete preserves exact raw custom text.");
            Assert.AreEqual(1, await ReadCountWithParameterAsync("""
                SELECT COUNT(*) FROM [asap].[EmailTemplate]
                WHERE [OrganizationId] = @org AND [SourceTemplateId] = @source
                  AND [SubjectTemplate] IS NULL AND [BodyTemplate] = @body AND [IsCustom] = 0;
                """, ("@org", libraryId), ("@source", libraryAdmin ? 9007199254740993L : 9007199254740996L),
                ("@body", libraryAdmin ? "Library admin {{title}}" : "Library body: {{title}}")),
                "The actual editor must preserve sparse library lineage in authoritative SQL.");
            if (!libraryAdmin)
            {
                Assert.IsTrue(report.RootElement.GetProperty("systemTemplateOrderingRoundTrip").GetBoolean());
                Assert.IsTrue(report.RootElement.GetProperty("duplicateTemplateKeyBlocked").GetBoolean());
                Assert.IsTrue(report.RootElement.GetProperty("duplicateTemplateHttpRollback").GetBoolean());
                Assert.AreEqual(1, await ReadCountWithParameterAsync("""
                    SELECT COUNT(*) FROM [asap].[EmailTemplate]
                    WHERE [Id] = 9007199254740996 AND [OrganizationId] = 1 AND [TemplateKey] = @key
                      AND [SubjectTemplate] = N'Updated System subject {{title}}' AND [BodyTemplate] = @body;
                    """, ("@body", "First\n{{title}} & last"),
                    ("@key", report.RootElement.GetProperty("generatedSystemTemplateKey").GetString()!)));
                var savedFormat = await ReadSystemFormatEvidenceAsync("book");
                Assert.AreEqual("none", savedFormat.MessageBehavior);
                Assert.AreEqual("Draft conditional text & é", savedFormat.Message);
            }
        }
        finally
        {
            await ExecuteNonQueryAsync("""
                DELETE FROM [asap].[EmailTemplate] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1
                  AND ([TemplateKey] IN (N'rejection:template_1', N'rejection:template_3') OR [Id] = 9007199254740996);
                DELETE FROM [asap].[AdministrativeAudit] WHERE [Id] > @auditBefore;
                DELETE FROM [asap].[StaffUser] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[EmailSettings] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[PatronSettings] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[ExternalSearchProviderOverride] WHERE [LibraryOrganizationId] = @org;
                DELETE FROM [asap].[ExternalSearchProvider] WHERE [Label] LIKE @providerLabel;
                UPDATE [asap].[PatronSettings] SET [SuccessMessage] = @success WHERE [OrganizationId] = 1;
                UPDATE [asap].[EmailTemplate] SET [BodyTemplate] = @submissionBody
                WHERE [OrganizationId] = 1 AND [TemplateKey] = N'suggestion_submitted';
                UPDATE [asap].[EmailTemplate] SET [SubjectTemplate] = @weeklySubject, [BodyTemplate] = @weeklyBody
                WHERE [OrganizationId] = 1 AND [TemplateKey] = N'staff_weekly_summary';
                DELETE FROM [asap].[WorkflowSettings] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[Organization] WHERE [Id] = @org;
                UPDATE [asap].[MaterialFormat] SET [MessageBehavior] = @behavior, [Message] = @message
                WHERE [OwnerOrganizationId] = 1 AND [Code] = N'book';
                """, ("@org", libraryId), ("@auditBefore", auditBefore),
                ("@behavior", (object?)originalFormat.MessageBehavior ?? DBNull.Value),
                ("@message", (object?)originalFormat.Message ?? DBNull.Value),
                ("@success", originalSuccessMessage), ("@submissionBody", originalSubmissionBody),
                ("@weeklySubject", originalWeeklySubject), ("@weeklyBody", originalWeeklyBody),
                ("@providerLabel", $"UI refinements provider {suffix}%"));
            if (originalIdentity > 0)
            {
                await ExecuteNonQueryAsync($"DBCC CHECKIDENT (N'[asap].[EmailTemplate]', RESEED, {originalIdentity}) WITH NO_INFOMSGS;");
            }
        }
    }
}
