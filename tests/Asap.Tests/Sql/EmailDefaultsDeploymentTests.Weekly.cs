using Asap.Tests.Email;
using Asap.Web.Features.Email;
using Asap.Web.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;

namespace Asap.Tests.Sql;

public sealed partial class EmailDefaultsDeploymentTests
{
    [TestMethod]
    public async Task WeeklyUpgradeReplacesOnlyIntactShippedPairsAndPreservesLibraryFieldsAndSubscriptions()
    {
        const string firstSubject = "Weekly ASAP action summary: {{submissionCount}} new, {{purchaseCount}} awaiting bibs, {{additionalCopyCount}} additional copies";
        const string firstBody =
            "Hello {{recipientName}},\n\nWeekly ASAP action summary for {{libraryName}}.\nBusiness period: {{periodStart}} through {{periodEnd}}\n\n" +
            "New submissions\n{{submissionCount}} active requests\nFive most recent:\n{{submissionItems}}\nView new submissions: {{submissionQueueUrl}}\n\n" +
            "Approved purchases without bibs\n{{purchaseCount}} active requests\nFive most recent:\n{{purchaseItems}}\nView purchases awaiting BIBs: {{purchaseQueueUrl}}\n\n" +
            "Additional copies\n{{additionalCopyCount}} open tasks\nFive most recent:\n{{additionalCopyItems}}\nView additional copies: {{additionalCopiesQueueUrl}}";
        const string priorSubject = BuiltInEmailTemplateExpectations.PreviousWeeklySubject;
        const string priorBody = BuiltInEmailTemplateExpectations.PreviousWeeklyBody;
        var expected = BuiltInEmailTemplateExpectations.Staff.Single(item => item.Key == StaffEmailTemplateCatalog.WeeklySummary);
        var system = (await ReadTemplatesAsync()).Single(row => row.Key == expected.Key);
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await using var seed = new SqlCommand("""
            INSERT asap.Organization (Id, DisplayName, OrganizationCodeId, ParentOrganizationId, IsActive)
            VALUES (2, N'Partial', 2, 1, 1), (3, N'Pinned', 2, 1, 1), (4, N'Hidden', 2, 1, 1);
            INSERT asap.EmailTemplate
                (OrganizationId, SourceTemplateId, TemplateKey, SubjectTemplate, BodyTemplate, IsCustom, IsHidden, SortOrder)
            VALUES (2, @id, @key, NULL, @body, 0, 0, 100), (3, @id, @key, @subject, @body, 0, 0, 100),
                   (4, @id, @key, N'Custom', NULL, 0, 1, 100);
            INSERT asap.StaffUser
                (UserPrincipalName, NormalizedUserPrincipalName, Role, OrganizationId, IsActive, WeeklyActionSummaryEnabled, WeeklyActionSummaryEmail)
            VALUES (N'on@example.org', N'ON@EXAMPLE.ORG', N'staff', 2, 1, 1, N'copy@example.org'),
                   (N'off@example.org', N'OFF@EXAMPLE.ORG', N'staff', 2, 1, 0, NULL);
            """, connection);
        seed.Parameters.AddWithValue("@id", system.Id);
        seed.Parameters.AddWithValue("@key", expected.Key);
        seed.Parameters.AddWithValue("@subject", priorSubject);
        seed.Parameters.AddWithValue("@body", priorBody);
        await seed.ExecuteNonQueryAsync();
        var pins = (await ReadTemplatesAsync()).Where(row => row.SourceId == system.Id).ToArray();
        foreach (var (subject, body, hidden, upgrade) in new[]
        {
            (firstSubject, firstBody, false, true), (priorSubject, priorBody, false, true),
            (firstSubject, priorBody, false, false), (priorSubject, firstBody, false, false),
            (priorSubject + " ", priorBody, false, false), (priorSubject, priorBody + " ", false, false),
            ("Custom", priorBody, false, false), (priorSubject, "Custom", false, false),
            (priorSubject, priorBody, true, false)
        })
        {
            await using var update = new SqlCommand("""
                UPDATE asap.EmailTemplate SET SubjectTemplate = @subject, BodyTemplate = @body, IsHidden = @hidden WHERE Id = @id;
                """, connection);
            update.Parameters.AddWithValue("@id", system.Id);
            update.Parameters.AddWithValue("@subject", subject);
            update.Parameters.AddWithValue("@body", body);
            update.Parameters.AddWithValue("@hidden", hidden);
            await update.ExecuteNonQueryAsync();
            var before = (await ReadTemplatesAsync()).Single(row => row.Id == system.Id);
            Deploy();
            var after = await ReadTemplatesAsync();
            var current = after.Single(row => row.Id == system.Id);
            Assert.AreEqual(upgrade ? before with { Subject = expected.Subject, Body = expected.Body, Version = current.Version } : before, current);
            CollectionAssert.AreEqual(pins, after.Where(row => row.SourceId == system.Id).ToArray());
            if (upgrade)
            {
                await using var context = new AsapDbContext(new DbContextOptionsBuilder<AsapDbContext>().UseSqlServer(target).Options);
                var inherited = await StaffEmailTemplateCatalog.LoadEffectiveAsync(context, 2, expected.Key, CancellationToken.None);
                Assert.AreEqual(new EffectiveStaffEmailTemplate(expected.Key, expected.Subject, priorBody, false), inherited);
                Deploy();
                CollectionAssert.AreEqual(after, await ReadTemplatesAsync());
            }
        }
        await using var subscriptions = new SqlCommand("""
            SELECT COUNT(*) FROM asap.StaffUser WHERE
                (UserPrincipalName = N'on@example.org' AND WeeklyActionSummaryEnabled = 1 AND WeeklyActionSummaryEmail = N'copy@example.org') OR
                (UserPrincipalName = N'off@example.org' AND WeeklyActionSummaryEnabled = 0 AND WeeklyActionSummaryEmail IS NULL);
            """, connection);
        Assert.AreEqual(2, await subscriptions.ExecuteScalarAsync());
    }
}
