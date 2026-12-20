using Asap.Web.Features.Staff;
using Asap.Web.Features.Patron;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    public async Task StaffPurchaseAndAlreadyOwnJournalPatronEmailOnlyForApplicableOutcomes()
    {
        const int libraryId = 99080;
        var actor = await ReadConfiguredSuperAdminAsync();
        var patronProvider = new ActionPatronEmailProvider();
        using var scoped = factory!.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IPatronProvider>();
            services.AddSingleton<IPatronProvider>(patronProvider);
        }));
        await using var scope = scoped.Services.CreateAsyncScope();
        scope.ServiceProvider.GetRequiredService<DeterministicTestingPatronProvider>()
            .SetBib(9001, libraryId, new BibValidationResult(true, "Declared action-email BIB"));
        var contexts = scope.ServiceProvider.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var seed = await contexts.CreateDbContextAsync();
        var formatId = await seed.MaterialFormats.Where(item => item.Code == "book")
            .Select(item => item.Id).FirstAsync();
        seed.Organizations.Add(new Organization
        {
            Id = libraryId, DisplayName = "Action email test library", Abbreviation = "AET",
            OrganizationCodeId = 2, ParentOrganizationId = 1, IsActive = true
        });
        await seed.SaveChangesAsync();
        seed.EmailSettings.Add(new EmailSettings
        {
            OrganizationId = libraryId, FromAddress = "library@example.org", FromName = "Library"
        });
        await seed.SaveChangesAsync();

        try
        {

        var sources = await seed.EmailTemplates.Where(item => item.OrganizationId == 1)
            .ToDictionaryAsync(item => item.TemplateKey, item => item.Id);
        const string common = "{{libraryName}} #{{requestId}} {{submissionDate}} {{patronPortalUrl}}";
        const string preference = "{{autoHold}} {{preferredPickupLocation}} {{maskedBarcode}}";
        seed.EmailTemplates.AddRange(
            new EmailTemplate
            {
                OrganizationId = libraryId, TemplateKey = "purchase_approved",
                SourceTemplateId = sources["purchase_approved"],
                SubjectTemplate = "Library purchase: {{title}} " + common + " " + preference,
                BodyTemplate = "Hello {{firstName}}, {{title}} approved\n" + common + "\n" + preference
            },
            new EmailTemplate
            {
                OrganizationId = libraryId, TemplateKey = "already_owned_pending",
                SourceTemplateId = sources["already_owned_pending"],
                SubjectTemplate = "Pending {{identifier}}", BodyTemplate = "  Pending: {{identifier}}\r\n" + common + "  "
            },
            new EmailTemplate
            {
                OrganizationId = libraryId, TemplateKey = "already_owned_closed",
                SourceTemplateId = sources["already_owned_closed"],
                SubjectTemplate = "Library owns: {{title}} {{identifier}}", BodyTemplate = "Hello {{firstName}}, {{title}} exists\n" + common
            });

        TitleRequest Request(string title, int? bib, bool autoHold, string? email = "patron@example.org")
        {
            var barcode = $"2{Guid.NewGuid():N}"[..14];
            var patronId = libraryId * 100 + patronProvider.PatronIds.Count + 1;
            patronProvider.PatronIds.Add(barcode, patronId);
            return new TitleRequest
            {
                LibraryOrganizationId = libraryId,
                Barcode = barcode,
                PatronIdSnapshot = patronId,
                Email = email,
                NameFirst = "Pat",
                Title = title,
                Identifier = "012345678X",
                PreferredPickupBranchName = "Preference <A>",
                MaterialFormatId = formatId,
                Status = "suggestion",
                BibId = bib,
                BibIdStaffVerified = bib is not null,
                AutoHold = autoHold,
                CreatedUtc = new DateTime(2025, 5, 2, 1, 30, 0, DateTimeKind.Utc),
                UpdatedUtc = timeProvider!.GetUtcNow().UtcDateTime
            };
        }
        var purchase = Request("Purchase title", null, true);
        var purchaseWithBib = Request("Pending title", 9001, true);
        var alreadyOwned = Request("Owned title", 9001, true);
        var pending = Request("Pending owned title", 9001, true);
        var missingRecipient = Request("Owned without email", 9001, false, null);
        var unavailableRecipient = Request("Owned refresh unavailable", 9001, false);
        var rejected = Request("Rejected title", null, true);
        var rejectedUnavailable = Request("Rejected refresh unavailable", null, true);
        var cancelledPurchase = Request("Cancelled purchase", null, true);
        patronProvider.MissingEmailBarcode = missingRecipient.Barcode;
        patronProvider.UnavailableBarcode = unavailableRecipient.Barcode;
        patronProvider.UnavailableBarcodes.Add(rejectedUnavailable.Barcode);
        seed.TitleRequests.AddRange(purchase, purchaseWithBib, alreadyOwned, pending, missingRecipient,
            unavailableRecipient, rejected, rejectedUnavailable, cancelledPurchase);
        await seed.SaveChangesAsync();

        var mutations = scope.ServiceProvider.GetRequiredService<TitleRequestMutationService>();
        var purchaseResult = await mutations.ActionAsync(actor, purchase.Id,
            new TitleRequestActionInput
            {
                Version = Convert.ToBase64String(purchase.RowVersion), Action = "purchase"
            }.ToCommand(), CancellationToken.None);
        Assert.AreEqual("updated", purchaseResult.Code);
        Assert.AreEqual("not_requested", purchaseResult.NotificationStatus);
        Assert.AreEqual("queued", purchaseResult.PatronNotificationStatus);
        Assert.AreEqual("updated", (await mutations.ActionAsync(actor, purchaseWithBib.Id,
            new TitleRequestActionInput
            {
                Version = Convert.ToBase64String(purchaseWithBib.RowVersion), Action = "purchase"
            }.ToCommand(), CancellationToken.None)).Code);
        Assert.AreEqual("updated", (await mutations.ActionAsync(actor, alreadyOwned.Id,
            new TitleRequestActionInput
            {
                Version = Convert.ToBase64String(alreadyOwned.RowVersion), Action = "alreadyOwn",
                Autohold = System.Text.Json.JsonSerializer.SerializeToElement(false)
            }.ToCommand(), CancellationToken.None)).Code);
        Assert.AreEqual("updated", (await mutations.ActionAsync(actor, pending.Id,
            new TitleRequestActionInput
            {
                Version = Convert.ToBase64String(pending.RowVersion), Action = "alreadyOwn"
            }.ToCommand(), CancellationToken.None)).Code);
        Assert.AreEqual("updated", (await mutations.ActionAsync(actor, missingRecipient.Id,
            new TitleRequestActionInput
            {
                Version = Convert.ToBase64String(missingRecipient.RowVersion), Action = "alreadyOwn"
            }.ToCommand(), CancellationToken.None)).Code);
        Assert.AreEqual("updated", (await mutations.ActionAsync(actor, unavailableRecipient.Id,
            new TitleRequestActionInput
            {
                Version = Convert.ToBase64String(unavailableRecipient.RowVersion), Action = "alreadyOwn"
            }.ToCommand(), CancellationToken.None)).Code);
        Assert.AreEqual("updated", (await mutations.ActionAsync(actor, rejected.Id,
            new TitleRequestActionInput
            {
                Version = Convert.ToBase64String(rejected.RowVersion), Action = "reject"
            }.ToCommand(), CancellationToken.None)).Code);
        Assert.AreEqual("updated", (await mutations.ActionAsync(actor, rejectedUnavailable.Id,
            new TitleRequestActionInput
            {
                Version = Convert.ToBase64String(rejectedUnavailable.RowVersion), Action = "reject"
            }.ToCommand(), CancellationToken.None)).Code);
        using var cancellation = new CancellationTokenSource();
        patronProvider.BeforeRefresh = _ => cancellation.Cancel();
        patronProvider.AfterRefreshFailure = new PolarisOperationalException(
            "polaris_patron_refresh_failed", "Patron lookup failed after caller cancellation.");
        await Assert.ThrowsAsync<OperationCanceledException>(async () =>
            await mutations.ActionAsync(actor, cancelledPurchase.Id,
                new TitleRequestActionInput
                {
                    Version = Convert.ToBase64String(cancelledPurchase.RowVersion), Action = "purchase"
                }.ToCommand(), cancellation.Token));
        patronProvider.BeforeRefresh = null;
        patronProvider.AfterRefreshFailure = null;

        await using var verify = await contexts.CreateDbContextAsync();
        var approved = await verify.EmailOutbox.AsNoTracking().SingleAsync(item =>
            item.BusinessKey != null && item.BusinessKey.StartsWith($"staff-patron-action:purchase_approved:{purchase.Id}:"));
        Assert.AreEqual("business_event", approved.DeliveryClass);
        Assert.AreEqual("pending", approved.Status);
        await AssertRequestMailEvidenceAsync(approved, purchase.Id, "purchase_approved");
        CollectionAssert.Contains(purchaseResult.DispatchOutboxIds!.ToArray(), approved.Id);
        Assert.AreEqual("current-patron@example.org", approved.ToAddress);
        const string portal = "https://trusted.example.org/patron/?libraryOrgId=99080";
        static string Reference(long id, bool html = false) => $"Action email test library #{id} May 1, 2025 " +
            (html ? $"<a href=\"{portal}\">{portal}</a>" : portal);
        var card = purchase.Barcode[^4..];
        Assert.AreEqual($"Library purchase: Purchase title {Reference(purchase.Id)} Yes Preference <A> ••••{card}", approved.Subject);
        Assert.AreEqual($"Hello Current, Purchase title approved\n{Reference(purchase.Id)}\nYes Preference <A> ••••{card}", approved.BodyText);
        Assert.AreEqual($"Hello Current, Purchase title approved<br>{Reference(purchase.Id, true)}<br>Yes Preference &lt;A&gt; &#x2022;&#x2022;&#x2022;&#x2022;{card}", approved.BodyHtml);
        Assert.AreEqual("outstanding_purchase", (await verify.TitleRequests.AsNoTracking()
            .SingleAsync(item => item.Id == purchase.Id)).Status);
        Assert.AreEqual("pending_hold", (await verify.TitleRequests.AsNoTracking()
            .SingleAsync(item => item.Id == purchaseWithBib.Id)).Status);
        Assert.IsFalse(await verify.EmailOutbox.AnyAsync(item => item.TitleRequestId == purchaseWithBib.Id &&
            item.MessageKind == "hold_placed"));
        Assert.IsFalse(await verify.EmailOutbox.AnyAsync(item => item.BusinessKey != null &&
            item.BusinessKey.StartsWith($"staff-patron-action:purchase_approved:{purchaseWithBib.Id}:")));
        var owned = await verify.EmailOutbox.AsNoTracking().SingleAsync(item =>
            item.BusinessKey != null && item.BusinessKey.StartsWith($"staff-patron-action:already_owned:{alreadyOwned.Id}:"));
        Assert.AreEqual("Library owns: Owned title 012345678X", owned.Subject);
        Assert.AreEqual("Hello Current, Owned title exists\n" + Reference(alreadyOwned.Id), owned.BodyText);
        Assert.AreEqual("Hello Current, Owned title exists<br>" + Reference(alreadyOwned.Id, true), owned.BodyHtml);
        Assert.AreEqual("current-patron@example.org", owned.ToAddress);
        await AssertRequestMailEvidenceAsync(owned, alreadyOwned.Id, "already_owned");
        Assert.AreEqual("closed", (await verify.TitleRequests.AsNoTracking()
            .SingleAsync(item => item.Id == alreadyOwned.Id)).Status);
        var holding = await verify.EmailOutbox.SingleAsync(item => item.TitleRequestId == pending.Id);
        Assert.AreEqual("Pending 012345678X", holding.Subject);
        Assert.AreEqual("  Pending: 012345678X\n" + Reference(pending.Id) + "  ", holding.BodyText);
        Assert.AreEqual("  Pending: 012345678X<br>" + Reference(pending.Id, true) + "  ", holding.BodyHtml);
        Assert.AreEqual("current-patron@example.org", holding.ToAddress);
        await AssertRequestMailEvidenceAsync(holding, pending.Id, "already_owned");
        var suppressed = await verify.EmailOutbox.AsNoTracking().SingleAsync(item =>
            item.BusinessKey != null && item.BusinessKey.StartsWith($"staff-patron-action:already_owned:{missingRecipient.Id}:"));
        Assert.AreEqual("suppressed", suppressed.Status);
        Assert.AreEqual("recipient_invalid", suppressed.SuppressionReason);
        await AssertRequestMailEvidenceAsync(suppressed, missingRecipient.Id, "already_owned");
        var unavailable = await verify.EmailOutbox.AsNoTracking().SingleAsync(item =>
            item.BusinessKey != null && item.BusinessKey.StartsWith($"staff-patron-action:already_owned:{unavailableRecipient.Id}:"));
        Assert.AreEqual("suppressed", unavailable.Status);
        Assert.AreEqual("patron_refresh_unavailable", unavailable.SuppressionReason);
        Assert.IsNull(unavailable.ToAddress);
        var rejection = await verify.EmailOutbox.AsNoTracking().SingleAsync(item =>
            item.BusinessKey != null && item.BusinessKey.StartsWith($"rejection:{rejected.Id}:"));
        Assert.AreEqual("current-patron@example.org", rejection.ToAddress);
        await AssertRequestMailEvidenceAsync(rejection, rejected.Id, "rejection");
        var suppressedRejection = await verify.EmailOutbox.AsNoTracking().SingleAsync(item =>
            item.BusinessKey != null && item.BusinessKey.StartsWith($"rejection:{rejectedUnavailable.Id}:"));
        Assert.AreEqual("suppressed", suppressedRejection.Status);
        Assert.AreEqual("patron_refresh_unavailable", suppressedRejection.SuppressionReason);
        Assert.IsNull(suppressedRejection.ToAddress);
        await AssertRequestMailEvidenceAsync(suppressedRejection, rejectedUnavailable.Id, "rejection");
        Assert.AreEqual("suggestion", (await verify.TitleRequests.AsNoTracking()
            .SingleAsync(item => item.Id == cancelledPurchase.Id)).Status);
        Assert.IsFalse(await verify.EmailOutbox.AnyAsync(item => item.BusinessKey != null &&
            item.BusinessKey.Contains($":{cancelledPurchase.Id}:")));
        }
        finally
        {
            await using var cleanup = await contexts.CreateDbContextAsync();
            await DeleteOwnedEmailFixtureAsync(cleanup, cleanup.EmailOutbox.Where(item => item.OrganizationId == libraryId));
            var requestIds = await cleanup.TitleRequests.Where(item => item.LibraryOrganizationId == libraryId)
                .Select(item => item.Id).ToArrayAsync();
            await cleanup.TitleRequestWorkflowTags.Where(item => requestIds.Contains(item.TitleRequestId))
                .ExecuteDeleteAsync();
            await cleanup.TitleRequestEvents.Where(item => requestIds.Contains(item.TitleRequestId))
                .ExecuteDeleteAsync();
            await cleanup.TitleRequests.Where(item => item.LibraryOrganizationId == libraryId).ExecuteDeleteAsync();
            await cleanup.EmailTemplates.Where(item => item.OrganizationId == libraryId).ExecuteDeleteAsync();
            await cleanup.EmailSettings.Where(item => item.OrganizationId == libraryId).ExecuteDeleteAsync();
            await cleanup.Organizations.Where(item => item.Id == libraryId).ExecuteDeleteAsync();
        }
    }

    private sealed class ActionPatronEmailProvider : IPatronProvider
    {
        public Dictionary<string, int> PatronIds { get; } = new(StringComparer.Ordinal);
        public string? MissingEmailBarcode { get; set; }
        public string? UnavailableBarcode { get; set; }
        public HashSet<string> UnavailableBarcodes { get; } = [];
        public Action<CancellationToken>? BeforeRefresh { get; set; }
        public Exception? AfterRefreshFailure { get; set; }

        public Task<PatronSnapshot> RefreshAsync(string barcode, int organizationId, CancellationToken cancellationToken)
        {
            BeforeRefresh?.Invoke(cancellationToken);
            if (AfterRefreshFailure is { } failure)
            {
                throw failure;
            }
            cancellationToken.ThrowIfCancellationRequested();
            if (barcode == UnavailableBarcode || UnavailableBarcodes.Contains(barcode))
            {
                throw new PolarisOperationalException("polaris_patron_refresh_failed", "Patron lookup unavailable.");
            }
            return Task.FromResult(new PatronSnapshot(PatronIds[barcode], barcode,
                barcode == MissingEmailBarcode ? null : "current-patron@example.org",
                "Current", "Patron", 1, "Adult", 101, 2, "Test Library", 101));
        }

        public Task<PatronSnapshot> AuthenticateAsync(string barcode, string pin,
            CancellationToken cancellationToken) => RefreshAsync(barcode, 2, cancellationToken);

        public Task<IReadOnlyList<PickupBranch>> GetPickupBranchesAsync(PatronSnapshot patron,
            int organizationId, CancellationToken cancellationToken) => throw new NotSupportedException();

        public Task UpdatePreferredPickupBranchAsync(string barcode, int pickupBranchId,
            int organizationId, CancellationToken cancellationToken) => throw new NotSupportedException();

        public Task<IdentifierLookupResult> LookupIdentifierAsync(string identifier,
            int organizationId, CancellationToken cancellationToken) => throw new NotSupportedException();
    }
}
