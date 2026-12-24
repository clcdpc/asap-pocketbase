using System.Buffers.Binary;
using System.Data;
using System.Data.Common;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Threading.Channels;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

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

            const string recentPath = "/api/asap/staff/title-requests/recent";
            var recentIds = $"ids={suggestions[0].Id}&ids={closed[0].Id}&ids={other.Id}&ids={long.MaxValue}";
            var ownTitles = new[] { new RecentTitleRequest($"{suggestions[0].Id}", suggestions[0].Title), new RecentTitleRequest($"{closed[0].Id}", closed[0].Title) };
            using var authorizedRecent = await super.GetAsync($"{recentPath}?scope=all&{recentIds}");
            Assert.AreEqual(HttpStatusCode.OK, authorizedRecent.StatusCode, await authorizedRecent.Content.ReadAsStringAsync());
            Assert.IsTrue(authorizedRecent.Headers.CacheControl?.NoStore);
            CollectionAssert.AreEquivalent(ownTitles.Append(new RecentTitleRequest($"{other.Id}", other.Title)).ToArray(),
                (await authorizedRecent.Content.ReadFromJsonAsync<RecentTitleRequest[]>())!);
            using var forgedRecent = await staff.GetAsync($"{recentPath}?scope={foreign}&{recentIds}");
            Assert.AreEqual(HttpStatusCode.OK, forgedRecent.StatusCode);
            CollectionAssert.AreEquivalent(ownTitles, (await forgedRecent.Content.ReadFromJsonAsync<RecentTitleRequest[]>())!);
            using var selectedRecent = await super.GetAsync($"{recentPath}?scope={foreign}&{recentIds}");
            Assert.AreEqual(HttpStatusCode.OK, selectedRecent.StatusCode);
            CollectionAssert.AreEqual(new[] { new RecentTitleRequest($"{other.Id}", other.Title) },
                (await selectedRecent.Content.ReadFromJsonAsync<RecentTitleRequest[]>())!);
            var staffAccount = setup.StaffUsers.Where(item => item.Id == localActor.Id);
            await staffAccount.ExecuteUpdateAsync(set => set.SetProperty(item => item.OrganizationId, foreign));
            try
            {
                Assert.HasCount(0, await service.GetRecentAsync(localActor, LibraryScope.All, [suggestions[0].Id], CancellationToken.None),
                    "A request carrying pre-transfer identity evidence cannot read the former library's summary.");
                using var moved = await staff.GetAsync($"{recentPath}?scope=all&{recentIds}");
                Assert.AreEqual(HttpStatusCode.OK, moved.StatusCode);
                CollectionAssert.AreEqual(new[] { new RecentTitleRequest($"{other.Id}", other.Title) },
                    (await moved.Content.ReadFromJsonAsync<RecentTitleRequest[]>())!);
            }
            finally
            {
                await staffAccount.ExecuteUpdateAsync(set => set.SetProperty(item => item.OrganizationId, local));
            }
            foreach (var invalidIds in new[] { "ids=0", "ids=9223372036854775808", string.Join('&', Enumerable.Repeat($"ids={row.Id}", 9)) })
            {
                using var invalidRecent = await super.GetAsync($"{recentPath}?{invalidIds}");
                Assert.AreEqual(HttpStatusCode.BadRequest, invalidRecent.StatusCode);
            }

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
            using var deletedRecent = await staff.GetAsync($"{recentPath}?ids={lastId}");
            Assert.AreEqual(HttpStatusCode.OK, deletedRecent.StatusCode);
            Assert.HasCount(0, (await deletedRecent.Content.ReadFromJsonAsync<RecentTitleRequest[]>())!);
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
    public async Task TitleQueueCancelledReadsReleaseSqlAndLeaveOverlappingStaffReadsHealthy()
    {
        const string path = "/api/asap/staff/title-requests/queue";
        await using var fixture = await SeedPolarisQueueAsync();
        await using (var setup = await fixture.Contexts.CreateDbContextAsync(TestContext.CancellationToken))
        {
            setup.AdditionalCopyRequests.Add(new AdditionalCopyRequest
            {
                SourceTitleRequestId = fixture.Source.Id, LibraryOrganizationId = 2, BibId = 9001,
                Title = "Canceled list read", Status = "open", CreatedUtc = DateTime.UtcNow, UpdatedUtc = DateTime.UtcNow
            });
            await setup.SaveChangesAsync(TestContext.CancellationToken);
        }
        await using var scoped = CreateCancellationHost(out var probe);
        using var staff = await PolarisQueueClientAsync(fixture.Actor, scoped);
        using var administrator = await PolarisQueueClientAsync(await ReadConfiguredSuperAdminAsync(), scoped);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(TestContext.CancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(35));
        await using var observer = new SqlConnection(databaseConnectionString);
        await observer.OpenAsync(deadline.Token);
        foreach (var (boundary, search, newestStage) in new[]
        {
            ("research", fixture.Source.Title, RequestStatus.Suggestion),
            ("copies", fixture.Source.Title, RequestStatus.Suggestion),
            ("counts", fixture.Source.Title, RequestStatus.Suggestion),
            ("readiness", fixture.Source.Title, RequestStatus.Closed),
            ("staff", fixture.Source.Author!, RequestStatus.OutstandingPurchase),
            ("page", fixture.Source.Title, RequestStatus.Closed),
            ("page", fixture.Source.Author!, RequestStatus.OutstandingPurchase),
            ("page", fixture.Source.Barcode, RequestStatus.Suggestion),
            ("catalog", fixture.Source.Title, RequestStatus.Suggestion),
            ("preview-staff", fixture.Source.Title, RequestStatus.Suggestion),
            ("preview-settings", fixture.Source.Title, RequestStatus.Suggestion)
        })
        {
            using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token);
            var (route, payload) = boundary switch
            {
                "research" => ("/api/asap/staff/research-configuration?libraryOrgId=2", null),
                "copies" => ("/api/asap/staff/additional-copies?scope=2&status=open", null),
                "counts" => ("/api/asap/staff/additional-copies/counts?scope=2", null),
                "catalog" => ("/api/asap/staff/bib-lookup", JsonContent.Create(new { requestId = $"{fixture.Source.Id}", bibId = 9001, mode = "bib" })),
                "preview-staff" or "preview-settings" => (PreviewEndpoint, JsonContent.Create(new
                {
                    templateKey = "staff_title_assignment", subject = "Example", body = "{{researchLinks}}", orgId = "2", completeExample = true
                })),
                _ => (path, JsonContent.Create(new TitleQueueQuery(Search: search)))
            };
            using var request = new HttpRequestMessage(payload is null ? HttpMethod.Get : HttpMethod.Post, route) { Content = payload };
            request.Headers.Add(QueueCancellationProbe.Header, boundary);
            // Bound the whole observation from before dispatch, well below the injected 20-second delay.
            using var release = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token);
            release.CancelAfter(TimeSpan.FromSeconds(10));
            var pending = (route == PreviewEndpoint ? administrator : staff).SendAsync(request, cancellation.Token);
            var read = await probe.Waiting.Reader.ReadAsync(release.Token);
            var transaction = await read.ConfirmWaitAsync(observer, release.Token);

            var overlapping = staff.PostAsJsonAsync(path, new TitleQueueQuery(Status: newestStage, Search: fixture.Source.Barcode), deadline.Token);
            await cancellation.CancelAsync();
            await Assert.ThrowsAsync<OperationCanceledException>(() => pending);
            var completed = await probe.Completed.Reader.ReadAsync(release.Token);
            TestContext.WriteLine($"{boundary} session {read.Session}, transaction {transaction}, aborted={completed.Aborted}, started={completed.Started}, status={completed.Status}.");
            Assert.IsNull(completed.Error, boundary);
            Assert.IsTrue(completed.Aborted, boundary);
            Assert.IsFalse(completed.Started, boundary);
            Assert.AreEqual(StatusCodes.Status499ClientClosedRequest, completed.Status, boundary);
            Assert.IsTrue(await read.ReleasedAsync(observer, transaction, release.Token), boundary);
            release.Token.ThrowIfCancellationRequested();

            using var next = await overlapping;
            Assert.AreEqual(HttpStatusCode.OK, next.StatusCode, await next.Content.ReadAsStringAsync(deadline.Token));
            if (payload is null)
            {
                using var retry = await staff.GetAsync(route, deadline.Token);
                Assert.AreEqual(HttpStatusCode.OK, retry.StatusCode, await retry.Content.ReadAsStringAsync(deadline.Token));
            }
            Assert.AreEqual(newestStage, (await next.Content.ReadFromJsonAsync<TitleQueueResult>(deadline.Token))!.Status);
            using var detail = await staff.GetAsync($"/api/asap/staff/title-requests/{fixture.Source.Id}", deadline.Token);
            Assert.AreEqual(HttpStatusCode.OK, detail.StatusCode, await detail.Content.ReadAsStringAsync(deadline.Token));
            Assert.AreEqual(fixture.Source.Title, (await detail.Content.ReadFromJsonAsync<TitleRequestDto>(deadline.Token))!.Title);
        }

        using var refreshed = await staff.PostAsJsonAsync(path, new TitleQueueQuery(Search: fixture.Source.Barcode), deadline.Token);
        Assert.AreEqual(HttpStatusCode.OK, refreshed.StatusCode, await refreshed.Content.ReadAsStringAsync(deadline.Token));
        Assert.AreEqual($"{fixture.Source.Id}", (await refreshed.Content.ReadFromJsonAsync<TitleQueueResult>(deadline.Token))!.Items.Single().Id);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public async Task CancelledReadReleaseDistinguishesPooledSessionReuse(bool transactional)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(TestContext.CancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(10));
        var token = deadline.Token;
        await using var observer = new SqlConnection(databaseConnectionString);
        await observer.OpenAsync(token);
        var pool = new SqlConnectionStringBuilder(databaseConnectionString)
        {
            ApplicationName = nameof(CancelledReadReleaseDistinguishesPooledSessionReuse),
            MaxPoolSize = 1
        }.ConnectionString;
        DelayedRead read;
        long original;
        await using (var first = new SqlConnection(pool))
        {
            await first.OpenAsync(token);
            read = new DelayedRead(first.ServerProcessId, transactional);
            await using var transaction = transactional ? (SqlTransaction)await first.BeginTransactionAsync(token) : null;
            await using var command = new SqlCommand(read.Delay + "SELECT 1;", first, transaction);
            var pending = command.ExecuteScalarAsync(token);
            original = await read.ConfirmWaitAsync(observer, token);
            Assert.IsFalse(await read.ReleasedAsync(observer, original, token), "The command is still waiting.");
            command.Cancel();
            var cancelled = await Assert.ThrowsExactlyAsync<SqlException>(() => pending);
            Assert.AreEqual(0, cancelled.Number);
            if (transaction is not null)
            {
                Assert.IsFalse(await read.ReleasedAsync(observer, original, token), "The original transaction is still open.");
                await transaction.RollbackAsync(token);
            }
        }

        await using var second = new SqlConnection(pool);
        await second.OpenAsync(token);
        Assert.AreEqual(read.Session, second.ServerProcessId);
        await using var replacement = await second.BeginTransactionAsync(token);
        await using var active = new SqlCommand("""
            SELECT transaction_id FROM sys.dm_tran_session_transactions WHERE session_id = @session AND is_user_transaction = 1;
            """, observer);
        active.Parameters.AddWithValue("@session", read.Session);
        var current = (long)(await active.ExecuteScalarAsync(token))!;
        Assert.AreNotEqual(original, current);
        TestContext.WriteLine($"Reused session {read.Session}, original {original}, replacement {current}.");
        Assert.IsTrue(await read.ReleasedAsync(observer, original, token));
        await replacement.RollbackAsync(token);
    }

    private sealed record DelayedRead(int Session, bool Transactional)
    {
        // Session and request IDs can both be reused. Tag just this execution.
        private readonly string marker = Guid.NewGuid().ToString("N");
        public string Delay => $"/* {marker} */ WAITFOR DELAY '00:00:20';\n";

        public async Task<long> ConfirmWaitAsync(SqlConnection observer, CancellationToken token)
        {
            await using var waiting = new SqlCommand("""
                SELECT COALESCE(t.transaction_id, 0) FROM sys.dm_exec_requests r
                CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) s
                LEFT JOIN sys.dm_tran_session_transactions t ON t.session_id = r.session_id AND t.is_user_transaction = 1
                WHERE r.session_id = @session AND r.wait_type = 'WAITFOR' AND CHARINDEX(@marker, s.text) > 0;
                """, observer);
            waiting.Parameters.AddWithValue("@session", Session);
            waiting.Parameters.AddWithValue("@marker", marker);
            while (true)
            {
                if (await waiting.ExecuteScalarAsync(token) is long transaction)
                {
                    Assert.AreEqual(Transactional, transaction > 0, $"Session {Session}, transaction {transaction}");
                    return transaction;
                }
                await Task.Delay(15, token);
            }
        }

        public async Task<bool> ReleasedAsync(SqlConnection observer, long transaction, CancellationToken token)
        {
            await using var active = new SqlCommand("""
                SELECT 1 FROM sys.dm_exec_requests r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) s
                WHERE r.session_id = @session AND CHARINDEX(@marker, s.text) > 0
                UNION ALL
                SELECT 1 FROM sys.dm_tran_active_transactions WHERE transaction_id = @transaction;
                """, observer);
            active.Parameters.AddWithValue("@session", Session);
            active.Parameters.AddWithValue("@marker", marker);
            active.Parameters.AddWithValue("@transaction", transaction);
            return await active.ExecuteScalarAsync(token) is null;
        }
    }

    private WebApplicationFactory<Program> CreateCancellationHost(out QueueCancellationProbe probe)
    {
        var accessor = new HttpContextAccessor();
        var interceptor = new QueueCancellationProbe(accessor);
        var scoped = factory!.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IHttpContextAccessor>();
            services.AddSingleton<IHttpContextAccessor>(accessor);
            services.AddSingleton<IStartupFilter>(interceptor);
            services.AddDbContextFactory<AsapDbContext>(options => options.AddInterceptors(interceptor));
        }));
        scoped.UseKestrel(options => options.Listen(IPAddress.Loopback, 0));
        probe = interceptor;
        return scoped;
    }

    private sealed class QueueCancellationProbe(IHttpContextAccessor accessor) : DbCommandInterceptor, IStartupFilter
    {
        public const string Header = "X-ASAP-Test-Queue-Cancel";
        public Channel<DelayedRead> Waiting { get; } = Channel.CreateUnbounded<DelayedRead>();
        public Channel<(int Status, bool Aborted, bool Started, Exception? Error)> Completed { get; } =
            Channel.CreateUnbounded<(int, bool, bool, Exception?)>();

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command,
            CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
        {
            var boundary = accessor.HttpContext?.Request.Headers[Header].ToString();
            var selected = boundary switch
            {
                "history" => command.Transaction?.IsolationLevel == IsolationLevel.Serializable &&
                    command.CommandText.Contains("FROM [asap].[Organization]", StringComparison.Ordinal) &&
                    command.CommandText.Contains("EXISTS", StringComparison.Ordinal) &&
                    !command.CommandText.Contains("[asap].[EmailOutbox]", StringComparison.Ordinal),
                "research" => command.CommandText.Contains("FROM [asap].[Organization]", StringComparison.Ordinal) &&
                    command.CommandText.Contains("EXISTS", StringComparison.Ordinal),
                "copies" => command.CommandText.Contains("FROM [asap].[WorkflowSettings]", StringComparison.Ordinal),
                "counts" => command.CommandText.Contains("FROM [asap].[AdditionalCopyRequest]", StringComparison.Ordinal) &&
                    command.CommandText.Contains("COUNT(*)", StringComparison.Ordinal) &&
                    command.CommandText.Contains("GROUP BY", StringComparison.Ordinal),
                "readiness" => command.CommandText.Contains("[asap].[SchemaVersion]", StringComparison.Ordinal),
                "staff" or "catalog" or "preview-staff" => command.CommandText.Contains("[asap].[StaffUser]", StringComparison.Ordinal),
                "preview-settings" => command.CommandText.Contains("[asap].[SystemSettings]", StringComparison.Ordinal),
                "page" => command.Transaction?.IsolationLevel == IsolationLevel.Snapshot && command.CommandText.Contains("OFFSET", StringComparison.Ordinal),
                _ => false
            };
            if (selected)
            {
                var read = new DelayedRead(((SqlConnection)command.Connection!).ServerProcessId, command.Transaction is not null);
                command.CommandText = read.Delay + command.CommandText;
                Waiting.Writer.TryWrite(read);
            }
            return ValueTask.FromResult(result);
        }

        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use(async (context, invoke) =>
            {
                Exception? failure = null;
                try
                {
                    await invoke(context);
                }
                catch (Exception error)
                {
                    failure = error;
                    throw;
                }
                finally
                {
                    if (context.Request.Headers.ContainsKey(Header))
                    {
                        Completed.Writer.TryWrite((context.Response.StatusCode, context.RequestAborted.IsCancellationRequested,
                            context.Response.HasStarted, failure));
                    }
                }
            });
            next(app);
        };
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
