using Asap.Tests.Email;
using Asap.Web.Features.Staff;
using Asap.Web.Features.Email;
using Asap.Web.Infrastructure.Configuration;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Jobs;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    public async Task WeeklyPurchasesAloneKeepTheReportAndZeroWorkloadsWithoutEitherAge()
    {
        timeProvider!.SetUtcNow(new DateTimeOffset(2030, 3, 17, 3, 59, 0, TimeSpan.Zero));
        await WithWeeklyRecipientsAsync("primary@example.org", null, true, async id =>
        {
            await ExecuteNonQueryAsync("""
                UPDATE [asap].[TitleRequest] SET [Status] = N'outstanding_purchase'
                WHERE [LibraryOrganizationId] = @scope AND [Barcode] = @barcode;
                """, ("@scope", WeeklyRecipientLibrary), ("@barcode", $"weekly-{id}"));
            await QueueWeeklyRecipientsAsync();
            var row = (await ReadWeeklyRecipientRowsAsync(id)).Single();
            Assert.AreEqual("pending", row.Status);
            Assert.AreEqual("ASAP weekly summary • Slice 5 Isolated Library", row.Subject);
            Assert.AreEqual("Hello Staff member,\n\nWeek ending 2030-03-16 • Slice 5 Isolated Library\n" +
                "These counts include open items from earlier weeks.\n\n" +
                "Suggestions awaiting review: 0\nAssigned to you: 0\nUnassigned: 0\n" +
                "View suggestions: https://staff.example.org/staff/?stage=submitted&scope=99441\n\n" +
                "Purchases awaiting BIBs: 1\nView purchases: https://staff.example.org/staff/?stage=purchased_waiting_for_bib&scope=99441\n\n" +
                "Open additional-copy tasks: 0\nAssigned to you: 0\nUnassigned: 0\n" +
                "View additional-copy tasks: https://staff.example.org/staff/?stage=additional_copies&scope=99441", row.BodyText);
            Assert.AreEqual("Hello Staff member,<br><br>Week ending 2030-03-16 &#x2022; Slice 5 Isolated Library<br>" +
                "These counts include open items from earlier weeks.<br><br>" +
                "Suggestions awaiting review: 0<br>Assigned to you: 0<br>Unassigned: 0<br>" +
                "<a href=\"https://staff.example.org/staff/?stage=submitted&amp;scope=99441\">View suggestions</a><br><br>" +
                "Purchases awaiting BIBs: 1<br><a href=\"https://staff.example.org/staff/?stage=purchased_waiting_for_bib&amp;scope=99441\">View purchases</a><br><br>" +
                "Open additional-copy tasks: 0<br>Assigned to you: 0<br>Unassigned: 0<br>" +
                "<a href=\"https://staff.example.org/staff/?stage=additional_copies&amp;scope=99441\">View additional-copy tasks</a>", row.BodyHtml);
        });
    }

    [TestMethod]
    public async Task WeeklyPreparationPreservesBacklogSamplesAndScopesWithNarrowSharedReads()
    {
        const int libraryA = 99442, libraryB = 99443;
        var contexts = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await EnsureSlice5IsolatedLibraryAsync(contexts, libraryA);
        await EnsureSlice5IsolatedLibraryAsync(contexts, libraryB);
        var administrator = await ReadConfiguredSuperAdminAsync();
        var staffA = await CreateCorrectiveStaffAsync(administrator, StaffRole.Staff, libraryA);
        var secondA = await CreateCorrectiveStaffAsync(administrator, StaffRole.Staff, libraryA);
        var staffB = await CreateCorrectiveStaffAsync(administrator, StaffRole.Staff, libraryB);
        var superAdmin = await CreateCorrectiveStaffAsync(administrator, StaffRole.SuperAdmin, 1);
        var staffIds = new[] { staffA.Id, secondA.Id, staffB.Id, superAdmin.Id };
        var originalRecipientSettings = new Dictionary<long, (bool Enabled, string? NotificationEmail, string? WeeklyEmail)>();
        var titles = new List<TitleRequest>();
        var copies = new List<AdditionalCopyRequest>();
        string? originalUrl = null;
        string? originalSystemSubject = null;
        string? originalSystemBody = null;
        EmailTemplate? weeklyOverride = null;
        long weeklySystemTemplateId = 0;
        var hadWeeklyOverride = false;
        var originalOverrideSubject = (string?)null;
        var originalOverrideBody = (string?)null;
        var selectedRun = Guid.NewGuid();
        var allRun = Guid.NewGuid();
        var zone = TimeZoneInfo.FindSystemTimeZoneById(factory.Services.GetRequiredService<ExternalConfiguration>().Application.BusinessTimeZone!);
        var localRun = new DateTime(2030, 3, 17, 0, 1, 0);
        var runUtc = TimeZoneInfo.ConvertTimeToUtc(localRun, zone);
        timeProvider!.SetUtcNow(new DateTimeOffset(runUtc));
        try
        {
            await using (var seed = await contexts.CreateDbContextAsync())
            {
                var system = await seed.SystemSettings.SingleAsync(item => item.OrganizationId == 1);
                originalUrl = system.StaffApplicationUrl;
                system.StaffApplicationUrl = "https://staff.example.org/staff/";
                var weeklySystemTemplate = await seed.EmailTemplates.SingleAsync(item =>
                    item.OrganizationId == LibraryScope.SystemOrganizationId &&
                    item.TemplateKey == StaffEmailTemplateCatalog.WeeklySummary);
                weeklySystemTemplateId = weeklySystemTemplate.Id;
                originalSystemSubject = weeklySystemTemplate.SubjectTemplate;
                originalSystemBody = weeklySystemTemplate.BodyTemplate;
                weeklySystemTemplate.SubjectTemplate = "System weekly: {{submissionCount}}";
                weeklySystemTemplate.BodyTemplate =
                    "Mine: {{myAssignedSubmissionCount}}/{{myAssignedAdditionalCopyCount}}\n" +
                    "Unassigned: {{unassignedSubmissionCount}}/{{unassignedAdditionalCopyCount}}\n" +
                    "Oldest: {{oldestSubmissionDays}}/{{oldestAdditionalCopyDays}}\n" +
                    BuiltInEmailTemplateExpectations.PreviousWeeklyBody;
                weeklyOverride = await seed.EmailTemplates.SingleOrDefaultAsync(item =>
                    item.OrganizationId == libraryA && item.SourceTemplateId == weeklySystemTemplate.Id);
                if (weeklyOverride is not null)
                {
                    hadWeeklyOverride = true;
                    originalOverrideSubject = weeklyOverride.SubjectTemplate;
                    originalOverrideBody = weeklyOverride.BodyTemplate;
                }
                else
                {
                    weeklyOverride = new EmailTemplate
                    {
                        OrganizationId = libraryA,
                        TemplateKey = StaffEmailTemplateCatalog.WeeklySummary,
                        SourceTemplateId = weeklySystemTemplate.Id,
                        IsCustom = false,
                        IsHidden = false
                    };
                    seed.EmailTemplates.Add(weeklyOverride);
                }
                weeklyOverride.SubjectTemplate = "Library A weekly: {{submissionCount}}";
                foreach (var staff in await seed.StaffUsers.Where(item => item.WeeklyActionSummaryEnabled || staffIds.Contains(item.Id)).ToArrayAsync())
                {
                    originalRecipientSettings.Add(staff.Id,
                        (staff.WeeklyActionSummaryEnabled, staff.NotificationEmail, staff.WeeklyActionSummaryEmail));
                    staff.WeeklyActionSummaryEnabled = staffIds.Contains(staff.Id);
                    if (staff.WeeklyActionSummaryEnabled)
                    {
                        staff.NotificationEmail = $"weekly-preparation-{staff.Id}@example.org";
                        staff.WeeklyActionSummaryEmail = staff.Id == staffA.Id ? "extra-a@example.org" : null;
                    }
                }
                var formatId = await seed.MaterialFormats.Where(item => item.Code == "book").Select(item => item.Id).SingleAsync();
                // Every row predates the displayed week. Ties deliberately require the ID tiebreaker;
                // purchase CreatedUtc runs opposite UpdatedUtc so the two orders cannot be confused.
                foreach (var library in new[] { libraryA, libraryB })
                {
                    // 23:59 local, across both midnight and the spring clock change.
                    var old = TimeZoneInfo.ConvertTimeToUtc(localRun.Date.AddDays(library == libraryA ? -12 : -16).AddMinutes(-1), zone);
                    long?[] suggestions = library == libraryA
                        ? [secondA.Id, staffA.Id, staffA.Id, secondA.Id, superAdmin.Id, null, null]
                        : [staffB.Id, superAdmin.Id, superAdmin.Id, null, null, null, null];
                    long?[] tasks = library == libraryA
                        ? [staffA.Id, staffA.Id, secondA.Id, superAdmin.Id, superAdmin.Id, superAdmin.Id, null]
                        : [staffB.Id, staffB.Id, superAdmin.Id, null, null, null, null];
                    for (var index = 0; index < 7; index++)
                    {
                        var created = old.AddDays((index + 1) / 2);
                        titles.Add(new TitleRequest
                        {
                            LibraryOrganizationId = library, Barcode = $"weekly-{library}-new-{index}",
                            Title = $"<New {library}-{index}>", Author = index == 6 ? null : $"Author {index}",
                            MaterialFormatId = formatId, Status = "suggestion", BibId = index == 6 ? 9123 : null,
                            CreatedUtc = created, UpdatedUtc = created,
                            ClaimedByStaffUserId = suggestions[index], ClaimedByDisplayName = suggestions[index] is null ? null : "Same name",
                            ClaimedAtUtc = suggestions[index] is null ? null : created, ClaimType = suggestions[index] is null ? null : "manual"
                        });
                        titles.Add(new TitleRequest
                        {
                            LibraryOrganizationId = library, Barcode = $"weekly-{library}-purchase-{index}",
                            Title = $"Purchase {library}-{index}", Author = $"Purchase author {index}",
                            MaterialFormatId = formatId, Status = "outstanding_purchase",
                            CreatedUtc = old.AddDays(-index), UpdatedUtc = created,
                            ClaimedByStaffUserId = superAdmin.Id, ClaimedByDisplayName = "Same name", ClaimedAtUtc = created, ClaimType = "manual"
                        });
                        copies.Add(new AdditionalCopyRequest
                        {
                            LibraryOrganizationId = library, Title = $"Copy {library}-{index}", BibId = 9200 + index,
                            Author = index == 6 ? null : $"Copy author {index}", Status = "open",
                            CreatedUtc = created.AddDays(-2), UpdatedUtc = created,
                            ClaimedByStaffUserId = tasks[index], ClaimedByDisplayName = tasks[index] is null ? null : "Same name",
                            ClaimedAtUtc = tasks[index] is null ? null : created, ClaimType = tasks[index] is null ? null : "manual"
                        });
                    }
                    titles.Add(new TitleRequest
                    {
                        LibraryOrganizationId = library, Barcode = $"weekly-{library}-excluded", Title = "Excluded assigned BIB",
                        MaterialFormatId = formatId, Status = "outstanding_purchase", BibId = 9999,
                        CreatedUtc = old.AddYears(-1), UpdatedUtc = runUtc
                    });
                    titles.Add(new TitleRequest
                    {
                        LibraryOrganizationId = library, Barcode = $"weekly-{library}-closed", Title = "Excluded closed suggestion",
                        MaterialFormatId = formatId, Status = "closed", CloseReason = "manual",
                        CreatedUtc = old.AddYears(-1), UpdatedUtc = runUtc
                    });
                    copies.Add(new AdditionalCopyRequest
                    {
                        LibraryOrganizationId = library, Title = "Excluded closed copy", BibId = 9999, Status = "closed",
                        CreatedUtc = old.AddYears(-1), UpdatedUtc = runUtc, ClosedUtc = runUtc
                    });
                }
                seed.TitleRequests.AddRange(titles);
                seed.AdditionalCopyRequests.AddRange(copies);
                await seed.SaveChangesAsync();
                // Reassign an older item outside each five-example list. Display names are deliberately identical.
                titles[0].ClaimedByStaffUserId = staffA.Id;
                titles[0].UpdatedUtc = runUtc;
                titles[0].ClaimedAtUtc = runUtc;
                copies[0].ClaimedByStaffUserId = secondA.Id;
                copies[0].UpdatedUtc = runUtc;
                copies[0].ClaimedAtUtc = runUtc;
                await seed.SaveChangesAsync();
            }

            foreach (var (run, scope) in new (Guid, int?)[] { (selectedRun, libraryA), (allRun, null) })
            {
                var probe = new WeeklySummarySqlProbe();
                var dispatch = new RecordingOutboxDispatcher();
                var service = ActivatorUtilities.CreateInstance<WorkflowProcessingService>(factory.Services,
                    new WeeklySummaryContextFactory(databaseConnectionString, probe), dispatch);
                var result = await service.SendWeeklyStaffSummaryAsync(run, scope, CancellationToken.None);
                Assert.AreEqual("completed", result.Code);
                Assert.AreEqual(scope.HasValue ? 3 : 4, result.Changed);
                Assert.AreEqual(result.Changed + 1, dispatch.EnqueuedIds.Count);
                Assert.AreEqual(0, probe.FullRequestEntities, "Summary reads must not materialize complete request entities.");
                var titleRead = probe.Reads.Single(read => read.Sql.Contains("[asap].[TitleRequest]", StringComparison.Ordinal));
                var copyRead = probe.Reads.Single(read => read.Sql.Contains("[asap].[AdditionalCopyRequest]", StringComparison.Ordinal));
                StringAssert.Contains(titleRead.Sql, "[BibId] IS NULL");
                Assert.IsFalse(titleRead.Sql.Contains("[CreatedUtc] >=", StringComparison.Ordinal), "The report covers the full active backlog.");

                await using var verify = await contexts.CreateDbContextAsync();
                var prefix = $"weekly-summary-force:{run:N}:";
                var rows = await verify.EmailOutbox.AsNoTracking().Where(item => item.BusinessKey!.StartsWith(prefix)).ToArrayAsync();
                Assert.HasCount(scope.HasValue ? 4 : 5, rows);
                var firstA = rows.Single(row => row.RecipientStaffUserId == staffA.Id && row.RecipientAddressKind == "weekly_summary_primary");
                var extraA = rows.Single(row => row.RecipientStaffUserId == staffA.Id && row.RecipientAddressKind == "weekly_summary_additional");
                Assert.AreEqual("extra-a@example.org", extraA.ToAddress);
                Assert.AreEqual(firstA.BusinessKey + ":additional", extraA.BusinessKey);
                Assert.AreEqual(firstA.Subject, extraA.Subject);
                Assert.AreEqual(firstA.BodyText, extraA.BodyText);
                Assert.AreEqual(firstA.BodyHtml, extraA.BodyHtml);
                var otherA = rows.Single(row => row.RecipientStaffUserId == secondA.Id);
                Assert.AreEqual(libraryA, firstA.AuthorizationOrganizationId);
                Assert.AreEqual($"weekly-summary-force:{run:N}:{staffA.Id}", firstA.BusinessKey);
                Assert.AreEqual($"weekly-summary-force:{run:N}:{secondA.Id}", otherA.BusinessKey);
                Assert.AreEqual(firstA.Subject, otherA.Subject);
                AssertWeeklyWorkload(firstA, "3/1", "2/1", "13/15");
                AssertWeeklyWorkload(otherA, "1/2", "2/1", "13/15");
                CollectionAssert.AreEqual(new[] { "Id", "LibraryOrganizationId", "Status", "Title", "Author", "CreatedUtc", "UpdatedUtc", "ClaimedByStaffUserId" }, titleRead.Columns);
                CollectionAssert.AreEqual(new[] { "Id", "LibraryOrganizationId", "Title", "Author", "BibId", "CreatedUtc", "ClaimedByStaffUserId" }, copyRead.Columns);
                Assert.AreEqual(firstA.BodyText!.Split('\n', 2)[1], otherA.BodyText!.Split('\n', 2)[1],
                    "Only personal workload differs in this customized report.");
                Assert.AreNotEqual(firstA.ToAddress, otherA.ToAddress, "Addresses remain recipient-specific.");
                Assert.AreEqual("Library A weekly: 7", firstA.Subject,
                    "Library-scoped data uses the library override even when the recipient has system authorization.");
                var librarySubmissions = titles.Where(item => item.LibraryOrganizationId == libraryA && item.Status == "suggestion")
                    .OrderByDescending(item => item.CreatedUtc).ThenByDescending(item => item.Id).Take(5)
                    .Select(item => new WeeklyPreparationExample(item.Title, item.Author, item.Id.ToString(),
                        item.LibraryOrganizationId, item.Status)).ToArray();
                var libraryPurchases = titles.Where(item => item.LibraryOrganizationId == libraryA && item.Status == "outstanding_purchase")
                    .Where(item => item.BibId is null)
                    .OrderByDescending(item => item.UpdatedUtc).ThenByDescending(item => item.Id).Take(5)
                    .Select(item => new WeeklyPreparationExample(item.Title, item.Author, item.Id.ToString(),
                        item.LibraryOrganizationId, item.Status)).ToArray();
                var libraryCopies = copies.Where(item => item.LibraryOrganizationId == libraryA && item.Status == "open")
                    .OrderByDescending(item => item.CreatedUtc).ThenByDescending(item => item.Id).Take(5)
                    .Select(item => new WeeklyPreparationExample(item.Title, item.Author, item.Id.ToString(),
                        item.LibraryOrganizationId, "additional_copies", item.BibId.ToString())).ToArray();
                AssertWeeklyPreparationSection(firstA.BodyText!, "New submissions", "Active requests: 7", librarySubmissions);
                AssertWeeklyPreparationSection(firstA.BodyText!, "Purchases awaiting BIBs", "Active requests: 7", libraryPurchases);
                AssertWeeklyPreparationSection(firstA.BodyText!, "Additional copies", "Open tasks: 7", libraryCopies);
                StringAssert.Contains(firstA.BodyHtml!, "&lt;New 99442-6&gt;");
                Assert.IsFalse(firstA.BodyHtml!.Contains("<New 99442-6>", StringComparison.Ordinal));
                Assert.IsFalse(firstA.BodyText!.Contains($"{libraryB}-", StringComparison.Ordinal));
                Assert.IsFalse(firstA.BodyText.Contains("Excluded", StringComparison.Ordinal));
                var global = rows.Single(row => row.RecipientStaffUserId == superAdmin.Id);
                Assert.AreEqual(1, global.AuthorizationOrganizationId);
                Assert.AreEqual($"weekly-summary-force:{run:N}:{superAdmin.Id}", global.BusinessKey);
                Assert.AreEqual($"weekly-preparation-{superAdmin.Id}@example.org", global.ToAddress);
                Assert.AreNotEqual(firstA.BusinessKey, global.BusinessKey,
                    "Sharing prepared data must retain independent recipient occurrences and system authorization.");
                if (scope.HasValue)
                {
                    Assert.AreEqual(firstA.Subject, global.Subject);
                    AssertWeeklyWorkload(global, "1/3", "2/1", "13/15");
                    Assert.AreEqual(firstA.BodyText.Split('\n', 2)[1], global.BodyText!.Split('\n', 2)[1],
                        "Selected-library super-admin data remains limited to the selected library.");
                    Assert.IsFalse(rows.Any(row => row.RecipientStaffUserId == staffB.Id));
                    // EF's reader counter includes the terminal ReadAsync returning false.
                    Assert.AreEqual(15, titleRead.ReadCalls, "Fourteen eligible title rows plus the terminal read.");
                    Assert.AreEqual(8, copyRead.ReadCalls, "Seven open copy rows plus the terminal read.");
                }
                else
                {
                    var active = await verify.Organizations.Where(item => item.IsActive && item.Id > 1 && item.OrganizationCodeId == 2)
                        .Select(item => item.Id).ToArrayAsync();
                    var allTitles = await verify.TitleRequests.AsNoTracking().Where(item => active.Contains(item.LibraryOrganizationId) &&
                        (item.Status == "suggestion" || item.Status == "outstanding_purchase" && item.BibId == null)).ToArrayAsync();
                    var allCopies = await verify.AdditionalCopyRequests.AsNoTracking().Where(item => active.Contains(item.LibraryOrganizationId) && item.Status == "open").ToArrayAsync();
                    var newTitles = allTitles.Where(item => item.Status == "suggestion").ToArray();
                    var purchases = allTitles.Where(item => item.Status == "outstanding_purchase").ToArray();
                    var oldestTitle = TimeZoneInfo.ConvertTimeFromUtc(newTitles.Min(item => item.CreatedUtc), zone).Date;
                    var oldestCopy = TimeZoneInfo.ConvertTimeFromUtc(allCopies.Min(item => item.CreatedUtc), zone).Date;
                    AssertWeeklyWorkload(global, "3/4",
                        $"{newTitles.Count(item => item.ClaimedByStaffUserId == null)}/{allCopies.Count(item => item.ClaimedByStaffUserId == null)}",
                        $"{(localRun.Date - oldestTitle).Days}/{(localRun.Date - oldestCopy).Days}");
                    Assert.AreEqual($"System weekly: {newTitles.Length}", global.Subject,
                        "An all-library summary uses the system template for its system-authorized recipient.");
                    var systemSubmissions = newTitles.OrderByDescending(item => item.CreatedUtc).ThenByDescending(item => item.Id).Take(5)
                        .Select(item => new WeeklyPreparationExample(item.Title, item.Author, item.Id.ToString(),
                            item.LibraryOrganizationId, item.Status)).ToArray();
                    var systemPurchases = purchases.OrderByDescending(item => item.UpdatedUtc).ThenByDescending(item => item.Id).Take(5)
                        .Select(item => new WeeklyPreparationExample(item.Title, item.Author, item.Id.ToString(),
                            item.LibraryOrganizationId, item.Status)).ToArray();
                    var systemCopies = allCopies.OrderByDescending(item => item.CreatedUtc).ThenByDescending(item => item.Id).Take(5)
                        .Select(item => new WeeklyPreparationExample(item.Title, item.Author, item.Id.ToString(),
                            item.LibraryOrganizationId, "additional_copies", item.BibId.ToString())).ToArray();
                    AssertWeeklyPreparationSection(global.BodyText!, "New submissions", $"Active requests: {newTitles.Length}", systemSubmissions);
                    AssertWeeklyPreparationSection(global.BodyText!, "Purchases awaiting BIBs", $"Active requests: {purchases.Length}", systemPurchases);
                    AssertWeeklyPreparationSection(global.BodyText!, "Additional copies", $"Open tasks: {allCopies.Length}", systemCopies);
                    var libraryBStaff = rows.Single(row => row.RecipientStaffUserId == staffB.Id);
                    AssertWeeklyWorkload(libraryBStaff, "1/2", "4/4", "17/19");
                    Assert.AreEqual("System weekly: 7", libraryBStaff.Subject,
                        "A library without an override inherits the current system template.");
                    StringAssert.Contains(libraryBStaff.BodyText!, $"New {libraryB}-6");
                }
                var queueScope = scope.HasValue ? libraryA.ToString() : "system";
                foreach (var stage in new[] { "submitted", "purchased_waiting_for_bib", "additional_copies" })
                {
                    StringAssert.Contains(global.BodyText!,
                        $"https://staff.example.org/staff/?stage={stage}&scope={queueScope}");
                }
            }

            Dictionary<string, (string? Subject, string? BodyText, string? BodyHtml)> queuedSnapshots;
            await using (var beforeEdit = await contexts.CreateDbContextAsync())
            {
                queuedSnapshots = await beforeEdit.EmailOutbox.AsNoTracking()
                    .Where(item => item.BusinessKey!.StartsWith($"weekly-summary-force:{selectedRun:N}:") ||
                                   item.BusinessKey!.StartsWith($"weekly-summary-force:{allRun:N}:"))
                    .ToDictionaryAsync(item => item.BusinessKey!, item => (item.Subject, item.BodyText, item.BodyHtml));
                var template = await beforeEdit.EmailTemplates.SingleAsync(item => item.Id == weeklySystemTemplateId);
                template.BodyTemplate = originalSystemBody + "\nChanged after these summaries were queued.";
                await beforeEdit.SaveChangesAsync();
            }
            await using (var afterEdit = await contexts.CreateDbContextAsync())
            {
                foreach (var (key, snapshot) in queuedSnapshots)
                {
                    var stored = await afterEdit.EmailOutbox.AsNoTracking().SingleAsync(item => item.BusinessKey == key);
                    Assert.AreEqual(snapshot.Subject, stored.Subject);
                    Assert.AreEqual(snapshot.BodyText, stored.BodyText);
                    Assert.AreEqual(snapshot.BodyHtml, stored.BodyHtml);
                    Assert.IsFalse(stored.BodyText!.Contains("Changed after these summaries were queued.", StringComparison.Ordinal));
                }
            }
        }
        finally
        {
            await ExecuteNonQueryAsync("DELETE FROM [asap].[EmailOutbox] WHERE [BusinessKey] LIKE @selected OR [BusinessKey] LIKE @all;",
                ("@selected", $"weekly-summary-force:{selectedRun:N}:%"), ("@all", $"weekly-summary-force:{allRun:N}:%"));
            await using var restore = await contexts.CreateDbContextAsync();
            if (weeklySystemTemplateId > 0)
            {
                var weeklySystemTemplate = await restore.EmailTemplates.SingleAsync(item => item.Id == weeklySystemTemplateId);
                weeklySystemTemplate.SubjectTemplate = originalSystemSubject;
                weeklySystemTemplate.BodyTemplate = originalSystemBody;
                var currentWeeklyOverride = await restore.EmailTemplates.SingleOrDefaultAsync(item =>
                    item.OrganizationId == libraryA && item.SourceTemplateId == weeklySystemTemplateId);
                if (!hadWeeklyOverride)
                {
                    if (currentWeeklyOverride is not null)
                    {
                        restore.EmailTemplates.Remove(currentWeeklyOverride);
                    }
                }
                else if (currentWeeklyOverride is not null)
                {
                    currentWeeklyOverride.SubjectTemplate = originalOverrideSubject;
                    currentWeeklyOverride.BodyTemplate = originalOverrideBody;
                }
            }
            var copyIds = copies.Select(item => item.Id).ToArray();
            var titleIds = titles.Select(item => item.Id).ToArray();
            await restore.AdditionalCopyRequests.Where(item => copyIds.Contains(item.Id)).ExecuteDeleteAsync();
            await restore.TitleRequests.Where(item => titleIds.Contains(item.Id)).ExecuteDeleteAsync();
            (await restore.SystemSettings.SingleAsync(item => item.OrganizationId == 1)).StaffApplicationUrl = originalUrl;
            foreach (var (id, original) in originalRecipientSettings)
            {
                var staff = await restore.StaffUsers.SingleAsync(item => item.Id == id);
                staff.WeeklyActionSummaryEnabled = original.Enabled;
                staff.NotificationEmail = original.NotificationEmail;
                staff.WeeklyActionSummaryEmail = original.WeeklyEmail;
            }
            await restore.SaveChangesAsync();
            foreach (var id in staffIds)
            {
                await DeactivateCorrectiveStaffAsync(id);
            }
        }
    }

    private static void AssertWeeklyWorkload(EmailOutbox row, string mine, string unassigned, string oldest)
    {
        Assert.AreEqual("pending", row.Status);
        StringAssert.StartsWith(row.BodyText!, $"Mine: {mine}\nUnassigned: {unassigned}\nOldest: {oldest}\n");
        StringAssert.StartsWith(row.BodyHtml!, $"Mine: {mine}<br>Unassigned: {unassigned}<br>Oldest: {oldest}<br>");
    }

    private sealed record WeeklyPreparationExample(
        string Title,
        string? Author,
        string Id,
        int LibraryOrganizationId,
        string Stage,
        string? BibId = null);

    private static void AssertWeeklyPreparationSection(
        string body,
        string heading,
        string count,
        IEnumerable<WeeklyPreparationExample> examples)
    {
        var expectedLines = examples.Select((item, index) =>
        {
            var author = string.IsNullOrWhiteSpace(item.Author) ? item.BibId : item.Author;
            var detail = $"{index + 1}. {item.Title}{(string.IsNullOrWhiteSpace(author) ? string.Empty : $" — {author}")}";
            var kind = item.Stage == "additional_copies" ? "task" : "request";
            var url = $"https://staff.example.org/staff/?request={item.Id}&stage={item.Stage}&scope={item.LibraryOrganizationId}";
            return $"{detail}\nView {kind}: {url}";
        });
        var expected = $"{heading}\n{count}\nRecent items (up to five):\n" + string.Join("\n", expectedLines);
        StringAssert.Contains(body, expected);
        var section = body[(body.IndexOf(heading, StringComparison.Ordinal) + heading.Length)..].Split("\n\n", 2)[0];
        Assert.AreEqual(5, section.Split('\n').Count(line => line.Length > 2 && char.IsDigit(line[0]) && line[1] == '.'));
    }
}
