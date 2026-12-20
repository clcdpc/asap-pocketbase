using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Asap.Web.Features.Patron;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    private const int Receiving = 59601;
    private const int Home = 59602;
    private const int Registration = 59603;
    private const string OutsideCard = "outside-admission";
    private const string LocalCard = "local-admission";

    private async Task SeedAdmissionAsync()
    {
        await ExecuteNonQueryAsync("""
            INSERT INTO [asap].[Organization] ([Id],[DisplayName],[OrganizationCodeId],[ParentOrganizationId],[IsActive])
            VALUES (59601,N'Receiving Library',2,1,1),(59602,N'Home Library',2,1,1),
                   (59603,N'Home Branch',3,59602,0);
            INSERT INTO [asap].[WorkflowSettings] ([OrganizationId],[AllowAnyRegisteredCardLogin],[SuggestionLimit],[UpdatedUtc])
            VALUES (59601,0,1,SYSUTCDATETIME()),(59602,1,5,SYSUTCDATETIME());
            """);
        var provider = factory!.Services.GetRequiredService<DeterministicTestingPatronProvider>();
        provider.AddPatron(OutsidePatron(), [new(Registration, "Home Branch")], Receiving, Home);
        provider.AddPatron(new PatronSnapshot(596100, LocalCard, "local@example.org", "Local", "Patron",
            1, "Adult", Receiving, Receiving, "Receiving Library", Registration),
            [new(Registration, "Home Branch")], Receiving, Home);
    }

    private static PatronSnapshot OutsidePatron() => new(596200, OutsideCard, "outside@example.org",
        "Outside", "Patron", 1, "Adult", Registration, Home, "Home Library", Registration);

    private static async Task CleanupAdmissionAsync()
    {
        await ExecuteNonQueryAsync("""
            DELETE FROM [asap].[PatronSession] WHERE [Barcode] IN (N'outside-admission',N'local-admission');
            DELETE FROM [asap].[TitleRequestEvent] WHERE [TitleRequestId] IN
                (SELECT [Id] FROM [asap].[TitleRequest] WHERE [LibraryOrganizationId] IN (59601,59602));
            DELETE FROM [asap].[EmailDeliveryEvent] WHERE [EmailOutboxId] IN
                (SELECT [Id] FROM [asap].[EmailOutbox] WHERE [OrganizationId] IN (59601,59602));
            DELETE FROM [asap].[EmailOutbox] WHERE [OrganizationId] IN (59601,59602);
            DELETE FROM [asap].[TitleRequest] WHERE [LibraryOrganizationId] IN (59601,59602);
            DELETE FROM [asap].[FormatAutoClaimRule] WHERE [LibraryOrganizationId] IN (59601,59602);
            DELETE FROM [asap].[StaffUser] WHERE [OrganizationId] IN (59601,59602);
            DELETE FROM [asap].[Organization] WHERE [Id] = 59603;
            """);
        await CleanupScalarSettingsTestDataAsync(Receiving, "", "");
        await CleanupScalarSettingsTestDataAsync(Home, "", "");
    }

    private static Task<HttpResponseMessage> AdmissionLoginAsync(HttpClient client, string barcode, int? library = Receiving) =>
        client.PostAsJsonAsync("/api/asap/patron/login", new { barcode, pin = "1234", libraryOrgId = library });

    [TestMethod]
    public async Task PublicAdmissionHonorsSystemOverridesResetAndCurrentParticipation()
    {
        using var client = factory!.CreateClient();
        using var staff = factory.CreateClient();
        var actor = await ReadConfiguredSuperAdminAsync();
        AddTestingStaffHeaders(staff, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        staff.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(staff));
        var contexts = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var db = await contexts.CreateDbContextAsync();
        var original = (await db.WorkflowSettings.AsNoTracking().SingleAsync(x => x.OrganizationId == 1)).AllowAnyRegisteredCardLogin;
        await SeedAdmissionAsync();

        async Task SetPolicyAsync(string scope, bool? value)
        {
            using var current = await ReadSettingsDocumentAsync(staff, scope);
            using var saved = await SaveSettingsDocumentAsync(staff, current.RootElement, scope,
                new Dictionary<string, object?> { ["workflow"] = new { allowAnyRegisteredCardLogin = value } });
        }

        async Task CheckAsync(string card, int? destination, int? expected, string? reason = null)
        {
            var before = await db.PatronSessions.CountAsync();
            using var response = await AdmissionLoginAsync(client, card, destination);
            var raw = await response.Content.ReadAsStringAsync();
            using var body = JsonDocument.Parse(raw);
            if (expected is null)
            {
                Assert.AreEqual(before, await db.PatronSessions.CountAsync(), "Denied sign-in issued a session.");
                Assert.AreEqual(HttpStatusCode.Forbidden, response.StatusCode, raw);
                StringAssert.Contains(body.RootElement.GetProperty("message").GetString()!, reason!);
                Assert.IsFalse(body.RootElement.TryGetProperty("token", out _));
                return;
            }
            Assert.AreEqual(HttpStatusCode.OK, response.StatusCode, raw);
            Assert.AreEqual(expected, body.RootElement.GetProperty("effectiveLibraryOrgId").GetInt32());
            var session = await db.PatronSessions.AsNoTracking().Where(x => x.Barcode == card).OrderByDescending(x => x.Id).FirstAsync();
            Assert.AreEqual(expected, session.EffectiveOrganizationId);
            Assert.AreEqual(destination, session.ExperienceOrganizationId);
            Assert.AreEqual(card == LocalCard ? Receiving : Home, session.HomeOrganizationId);
        }

        const string denied = "Receiving Library only accepts purchase suggestions from its own patrons";
        try
        {
            await SetPolicyAsync("system", false);
            await SetPolicyAsync("59601", null);
            await CheckAsync(LocalCard, Receiving, Receiving);
            await CheckAsync(OutsideCard, Receiving, null, denied);
            await CheckAsync(OutsideCard, null, Home);
            await SetPolicyAsync("59601", true);
            await SetPolicyAsync("59602", false);
            await CheckAsync(OutsideCard, Receiving, Receiving);
            await CheckAsync(LocalCard, Receiving, Receiving);
            await SetPolicyAsync("system", true);
            await SetPolicyAsync("59601", false);
            await CheckAsync(OutsideCard, Receiving, null, denied);
            await ExecuteNonQueryAsync("UPDATE [asap].[Organization] SET [IsActive]=0 WHERE [Id]=59602;");
            await CheckAsync(OutsideCard, Receiving, null, denied);
            await CheckAsync(OutsideCard, null, null, "Home Library");
            await SetPolicyAsync("59601", null);
            await CheckAsync(OutsideCard, Receiving, Receiving);
            factory.Services.GetRequiredService<DeterministicTestingPatronProvider>().AddPatron(
                OutsidePatron() with { HomeLibraryOrganizationId = 59699 }, [new(Registration, "Home Branch")], Receiving);
            await CheckAsync(OutsideCard, Receiving, null, "could not be determined from Polaris");
            factory.Services.GetRequiredService<DeterministicTestingPatronProvider>().AddPatron(
                OutsidePatron(), [new(Registration, "Home Branch")], Receiving, Home);
            await ExecuteNonQueryAsync("UPDATE [asap].[Organization] SET [IsActive]=0 WHERE [Id]=59601;");
            await CheckAsync(LocalCard, Receiving, null, "Receiving Library");
            await CheckAsync(OutsideCard, Receiving, null, "Receiving Library");
            Assert.AreEqual((0, 0, 0), await ReadNativeIdentitySideEffectsAsync(contexts, Receiving));
            Assert.AreEqual((0, 0, 0), await ReadNativeIdentitySideEffectsAsync(contexts, Home));
        }
        finally
        {
            await ExecuteNonQueryAsync("UPDATE [asap].[WorkflowSettings] SET [AllowAnyRegisteredCardLogin]=@old WHERE [OrganizationId]=1;",
                ("@old", (object?)original ?? DBNull.Value));
            await CleanupAdmissionAsync();
        }
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task PublicAdmissionUsesReceivingRulesAndPreservesHomeIdentity(bool participatingHome)
    {
        using var client = factory!.CreateClient();
        var contexts = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var db = await contexts.CreateDbContextAsync();
        var actor = await ReadConfiguredSuperAdminAsync();
        await SeedAdmissionAsync();
        try
        {
            await ExecuteNonQueryAsync("""
                UPDATE [asap].[Organization] SET [IsActive]=@active WHERE [Id]=59602;
                UPDATE [asap].[WorkflowSettings] SET [AllowAnyRegisteredCardLogin]=0 WHERE [OrganizationId]=59602;
                UPDATE [asap].[WorkflowSettings] SET [AllowAnyRegisteredCardLogin]=1,
                    [PatronCodeEligibilityMessage]=N'Receiving code required' WHERE [OrganizationId]=59601;
                INSERT INTO [asap].[EmailSettings] ([OrganizationId],[FromAddress],[UpdatedUtc])
                VALUES (59601,N'receiver@example.org',SYSUTCDATETIME()),(59602,N'home@example.org',SYSUTCDATETIME());
                INSERT INTO [asap].[ExternalSearchProviderOverride]
                    ([LibraryOrganizationId],[ExternalSearchProviderId],[Label],[UrlTemplate],[IsEnabled])
                SELECT 59601,[Id],N'Receiving search',N'https://receiving.example.org/?q={{title}}',1
                FROM [asap].[ExternalSearchProvider] WHERE [ProviderKey]=N'external_search_1';
                INSERT INTO [asap].[ExternalSearchProviderOverride]
                    ([LibraryOrganizationId],[ExternalSearchProviderId],[Label],[UrlTemplate],[IsEnabled])
                SELECT 59602,[Id],N'Home search',N'https://home.example.org/?q={{title}}',1
                FROM [asap].[ExternalSearchProvider] WHERE [ProviderKey]=N'external_search_1';
                INSERT INTO [asap].[MaterialFormatOverride] ([LibraryOrganizationId],[MaterialFormatId],[IsEnabled])
                SELECT 59601,[Id],0 FROM [asap].[MaterialFormat] WHERE [OwnerOrganizationId]=1 AND [Code]=N'dvd';
                INSERT INTO [asap].[StaffUser] ([EntraTenantId],[EntraObjectId],[UserPrincipalName],
                    [NormalizedUserPrincipalName],[DisplayName],[NotificationEmail],[Role],[OrganizationId],
                    [IsActive],[NewPatronRequestEmailEnabled])
                VALUES (@tenant,NEWID(),N'local596@example.org',N'LOCAL596@EXAMPLE.ORG',N'Local staff',
                        N'local596@example.org',N'staff',59601,1,1),
                       (@tenant,NEWID(),N'home596@example.org',N'HOME596@EXAMPLE.ORG',N'Home staff',
                        N'home596@example.org',N'staff',59602,1,1);
                INSERT INTO [asap].[FormatAutoClaimRule]
                    ([LibraryOrganizationId],[MaterialFormatId],[StaffUserId],[IsActive],[CreatedUtc])
                SELECT s.[OrganizationId], f.[Id], s.[Id], 1, SYSUTCDATETIME()
                FROM [asap].[StaffUser] s CROSS JOIN [asap].[MaterialFormat] f
                WHERE s.[OrganizationId] IN (59601,59602) AND f.[OwnerOrganizationId]=1 AND f.[Code]=N'book';
                """, ("@active", participatingHome), ("@tenant", actor.EntraTenantId));
            await EnableIneligiblePatronCodePolicyAsync(Home);
            await EnableIneligiblePatronCodePolicyAsync(Receiving);
            using var blocked = await AdmissionLoginAsync(client, OutsideCard);
            Assert.AreEqual(HttpStatusCode.Forbidden, blocked.StatusCode);
            StringAssert.Contains(await blocked.Content.ReadAsStringAsync(), "Receiving code required");
            await ExecuteNonQueryAsync("INSERT INTO [asap].[PatronCodeEligibilityMember] ([OrganizationId],[PatronCodeId]) VALUES (59601,1);");
            using var login = await AdmissionLoginAsync(client, OutsideCard);
            Assert.AreEqual(HttpStatusCode.OK, login.StatusCode, await login.Content.ReadAsStringAsync());
            using var body = JsonDocument.Parse(await login.Content.ReadAsStringAsync());
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", body.RootElement.GetProperty("token").GetString());
            using var different = await client.GetAsync("/api/asap/patron/session?libraryOrgId=59602");
            Assert.AreEqual(HttpStatusCode.Unauthorized, different.StatusCode);
            using var restore = await client.GetAsync("/api/asap/patron/session");
            Assert.AreEqual(HttpStatusCode.OK, restore.StatusCode, await restore.Content.ReadAsStringAsync());
            using var restored = JsonDocument.Parse(await restore.Content.ReadAsStringAsync());
            foreach (var payload in new[] { body.RootElement, restored.RootElement })
            {
                Assert.AreEqual(Receiving, payload.GetProperty("effectiveLibraryOrgId").GetInt32());
                Assert.AreEqual(Home, payload.GetProperty("patronHomeLibraryOrgId").GetInt32());
                Assert.IsFalse(payload.GetProperty("ui_text").GetProperty("availableFormats").EnumerateArray()
                    .Any(format => format.GetString() == "dvd"));
            }
            using var invalid = await client.PostAsJsonAsync("/api/asap/patron/suggestions",
                Suggestion("Unavailable format") with { Format = "dvd", PreferredPickupBranchId = Registration });
            Assert.AreEqual(HttpStatusCode.BadRequest, invalid.StatusCode);
            Assert.AreEqual((0, 0, 0), await ReadNativeIdentitySideEffectsAsync(contexts, Receiving));
            using var created = await PostPatronSuggestionAsync(client, "Outside submission", Registration);
            Assert.AreEqual(HttpStatusCode.Created, created.StatusCode, await created.Content.ReadAsStringAsync());
            var accepted = await ReadNativeIdentitySideEffectsAsync(contexts, Receiving);
            using var limited = await PostPatronSuggestionAsync(client, "Over receiving limit", Registration);
            Assert.AreEqual(HttpStatusCode.NotAcceptable, limited.StatusCode);
            Assert.AreEqual(accepted, await ReadNativeIdentitySideEffectsAsync(contexts, Receiving));
            Assert.AreEqual((0, 0, 0), await ReadNativeIdentitySideEffectsAsync(contexts, Home));
            var row = await db.TitleRequests.SingleAsync(x => x.Barcode == OutsideCard);
            Assert.AreEqual(Receiving, row.LibraryOrganizationId);
            Assert.AreEqual("Receiving Library", row.LibraryNameSnapshot);
            Assert.AreEqual(Registration, row.PatronOrganizationId);
            Assert.AreEqual(596200, row.PatronIdSnapshot);
            var claimant = await db.StaffUsers.SingleAsync(s => s.OrganizationId == Receiving);
            Assert.AreEqual(claimant.Id, row.ClaimedByStaffUserId);
            var history = await db.TitleRequestEvents.SingleAsync(e => e.TitleRequestId == row.Id && e.EventType == "created");
            using var metadata = JsonDocument.Parse(history.MetadataJson!);
            Assert.AreEqual(Home, metadata.RootElement.GetProperty("homeLibraryOrganizationId").GetInt32());
            Assert.AreEqual(Receiving, metadata.RootElement.GetProperty("servicingLibraryOrganizationId").GetInt32());
            var mail = await db.EmailOutbox.Where(m => m.TitleRequestId == row.Id).ToListAsync();
            Assert.IsTrue(mail.All(m => m.OrganizationId == Receiving && m.FromAddress == "receiver@example.org"));
            Assert.AreEqual("outside@example.org", mail.Single(m => m.MessageKind == "confirmation").ToAddress);
            var notification = mail.Single(m => m.RecipientStaffUserId == claimant.Id);
            Assert.AreEqual("automatic_assignment", notification.MessageKind);
            Assert.AreEqual(Receiving, notification.AuthorizationOrganizationId);
            Assert.AreEqual("local596@example.org", notification.ToAddress);
            Assert.IsFalse(mail.Any(m => m.ToAddress == "home596@example.org"));
            StringAssert.Contains(notification.BodyText!, "Receiving Library");
            StringAssert.Contains(notification.BodyText!, "https://receiving.example.org/");
            Assert.IsFalse(notification.BodyText!.Contains("home.example.org", StringComparison.Ordinal));

            using var staff = factory.CreateClient();
            AddTestingStaffHeaders(staff, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
            using var settings = await ReadSettingsDocumentAsync(staff, row.LibraryOrganizationId.ToString());
            StringAssert.EndsWith(settings.RootElement.GetProperty("publicPatron").GetProperty("url").GetString()!,
                "/patron/?libraryOrgId=59601");
        }
        finally
        {
            await CleanupAdmissionAsync();
        }
    }

    [TestMethod]
    [DataRow("legacy")]
    [DataRow("policy")]
    [DataRow("home")]
    [DataRow("generic")]
    [DataRow("unknown")]
    [DataRow("inactive")]
    [DataRow("identity")]
    [DataRow("code")]
    public async Task PublicAdmissionRejectsObsoleteRestoreAndDirectSubmission(string change)
    {
        using var client = factory!.CreateClient();
        var provider = factory.Services.GetRequiredService<DeterministicTestingPatronProvider>();
        var contexts = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await SeedAdmissionAsync();
        try
        {
            var local = change is "home" or "generic";
            if (!local || change == "generic")
            {
                await ExecuteNonQueryAsync("UPDATE [asap].[WorkflowSettings] SET [AllowAnyRegisteredCardLogin]=1 WHERE [OrganizationId]=59601;");
            }
            using var login = await AdmissionLoginAsync(client, local ? LocalCard : OutsideCard,
                change == "generic" ? null : change == "legacy" ? Home : Receiving);
            Assert.AreEqual(HttpStatusCode.OK, login.StatusCode, await login.Content.ReadAsStringAsync());
            using var body = JsonDocument.Parse(await login.Content.ReadAsStringAsync());
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", body.RootElement.GetProperty("token").GetString());
            switch (change)
            {
                case "legacy":
                    await ExecuteNonQueryAsync("UPDATE [asap].[PatronSession] SET [ExperienceOrganizationId]=59601 WHERE [Barcode]=N'outside-admission';");
                    break;
                case "policy":
                    await ExecuteNonQueryAsync("UPDATE [asap].[WorkflowSettings] SET [AllowAnyRegisteredCardLogin]=0 WHERE [OrganizationId]=59601;");
                    var calls = provider.Calls.Count;
                    using (var generic = await client.GetAsync("/api/asap/patron/session?generic=true"))
                    {
                        Assert.AreEqual(HttpStatusCode.Unauthorized, generic.StatusCode,
                            "Generic entry cannot show the previous library’s denial.");
                        Assert.AreEqual(calls, provider.Calls.Count);
                    }
                    break;
                case "inactive":
                    await ExecuteNonQueryAsync("UPDATE [asap].[Organization] SET [IsActive]=0 WHERE [Id]=59601;");
                    break;
                case "code":
                    await EnableIneligiblePatronCodePolicyAsync(Receiving);
                    break;
                default:
                    var changed = change switch
                    {
                        "unknown" => OutsidePatron() with { HomeLibraryOrganizationId = 59699 },
                        "identity" => OutsidePatron() with { PatronId = 596888 },
                        _ => OutsidePatron() with { PatronId = 596100, Barcode = LocalCard }
                    };
                    provider.AddPatron(changed, [new(Registration, "Home Branch")], Receiving);
                    break;
            }
            var before = provider.Calls.Count;
            using var restore = await client.GetAsync("/api/asap/patron/session");
            using var direct = await PostPatronSuggestionAsync(client, "Forbidden admission", Registration);
            Assert.AreEqual((0, 0, 0), await ReadNativeIdentitySideEffectsAsync(contexts, Receiving));
            Assert.AreEqual((0, 0, 0), await ReadNativeIdentitySideEffectsAsync(contexts, Home));
            Assert.IsTrue(restore.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized, change + " restored");
            Assert.IsTrue(direct.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized, change + " submitted");
            Assert.IsFalse(provider.Calls.Skip(before).Any(call =>
                call.Operation is TestingPolarisOperation.PickupBranches or TestingPolarisOperation.PickupUpdate));
            Assert.AreEqual(0, await PickupJournalCountAsync(local ? LocalCard : OutsideCard, null));
        }
        finally
        {
            await CleanupAdmissionAsync();
        }
    }
}
