using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    [TestCategory(TestCategories.Browser)]
    public async Task LeapLinksBrowserUsesPinnedNativeIdsAcrossStaffSurfaces()
    {
        factory!.UseKestrel(options => options.Listen(System.Net.IPAddress.Loopback, 0));
        using var client = factory.CreateClient();
        var actor = await ReadConfiguredSuperAdminAsync();
        AddTestingStaffHeaders(client, actor.Id, actor.EntraTenantId, actor.AuthenticationEmail);
        client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery", await ReadAntiforgeryTokenAsync(client));
        var contexts = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var setup = await contexts.CreateDbContextAsync();
        var system = await setup.SystemSettings.SingleAsync();
        var originalBib = system.LeapBibUrlPattern;
        var originalPatron = system.LeapPatronUrlPattern;
        // IDN processing ignores U+FEFF in the host. The same character in the fragment is literal.
        system.LeapBibUrlPattern = "https://leap\uFEFF.example.test/#bib/{{bibid}}/{{bibid}}\uFEFF";
        system.LeapPatronUrlPattern = "https://leap.example.test/#patron/{{patronId}}";
        var format = await setup.MaterialFormats.FirstAsync(item => item.OwnerOrganizationId == 1 && item.Code == "book");
        var suffix = Guid.NewGuid().ToString("N");
        var now = DateTime.UtcNow;
        var request = new TitleRequest
        {
            LibraryOrganizationId = 2, Barcode = "20000000000001", PatronIdSnapshot = 7001,
            NameFirst = "Native", NameLast = "Reader", Title = "LEAP pinned " + suffix,
            MaterialFormatId = format.Id, Status = "pending_hold", BibId = 9001,
            BibIdStaffVerified = true, CreatedUtc = now, UpdatedUtc = now
        };
        var unpinned = new TitleRequest
        {
            LibraryOrganizationId = 2, Barcode = "20000000000002", NameFirst = "Late", NameLast = "Resolved",
            Title = "LEAP unverified " + suffix, BibId = 9002,
            MaterialFormatId = format.Id, Status = "suggestion", CreatedUtc = now, UpdatedUtc = now
        };
        var expectedLatePatronId = await factory.Services.GetRequiredService<IPatronProvider>()
            .GetPatronIdAsync(unpinned.Barcode, 2, CancellationToken.None);
        Assert.IsTrue(expectedLatePatronId is > 0, "The deterministic fixture provider must resolve the missing snapshot.");
        var copy = new AdditionalCopyRequest
        {
            LibraryOrganizationId = 2, BibId = 9001, TrustedBibId = 9001, Title = "LEAP copy " + suffix,
            Status = "open", CreatedUtc = now, UpdatedUtc = now
        };
        var unverifiedCopy = new AdditionalCopyRequest
        {
            LibraryOrganizationId = 2, BibId = 9002, Title = "Unverified copy " + suffix,
            Status = "open", CreatedUtc = now, UpdatedUtc = now
        };
        setup.TitleRequests.AddRange(request, unpinned);
        setup.AdditionalCopyRequests.AddRange(copy, unverifiedCopy);
        await setup.SaveChangesAsync();
        try
        {
            using var queueResponse = await client.PostAsJsonAsync("/api/asap/staff/title-requests/queue", new TitleQueueQuery(Scope: "2", Status: request.Status));
            Assert.AreEqual(HttpStatusCode.OK, queueResponse.StatusCode);
            using var queue = JsonDocument.Parse(await queueResponse.Content.ReadAsStringAsync());
            var row = queue.RootElement.GetProperty("items").EnumerateArray().Single(item => item.GetProperty("id").GetString() == request.Id.ToString(CultureInfo.InvariantCulture));
            Assert.AreEqual(7001, row.GetProperty("research").GetProperty("patronId").GetInt32());
            using var unpinnedResponse = await client.PostAsJsonAsync("/api/asap/staff/title-requests/queue", new TitleQueueQuery(Scope: "2", Status: unpinned.Status));
            Assert.AreEqual(HttpStatusCode.OK, unpinnedResponse.StatusCode);
            using var unpinnedQueue = JsonDocument.Parse(await unpinnedResponse.Content.ReadAsStringAsync());
            var oldRow = unpinnedQueue.RootElement.GetProperty("items").EnumerateArray().Single(item => item.GetProperty("id").GetString() == unpinned.Id.ToString(CultureInfo.InvariantCulture));
            Assert.AreEqual(JsonValueKind.Null, oldRow.GetProperty("research").GetProperty("patronId").ValueKind);
            using var publicConfiguration = await client.GetAsync("/api/asap/config?libraryOrgId=2");
            Assert.IsFalse((await publicConfiguration.Content.ReadAsStringAsync()).Contains("leap", StringComparison.OrdinalIgnoreCase));
            var root = Path.GetDirectoryName(TestArtifactPaths.FindRepositoryFile("Asap.sln"))!;
            var artifacts = Path.Combine(root, ".artifacts", "browser", $"leap-consumers-{suffix}");
            Directory.CreateDirectory(artifacts);
            async Task CheckBrowserAsync(string scenario)
            {
                var (exitCode, stdout, stderr) = await RunBrowserScriptAsync(root, "leap-consumers.cjs",
                    client.BaseAddress!.GetLeftPart(UriPartial.Authority), artifacts,
                    actor.Id.ToString(CultureInfo.InvariantCulture), actor.EntraTenantId.ToString(), actor.AuthenticationEmail,
                    request.Id.ToString(CultureInfo.InvariantCulture), unpinned.Id.ToString(CultureInfo.InvariantCulture),
                    expectedLatePatronId!.Value.ToString(CultureInfo.InvariantCulture), copy.Id.ToString(CultureInfo.InvariantCulture),
                    unverifiedCopy.Id.ToString(CultureInfo.InvariantCulture), scenario);
                Assert.AreEqual(0, exitCode, $"{artifacts}{Environment.NewLine}{stdout}{Environment.NewLine}{stderr}");
            }
            await CheckBrowserAsync("valid");

            var token = TestContext.CancellationToken;
            // URL parsers differ on malformed hosts. Start with the stored pattern so the
            // browser consumes real staff projections for the same trusted records as above.
            const string malformedIdn = "https://xn--abc.test/#bib/{{bibid}}";
            const string ambiguousIp = "https://[::ffff:192.0.2.012]/#bib/{{bibid}}";
            foreach (var historical in new[] { malformedIdn, "https://leap..example.test/#bib/{{bibid}}", "https://leap.０/#bib/{{bibid}}",
                ambiguousIp, "https://[::ffff:192.0.2.09]/#bib/{{bibid}}",
                "https://leap\u200E.example.test/#bib/{{bibid}}", "https://leap\uFF20.example.test/#bib/{{bibid}}" })
            {
                system.LeapBibUrlPattern = historical;
                await setup.SaveChangesAsync(token);
                var configuration = await client.GetFromJsonAsync<JsonElement>(
                    $"/api/asap/staff/research-configuration?requestId={request.Id}", token);
                Assert.AreEqual(JsonValueKind.Null, configuration.GetProperty("leapBibUrlPattern").ValueKind);
                using var response = await client.PostAsJsonAsync("/api/asap/staff/title-requests/queue",
                    new TitleQueueQuery(Scope: "2", Status: request.Status), token);
                response.EnsureSuccessStatusCode();
                var data = await response.Content.ReadFromJsonAsync<JsonElement>(token);
                var pinned = data.GetProperty("items").EnumerateArray().Single(item =>
                    item.GetProperty("id").GetString() == request.Id.ToString(CultureInfo.InvariantCulture));
                Assert.AreEqual(JsonValueKind.Null, pinned.GetProperty("research").GetProperty("leapBibUrlPattern").ValueKind);
                var preview = await PreviewDraftAsync(client, "system", true, "staff_purchase_reminder",
                    "Test", "Record: {{leapBibUrl}}\nKeep");
                Assert.AreEqual("Keep", preview.BodyText);
                Assert.AreEqual(historical, (await setup.SystemSettings.AsNoTracking().SingleAsync(token)).LeapBibUrlPattern);
                if (historical is malformedIdn or ambiguousIp)
                {
                    await CheckBrowserAsync(historical == malformedIdn ? "malformed-idn" : "ambiguous-ip");
                }
            }
        }
        finally
        {
            await using var cleanup = await contexts.CreateDbContextAsync();
            await cleanup.AdditionalCopyRequests.Where(item => item.Id == copy.Id || item.Id == unverifiedCopy.Id).ExecuteDeleteAsync();
            await cleanup.TitleRequests.Where(item => item.Id == request.Id || item.Id == unpinned.Id).ExecuteDeleteAsync();
            var row = await cleanup.SystemSettings.SingleAsync();
            row.LeapBibUrlPattern = originalBib; row.LeapPatronUrlPattern = originalPatron;
            await cleanup.SaveChangesAsync();
        }
    }
}
