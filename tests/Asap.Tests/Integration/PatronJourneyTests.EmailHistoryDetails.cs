using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    private const string HistoryPath = "/api/asap/staff/email-operations";

    private static async Task<JsonElement> HistoryReadAsync(HttpClient client, string path, string? search = null)
    {
        using var response = search is null
            ? await client.GetAsync(HistoryPath + path)
            : await client.PostAsJsonAsync(HistoryPath + "/search" + path, new { search });
        Assert.AreEqual(HttpStatusCode.OK, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    [TestMethod]
    public async Task EmailHistoryRequestSearchRequiresExplicitSameLibraryCopySourcesAndNeverRelinksTypedMail()
    {
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, actor);
        var source = await SeedBibOwnershipRequestAsync($"history-copy-{Guid.NewGuid():N}", 9001, true);
        var now = timeProvider!.GetUtcNow().UtcDateTime;
        await using var context = await ActivityContexts().CreateDbContextAsync();
        var copies = new[] { (Library: 2, Source: (long?)source.Id), (Library: 2, Source: (long?)null), (Library: 1, Source: (long?)source.Id) }
            .Select(item => new AdditionalCopyRequest { SourceTitleRequestId = item.Source, LibraryOrganizationId = item.Library,
                BibId = 9001, Title = "History copy", Status = "open", CreatedUtc = now, UpdatedUtc = now }).ToArray();
        context.AdditionalCopyRequests.AddRange(copies);
        await context.SaveChangesAsync();
        var notices = copies.Select(copy => LegacyActivityMail($"additional-copy-reminder:{copy.Id}", now)).ToList();
        notices.Add(LegacyActivityMail($"additional-copy-assignment:{copies[0].Id}:0000000000000001:1", now));
        notices.Add(LegacyActivityMail($"additional-copy-reminder:{copies[0].Id}:extra", now));
        var detached = LegacyActivityMail($"rejection:{source.Id}:0000000000000001", now);
        detached.MessageKind = "rejection";
        notices.Add(detached);
        try
        {
            context.EmailOutbox.AddRange(notices);
            await context.SaveChangesAsync();
            var page = await HistoryReadAsync(client, "?scope=all&pageSize=1&page=2", $"#{source.Id}");
            Assert.AreEqual(2L, page.GetProperty("count").GetInt64());
            Assert.AreEqual(notices[0].Id.ToString(), page.GetProperty("items")[0].GetProperty("id").GetString());
            foreach (var notice in notices)
            {
                var data = await HistoryReadAsync(client, $"/{notice.Id}/detail?scope=2");
                var operation = data.GetProperty("operation");
                Assert.AreEqual(notice == notices[0] || notice == notices[3] ? source.Id.ToString() : null,
                    operation.GetProperty("requestId").GetString());
                if (notice != detached)
                {
                    Assert.IsTrue(operation.GetProperty("recipientRestricted").GetBoolean());
                    Assert.IsNull(data.GetProperty("preview").GetString());
                }
            }
            copies[0].SourceTitleRequestId = null;
            await context.SaveChangesAsync();
            page = await HistoryReadAsync(client, "?scope=all", $"#{source.Id}");
            Assert.AreEqual(0L, page.GetProperty("count").GetInt64());
        }
        finally
        {
            var ids = notices.Select(notice => notice.Id).ToArray();
            await DeleteOwnedEmailFixtureAsync(context, context.EmailOutbox.Where(item => ids.Contains(item.Id)));
            context.AdditionalCopyRequests.RemoveRange(copies);
            await context.SaveChangesAsync();
            await DeleteRequestAsync(source.Id);
        }
    }

    [TestMethod]
    public async Task EmailHistoryPrivateSearchAndDetailsUseCurrentRecipientAuthorityAndOnlyRetainedEvidence()
    {
        var super = await ReadConfiguredSuperAdminAsync();
        var source = await SeedBibOwnershipRequestAsync($"history-{Guid.NewGuid():N}", null, false);
        var contexts = ActivityContexts();
        await EnsureSlice5IsolatedLibraryAsync(contexts, EmailHistoryOtherLibrary);
        var admin = await CreateCorrectiveStaffAsync(super, StaffRole.Admin, 2);
        var peer = await CreateCorrectiveStaffAsync(super, StaffRole.Staff, 2);
        var actor = await ReadCorrectiveStaffAsync(admin);
        var other = await ReadCorrectiveStaffAsync(peer);
        using var local = await CreateAuthenticatedStaffClientAsync(factory!, actor);
        using var global = await CreateAuthenticatedStaffClientAsync(factory!, super);
        using var ordinary = await CreateAuthenticatedStaffClientAsync(factory!, other);
        await using var context = await contexts.CreateDbContextAsync();
        var now = timeProvider!.GetUtcNow().UtcDateTime;
        var rows = new List<EmailOutbox>();
        EmailOutbox Add(int index, CurrentStaff recipient, string address, string? kind, string? body)
        {
            var row = EmailHistoryRow(2, index, now.AddMinutes(index), recipient);
            row.BusinessKey = $"history:{Guid.NewGuid():N}";
            row.MessageKind = kind;
            row.TitleRequestId = kind is not null ? source.Id : null;
            row.ToAddress = address;
            row.Subject = $"Recorded {address}";
            row.BodyText = body ?? $"Private for {address}";
            row.BodyHtml = $"<a href='https://example.org'>{address}</a>";
            if (row.DeliveryClass == "operational_test")
            {
                row.TestRequestedByStaffUserId = recipient.Id;
            }
            rows.Add(row);
            return row;
        }

        var patron = Add(12, super, "history.patron@example.org", "confirmation",
            $"Automatic hold requested: No\nCard: ••••1234\nVisit the suggestion portal: https://example.org/library/2");
        patron.Subject = $"We received your suggestion • Request #{source.Id}";
        patron.ProviderMessageId = "history-provider";
        patron.LastAttemptUtc = patron.CreatedUtc;
        var staff = Add(13, other, "history.staff@example.org", "purchase_reminder",
            "ISBN/UPC: 0123456789\nView record in LEAP: https://example.org/leap/11\nLibrary catalog: https://example.org/books");
        var weekly = Add(16, other, "history.weekly@example.org", null,
            "Suggestions awaiting review: 9\nAssigned to you: 2\nUnassigned: 0\nView suggestions: https://example.org/staff/");
        weekly.RecipientAddressKind = "weekly_summary_additional";
        var higher = Add(19, super, "history.higher@example.org", "assignment", null);
        var hiddenTest = Add(20, super, "history.test@example.org", null, null);
        var selfTest = Add(23, actor, "history.self@example.org", null, null);
        var suppressed = Add(24, super, "history.suppressed@example.org", "purchase_approved", null);
        suppressed.ToAddress = suppressed.Subject = suppressed.BodyText = suppressed.BodyHtml = null;
        var foreign = Add(27, super, "history.foreign@example.org", "confirmation", null);
        foreign.OrganizationId = EmailHistoryOtherLibrary;
        var legacy = Add(30, super, "history.legacy@example.org", null, null);
        legacy.BusinessKey = $"title-assignment:{source.Id}:0000000000000001:1";
        var oldConfirmation = Add(33, super, "history.old@example.org", null, "Previously recorded");
        oldConfirmation.BusinessKey = $"patron-submission:{source.Id}";
        var inaccessible = Add(36, super, "history.unknown@example.org", null, null);
        inaccessible.BusinessKey = $"patron-submission:{source.Id}:extra";
        var duplicate = Add(39, super, patron.ToAddress!, "confirmation", null);
        var assignment = Add(40, super, "history.assignment@example.org", "automatic_assignment", null);
        assignment.RecipientAddressKind = "automatic_assignment";
        var subscription = Add(43, super, "history.subscription@example.org", "new_patron_request", null);
        subscription.RecipientAddressKind = "new_request";
        try
        {
            context.EmailOutbox.AddRange(rows);
            await context.SaveChangesAsync();
            var delivered = new EmailDeliveryEvent { EmailOutboxId = patron.Id, ProviderMessageId = "other",
                ProviderEventId = Guid.NewGuid().ToString(), EventType = "delivered", ReceivedUtc = now.AddHours(1) };
            context.EmailDeliveryEvents.Add(delivered);
            await context.SaveChangesAsync();
            var page = await HistoryReadAsync(local, "?scope=2&pageSize=1&page=2", "HISTORY.PATRON@example.org");
            Assert.AreEqual(2L, page.GetProperty("count").GetInt64());
            var first = page.GetProperty("items")[0];
            Assert.AreEqual(patron.Id.ToString(), first.GetProperty("id").GetString());
            Assert.AreEqual("Patron confirmation", first.GetProperty("notificationLabel").GetString());
            Assert.AreEqual(patron.ToAddress, first.GetProperty("intendedRecipient").GetString());
            foreach (var field in new[] { "subject", "bodyText", "bodyHtml", "providerMessageId", "businessKey", "lastErrorDetail" })
            {
                Assert.IsFalse(first.TryGetProperty(field, out _), field);
            }
            Assert.IsFalse(page.GetRawText().Contains("portal", StringComparison.Ordinal));
            var byRequest = await HistoryReadAsync(local, "?scope=2&sort=oldest", $"#{source.Id}");
            var expected = new[] { patron, staff, higher, suppressed, legacy, oldConfirmation, duplicate, assignment, subscription };
            CollectionAssert.AreEqual(expected.Select(row => row.Id.ToString()).ToArray(),
                byRequest.GetProperty("items").EnumerateArray().Select(row => row.GetProperty("id").GetString()).ToArray());
            var byNumber = await HistoryReadAsync(local, "?scope=2", source.Id.ToString());
            Assert.IsTrue(expected.All(row => byNumber.GetProperty("items").EnumerateArray()
                .Any(item => item.GetProperty("id").GetString() == row.Id.ToString())));
            foreach (var row in new[] { patron, staff, weekly, selfTest, oldConfirmation })
            {
                var detail = await HistoryReadAsync(local, $"/{row.Id}/detail?scope=2");
                Assert.AreEqual(row.Subject, detail.GetProperty("subject").GetString());
                Assert.AreEqual(row.BodyText, detail.GetProperty("preview").GetString());
                Assert.AreEqual(row.FromName, detail.GetProperty("fromName").GetString());
                Assert.AreEqual(row.FromAddress, detail.GetProperty("fromAddress").GetString());
                Assert.AreEqual(row.ToAddress, detail.GetProperty("operation").GetProperty("intendedRecipient").GetString());
                Assert.IsFalse(detail.GetRawText().Contains("hidden-error-detail", StringComparison.Ordinal));
                Assert.IsFalse(detail.GetRawText().Contains("recipientAuthentication", StringComparison.OrdinalIgnoreCase));
                var search = await HistoryReadAsync(local, "?scope=2", row.ToAddress);
                Assert.AreEqual(row == patron ? 2L : 1L, search.GetProperty("count").GetInt64());
            }
            async Task Restricted(HttpClient client, EmailOutbox row)
            {
                var detail = await HistoryReadAsync(client, $"/{row.Id}/detail?scope=2");
                var operation = detail.GetProperty("operation");
                Assert.IsTrue(operation.GetProperty("recipientRestricted").GetBoolean());
                Assert.IsNull(operation.GetProperty("intendedRecipient").GetString());
                Assert.IsNull(detail.GetProperty("subject").GetString());
                Assert.IsNull(detail.GetProperty("preview").GetString());
                Assert.IsFalse(detail.GetRawText().Contains(row.ToAddress!, StringComparison.Ordinal));
                var list = await HistoryReadAsync(client, $"?scope=2&reference={row.Id}");
                Assert.IsFalse(list.GetRawText().Contains(row.ToAddress!, StringComparison.Ordinal));
                var search = await HistoryReadAsync(client, "?scope=2", row.ToAddress);
                Assert.AreEqual(0L, search.GetProperty("count").GetInt64());
                Assert.AreEqual(0, search.GetProperty("items").GetArrayLength());
            }
            foreach (var row in new[] { higher, hiddenTest, legacy, inaccessible, assignment, subscription })
            {
                await Restricted(local, row);
            }
            await Restricted(global, legacy);
            foreach (var row in new[] { higher, hiddenTest, assignment, subscription })
            {
                var detail = await HistoryReadAsync(global, $"/{row.Id}/detail?scope=all");
                Assert.AreEqual(row.BodyText, detail.GetProperty("preview").GetString());
            }
            var suppression = await HistoryReadAsync(local, $"/{suppressed.Id}/detail?scope=2");
            Assert.IsNull(suppression.GetProperty("operation").GetProperty("intendedRecipient").GetString());
            Assert.AreEqual(suppressed.SuppressedUtc, suppression.GetProperty("suppressedUtc").GetDateTime());
            var invalid = await HistoryReadAsync(global, $"/{foreign.Id}/detail?scope=all");
            Assert.IsNull(invalid.GetProperty("operation").GetProperty("requestId").GetString());
            foreach (var (client, path, responseCode) in new[]
            {
                (local, $"/{foreign.Id}/detail?scope=2", HttpStatusCode.NotFound),
                (local, $"/{foreign.Id}/detail?scope=all", HttpStatusCode.Forbidden),
                (ordinary, $"/{patron.Id}/detail?scope=2", HttpStatusCode.Forbidden),
                (global, $"/0{patron.Id}/detail?scope=2", HttpStatusCode.BadRequest)
            })
            {
                using var response = await client.GetAsync(HistoryPath + path);
                Assert.AreEqual(responseCode, response.StatusCode);
                Assert.IsFalse((await response.Content.ReadAsStringAsync()).Contains("history.", StringComparison.Ordinal));
            }
            using var denied = await local.PostAsJsonAsync(HistoryPath + "/search?scope=all", new { search = foreign.ToAddress });
            Assert.AreEqual(HttpStatusCode.Forbidden, denied.StatusCode);
            Assert.AreEqual(0L, (await HistoryReadAsync(local, "?scope=2", foreign.ToAddress)).GetProperty("count").GetInt64());
            Assert.AreEqual(0L, (await HistoryReadAsync(local, "?scope=2", other.AuthenticationEmail)).GetProperty("count").GetInt64());

            var result = await HistoryReadAsync(local, $"/{patron.Id}/detail?scope=2");
            Assert.IsNull(result.GetProperty("deliveredUtc").GetString(), "A different provider message is not delivery evidence.");
            Assert.AreEqual(patron.ProviderMessageId, result.GetProperty("providerMessageId").GetString());
            Assert.AreEqual(patron.LastAttemptUtc, result.GetProperty("lastAttemptUtc").GetDateTime());
            Assert.IsTrue(result.GetProperty("incompleteHistory").GetBoolean());
            delivered.ProviderMessageId = patron.ProviderMessageId;
            delivered.DeliveryMode = "file";
            await context.SaveChangesAsync(TestContext.CancellationToken);
            result = await HistoryReadAsync(local, $"/{patron.Id}/detail?scope=2");
            Assert.IsNull(result.GetProperty("deliveredUtc").GetString(), "A matching file event cannot confirm live delivery.");
            delivered.DeliveryMode = "postmark";
            delivered.ProviderEventId = "\t";
            await context.SaveChangesAsync(TestContext.CancellationToken);
            result = await HistoryReadAsync(local, $"/{patron.Id}/detail?scope=2");
            Assert.IsNull(result.GetProperty("deliveredUtc").GetString(), "A blank provider event ID is not evidence.");
            delivered.ProviderEventId = Guid.NewGuid().ToString();
            patron.AttemptDeliveryMode = null;
            await context.SaveChangesAsync(TestContext.CancellationToken);
            result = await HistoryReadAsync(local, $"/{patron.Id}/detail?scope=2");
            Assert.AreEqual("unknown", result.GetProperty("operation").GetProperty("deliveryMode").GetString());
            Assert.IsNull(result.GetProperty("deliveredUtc").GetString(), "Delivery requires an explicitly live attempt.");
            patron.AttemptDeliveryMode = "postmark";
            delivered.DeliveryMode = null;
            patron.Subject = patron.BodyText = patron.BodyHtml = null;
            var moved = await context.StaffUsers.SingleAsync(item => item.Id == other.Id);
            moved.OrganizationId = EmailHistoryOtherLibrary;
            await context.SaveChangesAsync();
            await Restricted(local, staff);
            await Restricted(local, weekly);
            result = await HistoryReadAsync(local, $"/{patron.Id}/detail?scope=2");
            Assert.AreEqual(delivered.ReceivedUtc, result.GetProperty("deliveredUtc").GetDateTime());
            Assert.IsNull(result.GetProperty("subject").GetString());
            Assert.IsNull(result.GetProperty("preview").GetString());
            patron.AttemptDeliveryMode = "file";
            await context.SaveChangesAsync();
            result = await HistoryReadAsync(local, $"/{patron.Id}/detail?scope=2");
            Assert.IsNull(result.GetProperty("deliveredUtc").GetString());
            AssertEmailHistoryReadOnly();
        }
        finally
        {
            var ids = rows.Select(row => row.Id).ToArray();
            await DeleteOwnedEmailFixtureAsync(context, context.EmailOutbox.Where(item => ids.Contains(item.Id)));
            await DeleteRequestAsync(source.Id);
            await DeactivateCorrectiveStaffAsync(admin.Id);
            await DeactivateCorrectiveStaffAsync(peer.Id);
        }
    }
}
