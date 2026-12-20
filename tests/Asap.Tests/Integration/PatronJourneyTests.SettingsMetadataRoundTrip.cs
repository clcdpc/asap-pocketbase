using System.Diagnostics;
using System.Text.Json;
using Asap.Web.Infrastructure.Testing;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    [TestCategory(TestCategories.Browser)]
    public async Task LibrarySettingsProductionGetEditorPostPreservesOverrideAndOwnedMetadata()
    {
        factory!.UseKestrel(options => options.Listen(System.Net.IPAddress.Loopback, 0));
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = factory.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var libraryId = await ReserveSettingsCourseLibraryIdAsync();
        var suffix = Guid.NewGuid().ToString("N");
        var beforeOutbox = await ReadCountAsync("SELECT COUNT(*) FROM [asap].[EmailOutbox];");
        var beforeEvents = await ReadCountAsync("SELECT COUNT(*) FROM [asap].[TitleRequestEvent];");
        var beforeAudit = await ReadAuditHighWatermarkAsync();
        const string readExclusions = "SELECT [ExcludedPromotionToms] FROM [asap].[WorkflowSettings] WHERE [OrganizationId] = @org;";
        var originalExclusions = await ReadNullableStringAsync(readExclusions, "@org", 1);
        try
        {
            await ExecuteNonQueryAsync("""
                UPDATE [asap].[WorkflowSettings] SET [ExcludedPromotionToms] = N'ebk,retired' WHERE [OrganizationId] = 1;
                INSERT INTO [asap].[Organization]
                    ([Id], [DisplayName], [Abbreviation], [OrganizationCodeId], [ParentOrganizationId], [IsActive])
                VALUES (@org, N'Override metadata witness with a long library name for accessible Settings scope options', N'OMW', 2, 1, 1);
                INSERT INTO [asap].[ExternalSearchProvider]
                    ([OrganizationId], [ProviderKey], [Label], [UrlTemplate], [IsEnabled], [SortOrder])
                VALUES (1, N'audit_provider_a_' + @suffix, N'System provider A', N'https://catalog.example.org/a?q={query}', 1, 9811),
                       (1, N'audit_provider_b_' + @suffix, N'System provider B', N'https://catalog.example.org/b?q={query}', 1, 9813),
                       (1, N'audit_provider_inherited_' + @suffix, N'Inherited provider', N'https://catalog.example.org/inherited?q={query}', 1, 9815);
                INSERT INTO [asap].[MaterialFormat]
                    ([OwnerOrganizationId], [Code], [Label], [SortOrder], [IsEnabled], [CreatedUtc], [UpdatedUtc])
                VALUES (1, N'audit_format_a_' + @suffix, N'System format A', 9707, 1, SYSUTCDATETIME(), SYSUTCDATETIME()),
                       (1, N'audit_format_b_' + @suffix, N'System format B', 9719, 1, SYSUTCDATETIME(), SYSUTCDATETIME()),
                       (1, N'audit_inherited_' + @suffix, N'Inherited format', 9723, 1, SYSUTCDATETIME(), SYSUTCDATETIME()),
                       (@org, N'audit_custom_' + @suffix, N'Owned format', 9741, 1, SYSUTCDATETIME(), SYSUTCDATETIME()),
                       (@org, N'audit_sparse_' + @suffix, N'Sparse owned format', 9751, 1, SYSUTCDATETIME(), SYSUTCDATETIME()),
                       (@org, N'audit_retired_' + @suffix, N'Retired owned format', 9757, 0, SYSUTCDATETIME(), SYSUTCDATETIME());
                INSERT INTO [asap].[EmailTemplate]
                    ([OrganizationId], [TemplateKey], [DisplayName], [SubjectTemplate], [BodyTemplate], [IsHidden], [IsCustom], [SortOrder])
                VALUES (1, N'rejection:audit_reset_' + @suffix, N'Reset lineage witness', N'System reset subject', N'System reset body', 0, 0, 9900),
                       (@org, N'rejection:audit_reset_custom_' + @suffix, N'Owned reset witness', N'Owned subject', N'Owned raw' + NCHAR(13) + NCHAR(10) + N'body  ', 0, 1, 9901),
                       (1, N'rejection:audit_duplicate_a_' + @suffix, N'Duplicate rejection', N'System duplicate A', N'System body A', 0, 0, 9902),
                       (1, N'rejection:audit_duplicate_b_' + @suffix, N'Duplicate rejection', N'System duplicate B', N'System body B', 0, 0, 9903),
                       (1, N'rejection:audit_label_a_' + @suffix, N'Timeout notice', N'Closed', N'Closure body', 0, 0, 9904),
                       (1, N'rejection:audit_label_b_' + @suffix, N'Timeout notice', N'Limited hours', N'Limited hours body', 0, 0, 9905),
                       (1, N'rejection:audit_label_alias_' + @suffix, N'Timeout notice (Closed)', N'Closed', N'Alias body', 0, 0, 9906),
                       (@org, N'rejection:audit_label_custom_' + @suffix, N'Use default Rejected template', N'Library subject', N'Library-owned body', 0, 1, 9907);
                INSERT INTO [asap].[EmailTemplate]
                    ([OrganizationId], [TemplateKey], [SourceTemplateId], [SubjectTemplate], [BodyTemplate], [IsHidden], [IsCustom], [SortOrder])
                SELECT @org, [TemplateKey], [Id],
                    CASE WHEN [TemplateKey] = N'rejection:audit_duplicate_a_' + @suffix THEN N'Library duplicate A' ELSE N'Library duplicate B' END,
                    N'Library body', 0, 0, 0
                FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1 AND [TemplateKey] IN
                    (N'rejection:audit_duplicate_a_' + @suffix, N'rejection:audit_duplicate_b_' + @suffix);
                INSERT INTO [asap].[EmailTemplate]
                    ([OrganizationId], [TemplateKey], [SourceTemplateId], [DisplayName], [SubjectTemplate], [IsHidden], [IsCustom], [SortOrder])
                SELECT @org, [TemplateKey], [Id], N'Library timeout notice',
                    CASE WHEN [TemplateKey] = N'rejection:audit_label_a_' + @suffix THEN N'Library closed' ELSE N'Library limited hours' END,
                    0, 0, 0
                FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1 AND [TemplateKey] IN
                    (N'rejection:audit_label_a_' + @suffix, N'rejection:audit_label_b_' + @suffix);
                """, ("@org", libraryId), ("@suffix", suffix));
            using (var initial = await ReadSettingsDocumentAsync(client, libraryId.ToString()))
            {
                var initialFormats = initial.RootElement.GetProperty("stored").GetProperty("formats");
                var formatA = initialFormats.EnumerateArray().Single(item => item.GetProperty("code").GetString() == $"audit_format_a_{suffix}");
                var formatB = initialFormats.EnumerateArray().Single(item => item.GetProperty("code").GetString() == $"audit_format_b_{suffix}");
                using var saved = await SaveSettingsDocumentAsync(client, initial.RootElement, libraryId.ToString(),
                    new Dictionary<string, object?>
                    {
                        ["providers"] = new object[]
                        {
                            new { key = $"audit_provider_a_{suffix}", label = "Library System provider A", overridden = true },
                            new { key = $"audit_provider_b_{suffix}", label = "Library System provider B", enabled = false,
                                urlTemplate = "https://catalog.example.org/library-b?q={query}", overridden = true }
                        },
                        ["formats"] = new object[]
                        {
                            new { id = formatA.GetProperty("id").GetString(), code = $"audit_format_a_{suffix}", ownerOrganizationId = 1,
                                version = formatA.GetProperty("version").GetString(), label = "Library System format A", sortOrder = 9708, overridden = true },
                            new { id = formatB.GetProperty("id").GetString(), code = $"audit_format_b_{suffix}", ownerOrganizationId = 1,
                                version = formatB.GetProperty("version").GetString(), label = "Library System format B", sortOrder = 9720,
                                isEnabled = false, messageBehavior = "message", message = "Library message B",
                                author = new { mode = "required", label = "Library creator B" }, overridden = true }
                        }
                    });
                Assert.AreEqual("saved", saved.RootElement.GetProperty("code").GetString());
            }
            using (var system = await ReadSettingsDocumentAsync(client, "system"))
            {
                var formatB = system.RootElement.GetProperty("stored").GetProperty("formats").EnumerateArray()
                    .Single(item => item.GetProperty("code").GetString() == $"audit_format_b_{suffix}");
                using var converged = await SaveSettingsDocumentAsync(client, system.RootElement, "system",
                    new Dictionary<string, object?>
                    {
                        ["providers"] = new[] { new { key = $"audit_provider_b_{suffix}", label = "Library System provider B",
                            enabled = false, urlTemplate = "https://catalog.example.org/library-b?q={query}" } },
                        ["formats"] = new[] { new { id = formatB.GetProperty("id").GetString(), code = $"audit_format_b_{suffix}",
                            ownerOrganizationId = 1, version = formatB.GetProperty("version").GetString(),
                            label = "Library System format B", sortOrder = 9720, isEnabled = false, messageBehavior = "message",
                            message = "Library message B", author = new { mode = "required", label = "Library creator B" } } }
                    });
                Assert.AreEqual("saved", converged.RootElement.GetProperty("code").GetString());
            }
            using var before = await ReadSettingsDocumentAsync(client, libraryId.ToString());
            var initialRetired = before.RootElement.GetProperty("stored").GetProperty("libraryOverride")
                .GetProperty("formats").EnumerateArray().Single(item =>
                    item.GetProperty("code").GetString() == $"audit_retired_{suffix}").GetRawText();
            var repositoryRoot = Path.GetDirectoryName(TestArtifactPaths.FindRepositoryFile("Asap.sln"))!;
            var artifactDirectory = Path.Combine(repositoryRoot, ".artifacts", "browser", $"settings-metadata-{suffix}");
            Directory.CreateDirectory(artifactDirectory);
            var startInfo = new ProcessStartInfo
            {
                FileName = "node", WorkingDirectory = repositoryRoot,
                RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false
            };
            startInfo.ArgumentList.Add(Path.Combine(repositoryRoot, "tests", "browser", "settings.cjs"));
            startInfo.ArgumentList.Add(client.BaseAddress!.GetLeftPart(UriPartial.Authority));
            startInfo.ArgumentList.Add(artifactDirectory);
            startInfo.ArgumentList.Add(actor.Id.ToString());
            startInfo.ArgumentList.Add(actor.EntraTenantId.ToString());
            startInfo.ArgumentList.Add(actor.AuthenticationEmail);
            startInfo.ArgumentList.Add("library-metadata");
            startInfo.ArgumentList.Add(libraryId.ToString());
            startInfo.ArgumentList.Add(suffix);
            var (exitCode, stdout, stderr) = await OwnedTestProcess.RunAsync(startInfo, TestContext.CancellationToken);
            var output = stdout + Environment.NewLine + stderr;
            var resetLineageCount = await ReadCountWithParameterAsync("""
                SELECT COUNT(*) FROM [asap].[EmailTemplate] library
                JOIN [asap].[EmailTemplate] source ON source.[Id] = library.[SourceTemplateId]
                WHERE library.[OrganizationId] = @org
                  AND source.[TemplateKey] IN (N'suggestion_submitted', N'rejection:audit_reset_' + @suffix);
                """, ("@org", libraryId), ("@suffix", suffix));
            TestContext.WriteLine($"Template reset witness physical lineage count after browser: {resetLineageCount}");
            Assert.AreEqual(0, exitCode, output);
            Assert.AreEqual(0, resetLineageCount, "Reset-only drafts and explicit cleanup must leave no Library lineage for either witness.");
            using var report = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(artifactDirectory, "settings-browser-results.json")));
            Assert.IsTrue(report.RootElement.GetProperty("libraryOverrideMetadataRoundTrip").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("systemDuplicateTemplateSummaries").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("savedRejectionTemplateChoices").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("retiredTomRoundTrip").GetBoolean());
            Assert.AreEqual("bks,ebk,retired", await ReadNullableStringAsync(readExclusions, "@org", 1));
            Assert.IsTrue(report.RootElement.GetProperty("customizationDiscovery").GetBoolean());
             Assert.IsTrue(report.RootElement.GetProperty("duplicateTemplateResets").GetBoolean());
             Assert.IsTrue(report.RootElement.GetProperty("logoReset").GetBoolean());
             Assert.AreEqual(1, await ReadCountWithParameterAsync("""
                 SELECT COUNT(*) FROM [asap].[Branding] WHERE [OrganizationId] = @org AND [LogoData] IS NULL
                     AND [LogoContentType] IS NULL AND [LogoFileName] IS NULL AND [LogoAltText] = N'Library reset alt text';
                 """, ("@org", libraryId)));
             Assert.AreEqual(2, await ReadCountWithParameterAsync("""
                 SELECT COUNT(*) FROM [asap].[EmailTemplate] WHERE [OrganizationId] = @org AND [BodyTemplate] = N'Library body'
                     AND (([TemplateKey] = N'rejection:audit_duplicate_a_' + @suffix AND [SubjectTemplate] IS NULL)
                     OR ([TemplateKey] = N'rejection:audit_duplicate_b_' + @suffix AND [SubjectTemplate] = N'Library duplicate B'));
                 """, ("@org", libraryId), ("@suffix", suffix)));
            Assert.IsTrue(report.RootElement.GetProperty("templateResetOnlyNoLineage").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("templateResetKeepsSiblingPinsAndRawRows").GetBoolean());
            Assert.IsTrue(report.RootElement.GetProperty("inheritanceInteractionWitness").GetProperty("cancelPreservedAndAcceptDiscardedBoth").GetBoolean());
            var blockers = report.RootElement.GetProperty("draftBlockers");
            foreach (var flag in new[] { "multipleOwnersAndRetry", "failedAndUncertainBlockerRecovery", "equalDisplayResetPreserved",
                "settingsFieldsAndDisclosures", "staleContextActionRetired", "retiredOwnerRecovered", "noNavigationWrites",
                "unavailableStaffRecovery", "unavailableRecoveryStaleContext" })
            {
                Assert.IsTrue(blockers.GetProperty(flag).GetBoolean(), flag);
            }
            Assert.AreEqual(2, blockers.GetProperty("native200").GetArrayLength());
            Assert.AreEqual(0, report.RootElement.GetProperty("externalRequests").GetInt32());
            Assert.AreEqual(0, report.RootElement.GetProperty("pageErrors").GetArrayLength());
            using var after = await ReadSettingsDocumentAsync(client, libraryId.ToString());
            var overrides = after.RootElement.GetProperty("stored").GetProperty("libraryOverride");
            var templates = overrides.GetProperty("templates").EnumerateArray().ToArray();
            var timeout = templates.Single(item => item.GetProperty("templateKey").GetString() == $"rejection:audit_label_b_{suffix}");
            Assert.AreEqual("\\n", timeout.GetProperty("body").GetString());
            Assert.AreEqual("Library limited hours", timeout.GetProperty("subject").GetString());
            Assert.AreEqual(timeout.GetProperty("sourceTemplateId").GetString(),
                overrides.GetProperty("workflow").GetProperty("outstandingTimeoutRejectionTemplateId").GetString());
            Assert.AreEqual("\u009f", templates.Single(item => item.GetProperty("templateKey").GetString() == "rejected")
                .GetProperty("subject").GetString());
            CollectionAssert.AreEqual(new[] { "bks", "ebk", "retired" }, after.RootElement.GetProperty("effective")
                .GetProperty("workflow").GetProperty("excludedPromotionToms").Deserialize<string[]>());
            var formats = after.RootElement.GetProperty("stored").GetProperty("libraryOverride").GetProperty("formats");
            Assert.AreEqual(initialRetired, formats.EnumerateArray().Single(item =>
                item.GetProperty("code").GetString() == $"audit_retired_{suffix}").GetRawText(),
                "Disabled owned formats, including exact identity and version, must survive ordinary sibling edits.");
            Assert.IsFalse(after.RootElement.GetProperty("effective").GetProperty("formats").EnumerateArray()
                .Any(item => item.GetProperty("code").GetString() == $"audit_custom_{suffix}"));
            Assert.AreEqual(beforeOutbox, await ReadCountAsync("SELECT COUNT(*) FROM [asap].[EmailOutbox];"));
            Assert.AreEqual(beforeEvents, await ReadCountAsync("SELECT COUNT(*) FROM [asap].[TitleRequestEvent];"));
            Assert.AreEqual(1, await ReadCountAsync($"SELECT COUNT(*) FROM [asap].[AdministrativeAudit] WHERE [OrganizationId] = {libraryId} AND [Action] = N'custom_format_deleted';"));
        }
        finally
        {
            await ExecuteNonQueryAsync("""
                UPDATE [asap].[WorkflowSettings] SET [ExcludedPromotionToms] = @originalExclusions WHERE [OrganizationId] = 1;
                DELETE FROM [asap].[AdministrativeAudit] WHERE [OrganizationId] = 1 AND [Id] > @beforeAudit;
                DELETE FROM [asap].[AdministrativeAudit] WHERE [OrganizationId] = @org;
                DELETE audit FROM [asap].[AdministrativeAudit] audit
                JOIN [asap].[StaffUser] staff ON audit.[TargetType] = N'StaffUser' AND audit.[TargetId] = CONVERT(nvarchar(100), staff.[Id])
                WHERE staff.[UserPrincipalName] IN (N'draft-a-' + @suffix + N'@example.org', N'draft-b-' + @suffix + N'@example.org');
                DELETE FROM [asap].[StaffUser] WHERE [OrganizationId] = @org
                    OR [UserPrincipalName] IN (N'draft-a-' + @suffix + N'@example.org', N'draft-b-' + @suffix + N'@example.org');
                DELETE FROM [asap].[MaterialFormatOverride] WHERE [LibraryOrganizationId] = @org;
                DELETE FROM [asap].[MaterialFormatCustomFieldRule] WHERE [LibraryOrganizationId] = @org;
                DELETE FROM [asap].[ExternalSearchProviderOverride] WHERE [LibraryOrganizationId] = @org;
                DELETE FROM [asap].[ExternalSearchProvider]
                WHERE [ProviderKey] IN (N'audit_provider_a_' + @suffix, N'audit_provider_b_' + @suffix, N'audit_provider_inherited_' + @suffix);
                DELETE FROM [asap].[MaterialFormat] WHERE [Code] IN
                    (N'audit_format_a_' + @suffix, N'audit_format_b_' + @suffix, N'audit_inherited_' + @suffix,
                     N'audit_custom_' + @suffix, N'audit_sparse_' + @suffix, N'audit_retired_' + @suffix);
                DELETE FROM [asap].[PatronSettings] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[Branding] WHERE [OrganizationId] = @org;
                UPDATE [asap].[Branding] SET [LogoData] = NULL, [LogoContentType] = NULL, [LogoFileName] = NULL
                WHERE [OrganizationId] = 1 AND [LogoFileName] = N'system-reset-' + @suffix + N'.gif';
                DELETE FROM [asap].[EmailSettings] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[CommonCreatorSet] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[WorkflowSettings] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[EmailTemplate] WHERE [OrganizationId] = @org;
                DELETE FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1 AND [TemplateKey] IN
                    (N'rejection:audit_reset_' + @suffix, N'rejection:audit_duplicate_a_' + @suffix, N'rejection:audit_duplicate_b_' + @suffix,
                     N'rejection:audit_label_a_' + @suffix, N'rejection:audit_label_b_' + @suffix, N'rejection:audit_label_alias_' + @suffix);
                DELETE FROM [asap].[EmailTemplate] WHERE [OrganizationId] = 1 AND [DisplayName] = N'Submission confirmation'
                    AND [SubjectTemplate] = N'Named ' + @suffix;
                DELETE FROM [asap].[Organization] WHERE [Id] = @org;
                """, ("@org", libraryId), ("@suffix", suffix), ("@beforeAudit", beforeAudit),
                ("@originalExclusions", (object?)originalExclusions ?? DBNull.Value));
        }
    }
}
