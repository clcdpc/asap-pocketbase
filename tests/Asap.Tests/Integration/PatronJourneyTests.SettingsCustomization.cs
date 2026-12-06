using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Asap.Web.Features.Staff;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    public async Task SettingsCustomizationSummaryUsesSavedOwnershipAndAuthorizedLibraryScopes()
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = factory!.CreateClient();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var patron = await ReserveSettingsCourseLibraryIdAsync();
        var workflow = await ReserveSettingsCourseLibraryIdAsync();
        var inherited = await ReserveSettingsCourseLibraryIdAsync();
        var email = $"customizations-{Guid.NewGuid():N}@example.org";
        var rosterEmail = $"roster-{email}";
        const string customBody = "Saved detail only the selected editor needs";

        static JsonElement Summary(JsonDocument response) => response.RootElement.GetProperty("customizations");
        static string[] Strings(JsonElement values) => values.EnumerateArray().Select(item => item.GetString()!).ToArray();

        try
        {
            await ExecuteNonQueryAsync("""
                INSERT INTO [asap].[Organization] ([Id], [DisplayName], [OrganizationCodeId], [ParentOrganizationId], [IsActive])
                VALUES (@patron, N'Patron customization', 2, 1, 1),
                       (@workflow, N'Workflow customization', 2, 1, 1),
                       (@inherited, N'Inheriting library', 2, 1, 1);
                INSERT INTO [asap].[StaffUser]
                    ([EntraTenantId], [EntraObjectId], [UserPrincipalName], [NormalizedUserPrincipalName], [Role], [OrganizationId], [IsActive])
                VALUES (@tenant, NEWID(), @email, UPPER(@email), N'admin', @patron, 1),
                       (@tenant, NEWID(), @rosterEmail, UPPER(@rosterEmail), N'staff', @inherited, 1);
                INSERT INTO [asap].[PatronSettings] ([OrganizationId], [PageTitle], [UpdatedUtc])
                SELECT @patron, [PageTitle], SYSUTCDATETIME() FROM [asap].[PatronSettings] WHERE [OrganizationId] = 1;
                INSERT INTO [asap].[PatronCodeEligibilitySet] ([OrganizationId]) VALUES (@workflow);
                INSERT INTO [asap].[EmailTemplate]
                    ([OrganizationId], [TemplateKey], [SourceTemplateId], [IsHidden], [IsCustom], [SortOrder])
                SELECT @inherited, [TemplateKey], [Id], 0, 0, 0 FROM [asap].[EmailTemplate]
                WHERE [OrganizationId] = 1 AND [TemplateKey] = N'staff_purchase_reminder';
                """, ("@patron", patron), ("@workflow", workflow), ("@inherited", inherited),
                ("@tenant", actor.EntraTenantId), ("@email", email), ("@rosterEmail", rosterEmail));
            using var system = await ReadSettingsDocumentAsync(client, "system");
            var sections = Summary(system).GetProperty("sectionsByLibrary");
            CollectionAssert.AreEqual(new[] { "patron" }, Strings(sections.GetProperty(patron.ToString())));
            CollectionAssert.AreEqual(new[] { "workflow" }, Strings(sections.GetProperty(workflow.ToString())));
            Assert.IsFalse(sections.TryGetProperty(inherited.ToString(), out _));
            Assert.IsFalse(sections.TryGetProperty("1", out _));
            Assert.AreEqual(0, Summary(system).GetProperty("selectedGroups").GetArrayLength());
            Assert.AreEqual(0, Summary(system).GetProperty("selectedTemplateIds").GetArrayLength());
            using var noCustomizations = await ReadSettingsDocumentAsync(client, inherited.ToString());
            Assert.AreEqual(0, Summary(noCustomizations).GetProperty("selectedGroups").GetArrayLength());

            await ExecuteNonQueryAsync("""
                INSERT INTO [asap].[PatronCustomField]
                    ([LibraryOrganizationId], [FieldKey], [FieldType], [Label], [IsEnabled], [SortOrder])
                VALUES (@org, N'owned', N'text', N'Owned field', 1, 0);
                INSERT INTO [asap].[EmailTemplate]
                    ([OrganizationId], [TemplateKey], [SourceTemplateId], [SubjectTemplate], [BodyTemplate], [IsHidden], [IsCustom], [SortOrder])
                SELECT @org, [TemplateKey], [Id], [SubjectTemplate], @body, 0, 0, 0 FROM [asap].[EmailTemplate]
                WHERE [OrganizationId] = 1 AND [TemplateKey] = N'staff_purchase_reminder';
                """, ("@org", patron), ("@body", customBody));
            var ordinary = await factory.Services.GetRequiredService<StaffEligibilityService>().FindByEmailAsync(
                email.ToUpperInvariant(), actor.EntraTenantId, null, StaffRoleRequirement.Admin,
                requireParticipation: true, TestContext.CancellationToken);
            Assert.AreEqual(StaffEligibilityOutcome.Allowed, ordinary.Outcome);
            using var ordinaryClient = factory.CreateClient();
            AddTestingStaffHeaders(ordinaryClient, ordinary.Staff!.Id, actor.EntraTenantId, email);
            using var ownSettings = await ReadSettingsDocumentAsync(ordinaryClient, patron.ToString());
            var summary = Summary(ownSettings);
            CollectionAssert.AreEqual(new[] { patron.ToString() }, summary.GetProperty("sectionsByLibrary")
                .EnumerateObject().Select(item => item.Name).ToArray());
            CollectionAssert.AreEquivalent(new[] { "patronText", "publicationAndFormats", "templates" },
                Strings(summary.GetProperty("selectedGroups")));
            Assert.AreEqual(1, summary.GetProperty("selectedTemplateIds").GetArrayLength());
            Assert.IsFalse(summary.GetRawText().Contains(customBody, StringComparison.Ordinal));
            using var otherLibrary = await ordinaryClient.GetAsync($"/api/asap/staff/settings?orgId={workflow}", TestContext.CancellationToken);
            using var systemScope = await ordinaryClient.GetAsync("/api/asap/staff/settings?orgId=system", TestContext.CancellationToken);
            Assert.AreEqual(HttpStatusCode.Forbidden, otherLibrary.StatusCode);
            Assert.AreEqual(HttpStatusCode.Forbidden, systemScope.StatusCode);

            using var reset = await client.PostAsJsonAsync($"/api/asap/staff/settings/reset?organizationId={patron}",
                new { version = ownSettings.RootElement.GetProperty("version").GetString() }, TestContext.CancellationToken);
            Assert.AreEqual(HttpStatusCode.OK, reset.StatusCode, await reset.Content.ReadAsStringAsync(TestContext.CancellationToken));
            using var after = await ReadSettingsDocumentAsync(client, patron.ToString());
            CollectionAssert.AreEqual(new[] { "patron" }, Strings(Summary(after).GetProperty("sectionsByLibrary").GetProperty(patron.ToString())));
            CollectionAssert.AreEqual(new[] { "publicationAndFormats" }, Strings(Summary(after).GetProperty("selectedGroups")));
            Assert.AreEqual(1, after.RootElement.GetProperty("stored").GetProperty("customFields").GetArrayLength());
        }
        finally
        {
            await ExecuteNonQueryAsync("""
                DELETE FROM [asap].[AdministrativeAudit] WHERE [OrganizationId] IN (@patron, @workflow, @inherited);
                DELETE FROM [asap].[StaffUser] WHERE [OrganizationId] IN (@patron, @workflow, @inherited);
                DELETE FROM [asap].[EmailTemplate] WHERE [OrganizationId] IN (@patron, @workflow, @inherited);
                DELETE FROM [asap].[PatronCustomField] WHERE [LibraryOrganizationId] = @patron;
                DELETE FROM [asap].[PatronSettings] WHERE [OrganizationId] = @patron;
                DELETE FROM [asap].[PatronCodeEligibilitySet] WHERE [OrganizationId] = @workflow;
                DELETE FROM [asap].[Organization] WHERE [Id] IN (@patron, @workflow, @inherited);
                """, ("@patron", patron), ("@workflow", workflow), ("@inherited", inherited));
        }
    }
}
