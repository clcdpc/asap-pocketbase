using System.Buffers.Binary;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    public async Task TitleQueuePagesSqlResultsAndKeepsIndependentCountsAndPreview()
    {
        const int local = 55711, foreign = 55712;
        const string path = "/api/asap/staff/title-requests/queue";
        var actor = await ReadConfiguredSuperAdminAsync();
        await ExecuteNonQueryAsync("""
            INSERT INTO [asap].[Organization] ([Id], [DisplayName], [OrganizationCodeId], [ParentOrganizationId], [IsActive])
            VALUES (55711, N'Queue North', 2, 1, 1), (55712, N'Queue South', 2, 1, 1);
            """);
        var staffRow = await CreateCorrectiveStaffAsync(actor, StaffRole.Admin, local);
        var localActor = await ReadCorrectiveStaffAsync(staffRow);
        var probe = new RequestReadProbe();
        var service = ActivatorUtilities.CreateInstance<TitleRequestViewService>(factory!.Services,
            new QueueProbeContextFactory(databaseConnectionString, probe));
        var contexts = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var setup = await contexts.CreateDbContextAsync();
        var format = await setup.MaterialFormats.SingleAsync(item => item.Code == "book" && item.OwnerOrganizationId == 1);
        var now = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var suggestions = Enumerable.Range(0, 51).Select(index => new TitleRequest
        {
            LibraryOrganizationId = local, Title = $"Queue title {index:00}", Barcode = $"0030{index:00}",
            Status = RequestStatus.Suggestion, MaterialFormatId = format.Id,
            Author = index == 0 ? "An ÉCLAIR Author" : null, NameFirst = index == 0 ? "PatronFirst" : null,
            NameLast = index == 0 ? "PatronLast" : null, Identifier = index == 0 ? "X%_[~]-1" : null,
            BibId = index == 0 ? 907135 : null, CreatedUtc = now, UpdatedUtc = now,
            ClaimedByStaffUserId = index < 2 ? (index == 0 ? localActor.Id : actor.Id) : null,
            ClaimedByDisplayName = index < 2 ? (index == 0 ? "Mine" : "Other") : null,
            ClaimedAtUtc = index < 2 ? now : null, ClaimType = index < 2 ? ClaimType.Manual : null
        }).ToArray();
        var closed = Enumerable.Range(0, 27).Select(index => new TitleRequest
        {
            LibraryOrganizationId = local, Title = index == 0 ? "QUEUE–title 00!" : $"History {index}",
            Barcode = $"closed-{index}", Status = RequestStatus.Closed, CloseReason = "manual",
            Identifier = index == 0 ? "x1" : null, BibId = index == 0 ? 907135 : null,
            MaterialFormatId = format.Id, CreatedUtc = now.AddDays(-1), UpdatedUtc = now.AddDays(-1)
        }).ToArray();
        var other = new TitleRequest
        {
            LibraryOrganizationId = foreign, Title = "Cross-library history", Barcode = "outside",
            Status = RequestStatus.OutstandingPurchase, MaterialFormatId = format.Id,
            BibId = 907135, CreatedUtc = now.AddDays(-2), UpdatedUtc = now.AddDays(-2)
        };
        try
        {
            setup.AddRange(suggestions);
            setup.AddRange(closed);
            setup.Add(other);
            await setup.SaveChangesAsync();
            var tag = await setup.WorkflowTags.SingleAsync(item => item.Code == IdentifierLookupTags.Found);
            suggestions[0].IsbnCheckStatus = "found";
            await setup.SaveChangesAsync();

            var scope = LibraryScope.ForLibrary(local);
            var initial = (await service.ListAsync(actor, scope, CancellationToken.None))!;
            Assert.AreEqual(51, initial.Total);
            Assert.AreEqual(27, initial.StatusCounts[RequestStatus.Closed]);
            Assert.AreEqual(51, initial.SuggestionClaimTotal);
            Assert.AreEqual(25, initial.Items.Count);
            CollectionAssert.AreEqual(suggestions.Reverse().Take(25).Select(item => $"{item.Id}").ToArray(),
                initial.Items.Select(item => item.Id).ToArray());
            CollectionAssert.Contains(initial.WorkflowTags.ToArray(), tag.Label);
            var evidence = probe.SnapshotAndReset();
            Assert.AreEqual(25, evidence.Entities[nameof(TitleRequest)]);
            Assert.IsTrue(evidence.Reads.Any(item => item.Sql.Contains("OFFSET", StringComparison.Ordinal) &&
                !item.Columns.Contains("Barcode") && !item.Columns.Contains("Notes")));

            foreach (var (term, matches) in new[]
            {
                ("  éCLAir AUTH  ", 1), ("patronfirst", 1), ("PATronLast", 1), ("003000", 1),
                ("%_[~]", 1), ("7135", 1), ("queue north", 51), ("queue title 00", 1),
                ("patronfirst patronlast", 0), ("eclair", 0), ("e\u0301clair", 0), ("[d-f]", 0)
            })
            {
                var found = (await service.ListAsync(actor, scope, CancellationToken.None, new(Search: term, Page: int.MaxValue)))!;
                Assert.AreEqual(matches, found.Total, $"Literal field search for {term}");
                Assert.AreEqual(matches == 51 ? 3 : 1, found.Page);
            }

            foreach (var column in new[] { "barcode", "title", "format", "submitted", "library", "claim", "identifier" })
            {
                foreach (var direction in new[] { "asc", "desc" })
                {
                    var sorted = (await service.ListAsync(actor, scope, CancellationToken.None,
                        new(Sort: [new(column, direction)], Page: 2)))!;
                    var expected = suggestions.Reverse().Select(item => new
                    {
                        item.Id,
                        Sort = column switch
                        {
                            "barcode" => item.Barcode, "title" => item.Title,
                            "claim" => item.ClaimedByDisplayName ?? "Unclaimed",
                            "identifier" => item.Identifier ?? "Not recorded", _ => ""
                        }
                    });
                    var ordered = direction == "asc" ? expected.OrderBy(item => item.Sort, StringComparer.Ordinal)
                        : expected.OrderByDescending(item => item.Sort, StringComparer.Ordinal);
                    CollectionAssert.AreEqual(ordered.Skip(25).Take(25).Select(item => $"{item.Id}").ToArray(),
                        sorted.Items.Select(item => item.Id).ToArray(), $"{column} {direction}");
                }
            }
            var secondary = await service.ListAsync(actor, scope, CancellationToken.None,
                new(Sort: [new("format", "asc"), new("title", "asc")]));
            Assert.AreEqual($"{suggestions[0].Id}", secondary!.Items[0].Id);

            using var staff = await PolarisQueueClientAsync(localActor);
            using var super = await PolarisQueueClientAsync(actor);
            var filters = new TitleQueueQuery(Scope: $"{foreign}", Search: "%_[~]", Tag: tag.Label, Claim: "mine", Similarity: "similar");
            using var matching = await staff.PostAsJsonAsync(path, filters);
            Assert.AreEqual(HttpStatusCode.OK, matching.StatusCode, await matching.Content.ReadAsStringAsync());
            var page = (await matching.Content.ReadFromJsonAsync<TitleQueueResult>())!;
            Assert.AreEqual($"{local}", page.Scope);
            Assert.AreEqual(1, page.Total);
            Assert.AreEqual(1, page.SuggestionClaimTotal);
            Assert.AreEqual(51, page.StatusCounts[RequestStatus.Suggestion]);
            Assert.AreEqual(1, page.Organizations.Count);
            var row = page.Items.Single();
            Assert.AreEqual($"{suggestions[0].Id}", row.Id);
            Assert.AreEqual($"{localActor.Id}", row.ClaimedByStaffUserId);
            Assert.AreEqual(1, row.RelatedRequests!.Count);
            Assert.AreEqual(new RelatedRequestCount("closed", local, "Queue North", 1), row.RelatedRequests.StatusAndLibraryCounts.Single());
            Assert.AreEqual(tag.Label, row.CatalogLookup!.Label);

            var all = (await service.ListAsync(actor, LibraryScope.All, CancellationToken.None, new(Search: "%_[~]", Similarity: "similar")))!;
            Assert.AreEqual(2, all.Items.Single().RelatedRequests!.Count);
            CollectionAssert.AreEqual(new[]
            {
                new RelatedRequestCount("closed", local, "Queue North", 1),
                new RelatedRequestCount("outstanding_purchase", foreign, "Queue South", 1)
            }, all.Items.Single().RelatedRequests!.StatusAndLibraryCounts.ToArray());
            var unique = (await service.ListAsync(localActor, scope, CancellationToken.None, new(Claim: "unclaimed", Similarity: "unique")))!;
            Assert.AreEqual(49, unique.Total);
            Assert.AreEqual(49, unique.SuggestionClaimTotal);
            Assert.AreEqual(50, (await service.ListAsync(localActor, scope, CancellationToken.None, new(Claim: "mine_unclaimed")))!.Total);

            var anchored = (await service.ListAsync(localActor, scope, CancellationToken.None,
                new(Anchor: new(row.Id, row.Version))))!;
            Assert.IsTrue(anchored.AnchorMatches);
            Assert.IsFalse(anchored.Items.Any(item => item.Id == row.Id), "The validated anchor can be outside the page.");

            foreach (var input in new TitleQueueQuery[]
            {
                new(Page: 0), new(Status: "open"), new(Claim: "others"), new(Similarity: "yes"),
                new(Sort: [new("actions", "asc")]), new(Sort: [new("title", "sideways")]), new(Anchor: new("bad", row.Version))
            })
            {
                using var invalid = await super.PostAsJsonAsync(path, input);
                Assert.AreEqual(HttpStatusCode.BadRequest, invalid.StatusCode);
            }
            using (var malformed = await super.PostAsJsonAsync(path, new { page = "second" }))
            {
                Assert.AreEqual(HttpStatusCode.BadRequest, malformed.StatusCode);
            }
            using (var system = await super.PostAsJsonAsync(path, new TitleQueueQuery(Scope: "system")))
            {
                Assert.AreEqual(HttpStatusCode.BadRequest, system.StatusCode);
            }

            using var preview = await staff.GetAsync($"/api/asap/staff/title-requests/closed-deletion-preview?scope={local}&page=2&claim=mine");
            Assert.AreEqual(HttpStatusCode.OK, preview.StatusCode);
            var frozen = (await preview.Content.ReadFromJsonAsync<ClosedTitlePreview>())!;
            Assert.AreEqual(27, frozen.Items.Count);
            Assert.IsTrue(frozen.Items.All(item => item.Status == "closed" && item.LibraryOrgId == local && item.Version.Length > 0));
            using var forged = await staff.GetAsync($"/api/asap/staff/title-requests/closed-deletion-preview?scope={foreign}");
            Assert.AreEqual(HttpStatusCode.BadRequest, forged.StatusCode);

            var sourceId = suggestions[0].Id;
            var transitioned = false;
            var race = new RequestReadProbe(async (command, cancellationToken) =>
            {
                if (transitioned || !command.CommandText.Contains("OFFSET", StringComparison.Ordinal))
                {
                    return;
                }
                await setup.TitleRequests.Where(item => item.Id == sourceId).ExecuteUpdateAsync(set => set
                    .SetProperty(item => item.Status, RequestStatus.Closed).SetProperty(item => item.CloseReason, "manual"), cancellationToken);
                transitioned = true;
            });
            var racing = ActivatorUtilities.CreateInstance<TitleRequestViewService>(factory.Services,
                new QueueProbeContextFactory(databaseConnectionString, race));
            var snapshot = (await racing.ListAsync(actor, scope, CancellationToken.None, new(Sort: [new("title", "asc")])))!;
            Assert.IsTrue(transitioned);
            Assert.AreEqual(51, snapshot.Total);
            Assert.AreEqual($"{sourceId}", snapshot.Items[0].Id);
            Assert.AreEqual(RequestStatus.Suggestion, snapshot.Items[0].Status);
            Assert.AreEqual(50, (await service.ListAsync(actor, scope, CancellationToken.None))!.Total);
            await setup.TitleRequests.Where(item => item.Id == sourceId).ExecuteUpdateAsync(set => set
                .SetProperty(item => item.Status, RequestStatus.Suggestion).SetProperty(item => item.CloseReason, (string?)null));

            var lastId = suggestions[^1].Id;
            await setup.TitleRequests.Where(item => item.Id == lastId).ExecuteDeleteAsync();
            var clamped = (await service.ListAsync(actor, scope, CancellationToken.None, new(Page: 3)))!;
            Assert.AreEqual(2, clamped.Page);
            Assert.AreEqual(50, clamped.Total);
            Assert.AreEqual(25, clamped.Items.Count);
            var removed = suggestions.Skip(24).Select(row => row.Id).ToArray();
            await setup.TitleRequests.Where(item => removed.Contains(item.Id)).ExecuteDeleteAsync();
            clamped = (await service.ListAsync(actor, scope, CancellationToken.None, new(Page: 3)))!;
            Assert.AreEqual(1, clamped.Page);
            Assert.AreEqual(24, clamped.Items.Count);
        }
        finally
        {
            await setup.TitleRequests.Where(item => item.LibraryOrganizationId == local || item.LibraryOrganizationId == foreign).ExecuteDeleteAsync();
            await DeactivateCorrectiveStaffAsync(localActor.Id);
            await setup.Organizations.Where(item => item.Id == local || item.Id == foreign)
                .ExecuteUpdateAsync(setters => setters.SetProperty(item => item.IsActive, false));
        }
    }

    [TestMethod]
    public async Task SqlSimilarityNormalizationMatchesDotNetForAllUtf16Units()
    {
        await using var connection = new SqlConnection(databaseConnectionString);
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT [asap].[NormalizeRequestSimilarity](CONVERT(nvarchar(500), @input));";
        var input = command.Parameters.Add("@input", System.Data.SqlDbType.VarBinary, 1000);
        foreach (var units in Enumerable.Range(0, char.MaxValue + 1).Chunk(500))
        {
            var bytes = new byte[units.Length * 2];
            for (var index = 0; index < units.Length; index++)
            {
                BinaryPrimitives.WriteUInt16LittleEndian(bytes.AsSpan(2 * index, 2), (ushort)units[index]);
            }
            input.Value = bytes;
            var expected = new string(units.Select(unit => (char)unit).Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant).ToArray());
            var value = await command.ExecuteScalarAsync();
            Assert.AreEqual(expected, value is byte[] key ? Encoding.Unicode.GetString(key) : "", $"Chunk starts at U+{units[0]:X4}");
        }
    }
}
