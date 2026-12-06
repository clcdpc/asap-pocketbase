using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Configuration;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Jobs;
using Asap.Web.Infrastructure.Security;
using Asap.Web.Infrastructure.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging.Abstractions;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    private static int? ReadNativeBib(JsonElement value) =>
        value.ValueKind == JsonValueKind.Undefined ? null :
            JsonSerializer.Deserialize<int?>(value.GetRawText(), new JsonSerializerOptions
            {
                NumberHandling = System.Text.Json.Serialization.JsonNumberHandling.AllowReadingFromString
            });
    [TestMethod]
    public async Task StaffSelectedBibSurvivesIdentifierReconciliationOutcomesIncludingIssnNoMatch()
    {
        var actor = await GetOwnershipTestActorAsync();
        var mutations = factory!.Services.GetRequiredService<TitleRequestMutationService>();
        var requests = new List<long>();
        var cases = new (string Scenario, string Identifier, IdentifierLookupResult Result)[]
        {
            ("found", "ownership-found", new IdentifierLookupResult(
                IdentifierLookupOutcome.Found,
                456,
                CatalogTitle: "Different catalog title",
                CatalogAuthor: "Different catalog author")),
            ("not-found", "ownership-not-found", new IdentifierLookupResult(IdentifierLookupOutcome.DefinitiveNotFound)),
            ("electronic", "ownership-electronic", new IdentifierLookupResult(IdentifierLookupOutcome.DefinitiveNotFound, FilteredByMaterialType: true)),
            ("incomplete", "ownership-incomplete", new IdentifierLookupResult(IdentifierLookupOutcome.IncompleteResults)),
            ("multiple", "ownership-multiple", new IdentifierLookupResult(IdentifierLookupOutcome.Found, 456, MultipleMatches: true)),
            ("transient", "ownership-transient", new IdentifierLookupResult(
                IdentifierLookupOutcome.TransientFailure,
                ErrorCode: "testing_transient_failure")),
            ("operational", "ownership-operational", new IdentifierLookupResult(
                IdentifierLookupOutcome.OperationalFailure,
                ErrorCode: "testing_operational_failure")),
            ("issn-background-not-found", "2049-3630",
                new IdentifierLookupResult(IdentifierLookupOutcome.DefinitiveNotFound))
        };

        try
        {
            foreach (var (scenario, identifier, lookupResult) in cases)
            {
                var seeded = await SeedBibOwnershipRequestAsync(
                    $"previous-{scenario}",
                    null,
                    staffVerified: false);
                requests.Add(seeded.Id);
                using var selection = JsonDocument.Parse(JsonSerializer.Serialize(new
                {
                    identifier,
                    bibid = "123",
                    staffSelectedBibId = "123"
                }));
                var input = new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(seeded.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = selection.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(selection.RootElement.GetProperty("bibid")),
                    StaffSelectedBibId = ReadNativeBib(selection.RootElement.GetProperty("staffSelectedBibId"))
                }.ToCommand();

                var mutation = await mutations.ActionAsync(actor, seeded.Id, input, CancellationToken.None);
                Assert.AreEqual("updated", mutation.Code);

                var afterSelection = await ReadBibOwnershipRequestAsync(seeded.Id);
                Assert.AreEqual(identifier, afterSelection.Identifier,
                    "The explicitly selected BIB and the edited identifier must persist together.");
                Assert.AreEqual(123, afterSelection.BibId);
                Assert.IsTrue(afterSelection.BibIdStaffVerified);
                Assert.AreEqual("pending", afterSelection.IsbnCheckStatus);

                if (scenario is "found" or "not-found" or "multiple" or "incomplete")
                {
                    await ExecuteNonQueryAsync("""
                        INSERT INTO [asap].[TitleRequestWorkflowTag] ([TitleRequestId], [WorkflowTagId])
                        SELECT @id, Id FROM [asap].[WorkflowTag] WHERE Code = N'polaris_ematerials_only';
                        """, ("@id", seeded.Id));
                }
                if (scenario == "incomplete")
                {
                    await ExecuteNonQueryAsync("""
                        INSERT INTO [asap].[TitleRequestWorkflowTag] ([TitleRequestId], [WorkflowTagId])
                        SELECT @id, Id FROM [asap].[WorkflowTag] WHERE Code = N'duplicate_suggestion';
                        """, ("@id", seeded.Id));
                }
                var lookupService = CreateBibOwnershipSuggestionService(lookupResult);
                var outcome = await lookupService.ProcessIdentifierLookupAsync(
                    seeded.Id,
                    identifier,
                    2,
                    afterSelection.RowVersion,
                    CancellationToken.None);

                Assert.AreEqual(lookupResult.Outcome, outcome, scenario);
                var afterLookup = await ReadBibOwnershipRequestAsync(seeded.Id);
                Assert.AreEqual(123, afterLookup.BibId, $"The {scenario} lookup replaced the staff-selected BIB.");
                Assert.IsTrue(afterLookup.BibIdStaffVerified);
                Assert.AreEqual("Staff entered title", afterLookup.Title);
                Assert.AreEqual("Staff entered author", afterLookup.Author);
                string[] expectedTags = scenario switch
                {
                    "found" => ["polaris_bib_found"],
                    "multiple" => ["polaris_bib_found", "polaris_multiple_matches"],
                    "electronic" => ["polaris_ematerials_only"],
                    "not-found" or "issn-background-not-found" => ["polaris_bib_not_found"],
                    _ => []
                };
                CollectionAssert.AreEquivalent(expectedTags, afterLookup.IdentifierTags.ToArray(), scenario);
                var details = await factory.Services.GetRequiredService<TitleRequestViewService>()
                    .GetAsync(actor, seeded.Id.ToString(), CancellationToken.None);
                Assert.IsNotNull(details);
                Assert.AreEqual(expectedTags.LastOrDefault(), details.CatalogLookup?.Code, scenario);
                if (scenario == "electronic")
                {
                    Assert.AreEqual("not_found", afterLookup.IsbnCheckStatus);
                    StringAssert.Contains(afterLookup.IsbnCheckResult!, "Only excluded e-materials");
                }
                if (scenario == "incomplete")
                {
                    Assert.AreEqual("not_found", afterLookup.IsbnCheckStatus);
                    Assert.AreEqual("polaris_identifier_results_incomplete", afterLookup.IsbnCheckLastErrorCode);
                    Assert.IsNotNull(afterLookup.LastCheckedUtc);
                    StringAssert.Contains(afterLookup.IsbnCheckResult!, "incomplete identifier search results");
                    Assert.AreEqual(afterLookup.IsbnCheckResult, details.IsbnCheckResult);
                    StringAssert.Contains(details.Notes!, afterLookup.IsbnCheckResult);
                    string[] labels = ["Another patron requested this"];
                    CollectionAssert.AreEqual(labels, details.WorkflowTags.ToArray());
                    var list = await factory.Services.GetRequiredService<TitleRequestViewService>()
                        .ListAsync(actor, LibraryScope.ForLibrary(2), CancellationToken.None, new(Status: details.Status));
                    var gridRow = list!.Items.Single(item => item.Id == details.Id);
                    Assert.IsNull(gridRow.CatalogLookup);
                    CollectionAssert.AreEqual(labels, gridRow.WorkflowTags.ToArray());

                    var edit = new TitleRequestActionInput { Action = "edit", Version = details.Version,
                        Identifier = JsonSerializer.SerializeToElement("replacement-identifier") };
                    Assert.AreEqual("updated", (await mutations.ActionAsync(actor, seeded.Id, edit.ToCommand(), CancellationToken.None)).Code);
                    var reset = await ReadBibOwnershipRequestAsync(seeded.Id);
                    Assert.AreEqual("pending", reset.IsbnCheckStatus);
                    Assert.IsNull(reset.IsbnCheckResult);
                    Assert.IsNull(reset.IsbnCheckLastErrorCode);
                    Assert.IsNull(reset.LastCheckedUtc);
                }
            }
        }
        finally
        {
            await DeleteBibOwnershipRequestsAsync(requests);
        }
    }

    [TestMethod]
    [DataRow("found", "polaris_bib_found", "Found in Polaris")]
    [DataRow("not_found", "polaris_bib_not_found", "No Polaris match")]
    [DataRow(null, null, null)]
    public async Task HistoricalIdentifierBadgeRequiresACompletedCheck(string? status, string? code, string? label)
    {
        var actor = await GetOwnershipTestActorAsync();
        var seeded = await SeedBibOwnershipRequestAsync("historical", 543, true, status);
        try
        {
            var details = await factory!.Services.GetRequiredService<TitleRequestViewService>()
                .GetAsync(actor, seeded.Id.ToString(), CancellationToken.None);
            Assert.IsNotNull(details);
            Assert.AreEqual(code, details.CatalogLookup?.Code);
            string[] labels = label is null ? [] : [label];
            CollectionAssert.AreEqual(labels, details.WorkflowTags.ToArray());
            Assert.AreEqual(0, (await ReadBibOwnershipRequestAsync(seeded.Id)).IdentifierTags.Count);
        }
        finally
        {
            await DeleteBibOwnershipRequestsAsync([seeded.Id]);
        }
    }

    [TestMethod]
    public async Task IdentifierEditClearsAutomationBibAndIncidentalBibDoesNotGainStaffAuthority()
    {
        var actor = await GetOwnershipTestActorAsync();
        var mutations = factory!.Services.GetRequiredService<TitleRequestMutationService>();
        var requests = new List<long>();

        try
        {
            var changedIdentifier = await SeedBibOwnershipRequestAsync(
                "old-identifier", 456, staffVerified: false, isbnCheckStatus: "found");
            requests.Add(changedIdentifier.Id);
            using (var edit = JsonDocument.Parse("""{"identifier":"new-identifier","bibid":"456"}"""))
            {
                var result = await mutations.ActionAsync(actor, changedIdentifier.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(changedIdentifier.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterIdentifierEdit = await ReadBibOwnershipRequestAsync(changedIdentifier.Id);
            Assert.AreEqual("new-identifier", afterIdentifierEdit.Identifier);
            Assert.IsNull(afterIdentifierEdit.BibId);
            Assert.IsFalse(afterIdentifierEdit.BibIdStaffVerified);
            Assert.AreEqual("pending", afterIdentifierEdit.IsbnCheckStatus);

            var incidentalBib = await SeedBibOwnershipRequestAsync(
                "unchanged-identifier", 789, staffVerified: false, isbnCheckStatus: "found");
            requests.Add(incidentalBib.Id);
            using (var edit = JsonDocument.Parse("""{"title":"Edited title","identifier":"unchanged-identifier","bibid":"789"}"""))
            {
                var result = await mutations.ActionAsync(actor, incidentalBib.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(incidentalBib.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Title = edit.RootElement.GetProperty("title").GetString(),
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterIncidentalEdit = await ReadBibOwnershipRequestAsync(incidentalBib.Id);
            Assert.AreEqual(789, afterIncidentalEdit.BibId);
            Assert.IsFalse(afterIncidentalEdit.BibIdStaffVerified,
                "An unchanged BIB carried by an ordinary edit must not gain staff authority.");

            var automationBibPendingTransition = await SeedBibOwnershipRequestAsync(
                "pending-old-identifier", 654, staffVerified: false, isbnCheckStatus: "found");
            requests.Add(automationBibPendingTransition.Id);
            using (var action = JsonDocument.Parse("""{"identifier":"pending-new-identifier","bibid":"654"}"""))
            {
                var result = await mutations.ActionAsync(actor, automationBibPendingTransition.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(automationBibPendingTransition.RowVersion),
                    Action = "catalogFound",
                    Status = "pending_hold",
                    Identifier = action.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(action.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("bib_required", result.Code,
                    "A transition must not pass using an automation BIB that the identifier edit will clear.");
            }

            var afterBlockedPendingTransition = await ReadBibOwnershipRequestAsync(automationBibPendingTransition.Id);
            Assert.AreEqual("pending-old-identifier", afterBlockedPendingTransition.Identifier);
            Assert.AreEqual(654, afterBlockedPendingTransition.BibId);
            Assert.IsFalse(afterBlockedPendingTransition.BibIdStaffVerified);
            Assert.AreEqual("suggestion", afterBlockedPendingTransition.Status);

            var explicitlySelectedExistingBib = await SeedBibOwnershipRequestAsync(
                "selected-existing", 321, staffVerified: false, isbnCheckStatus: "found");
            requests.Add(explicitlySelectedExistingBib.Id);
            using (var edit = JsonDocument.Parse("""{"identifier":"selected-existing","bibid":"321","staffSelectedBibId":"321"}"""))
            {
                var result = await mutations.ActionAsync(actor, explicitlySelectedExistingBib.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(explicitlySelectedExistingBib.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid")),
                    StaffSelectedBibId = ReadNativeBib(edit.RootElement.GetProperty("staffSelectedBibId"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterExplicitSelection = await ReadBibOwnershipRequestAsync(explicitlySelectedExistingBib.Id);
            Assert.AreEqual(321, afterExplicitSelection.BibId);
            Assert.IsTrue(afterExplicitSelection.BibIdStaffVerified,
                "An explicit same-BIB selection gains authority only after server validation.");
        }
        finally
        {
            await DeleteBibOwnershipRequestsAsync(requests);
        }
    }

    [TestMethod]
    public async Task IdentifierEditInvalidatesStaffBibUnlessSameMutationExplicitlyRevalidatesIt()
    {
        var actor = await GetOwnershipTestActorAsync();
        var mutations = factory!.Services.GetRequiredService<TitleRequestMutationService>();
        var requests = new List<long>();
        var checkedUtc = timeProvider!.GetUtcNow().UtcDateTime.AddMinutes(-20);

        try
        {
            var incidental = await SeedBibOwnershipRequestAsync(
                "identifier-A",
                123,
                staffVerified: true,
                isbnCheckStatus: "pending",
                retryCount: 4,
                checkResult: "Old identifier result.",
                lastErrorCode: "provider_timeout",
                lastCheckedUtc: checkedUtc,
                identifierTags: true);
            requests.Add(incidental.Id);
            using (var edit = JsonDocument.Parse("""{"identifier":"identifier-B","bibid":"123"}"""))
            {
                var result = await mutations.ActionAsync(actor, incidental.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(incidental.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterIncidental = await ReadBibOwnershipRequestAsync(incidental.Id);
            Assert.AreEqual("identifier-B", afterIncidental.Identifier);
            Assert.IsNull(afterIncidental.BibId, "The unchanged payload BIB must not cross the identifier invalidation boundary.");
            Assert.IsFalse(afterIncidental.BibIdStaffVerified);
            Assert.AreEqual("pending", afterIncidental.IsbnCheckStatus);
            AssertIdentifierEvidenceWasCleared(afterIncidental);

            var clearedIdentifier = await SeedBibOwnershipRequestAsync(
                "identifier-to-clear",
                123,
                staffVerified: true,
                isbnCheckStatus: "found",
                checkResult: "Old identifier result.",
                lastCheckedUtc: checkedUtc,
                identifierTags: true);
            requests.Add(clearedIdentifier.Id);
            using (var edit = JsonDocument.Parse("""{"identifier":null,"bibid":"123"}"""))
            {
                var result = await mutations.ActionAsync(actor, clearedIdentifier.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(clearedIdentifier.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterClear = await ReadBibOwnershipRequestAsync(clearedIdentifier.Id);
            Assert.IsNull(afterClear.Identifier);
            Assert.IsNull(afterClear.BibId);
            Assert.IsFalse(afterClear.BibIdStaffVerified);
            Assert.AreEqual("skipped_no_isbn", afterClear.IsbnCheckStatus);
            AssertIdentifierEvidenceWasCleared(afterClear);

            var explicitlyReselected = await SeedBibOwnershipRequestAsync(
                "identifier-A-same-bib",
                123,
                staffVerified: true,
                isbnCheckStatus: "found",
                checkResult: "Old identifier result.",
                lastCheckedUtc: checkedUtc,
                identifierTags: true);
            requests.Add(explicitlyReselected.Id);
            using (var edit = JsonDocument.Parse("""{"identifier":"identifier-B-same-bib","bibid":"123","staffSelectedBibId":"123"}"""))
            {
                var result = await mutations.ActionAsync(actor, explicitlyReselected.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(explicitlyReselected.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid")),
                    StaffSelectedBibId = ReadNativeBib(edit.RootElement.GetProperty("staffSelectedBibId"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterReselection = await ReadBibOwnershipRequestAsync(explicitlyReselected.Id);
            Assert.AreEqual(123, afterReselection.BibId);
            Assert.IsTrue(afterReselection.BibIdStaffVerified);
            Assert.AreEqual("pending", afterReselection.IsbnCheckStatus,
                "Validating a manual BIB does not create an identifier-found result.");
            AssertIdentifierEvidenceWasCleared(afterReselection);

            var explicitlyChanged = await SeedBibOwnershipRequestAsync(
                "identifier-A-changed-bib",
                123,
                staffVerified: true,
                isbnCheckStatus: "found",
                checkResult: "Old identifier result.",
                lastCheckedUtc: checkedUtc,
                identifierTags: true);
            requests.Add(explicitlyChanged.Id);
            using (var edit = JsonDocument.Parse("""{"identifier":"identifier-B-changed-bib","bibid":"456"}"""))
            {
                var result = await mutations.ActionAsync(actor, explicitlyChanged.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(explicitlyChanged.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterChangedBib = await ReadBibOwnershipRequestAsync(explicitlyChanged.Id);
            Assert.AreEqual(456, afterChangedBib.BibId);
            Assert.IsTrue(afterChangedBib.BibIdStaffVerified);
            Assert.AreEqual("pending", afterChangedBib.IsbnCheckStatus);
            AssertIdentifierEvidenceWasCleared(afterChangedBib);
        }
        finally
        {
            await DeleteBibOwnershipRequestsAsync(requests);
        }
    }

    [TestMethod]
    public async Task ExplicitBibEditsInvalidateIdentifierEvidenceAndRejectedMutationIsAtomic()
    {
        var actor = await GetOwnershipTestActorAsync();
        var mutations = factory!.Services.GetRequiredService<TitleRequestMutationService>();
        var requests = new List<long>();
        var checkedUtc = timeProvider!.GetUtcNow().UtcDateTime.AddMinutes(-20);

        try
        {
            var cleared = await SeedBibOwnershipRequestAsync(
                "identifier-found-clear",
                123,
                staffVerified: false,
                isbnCheckStatus: "found",
                checkResult: "Identifier found BIB 123.",
                lastCheckedUtc: checkedUtc,
                identifierTags: true);
            requests.Add(cleared.Id);
            using (var edit = JsonDocument.Parse("""{"identifier":"identifier-found-clear","bibid":null}"""))
            {
                var result = await mutations.ActionAsync(actor, cleared.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(cleared.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code,
                    "Clearing an identifier-derived BIB must complete without violating CK_TitleRequest_FoundHasBib.");
            }

            var afterClear = await ReadBibOwnershipRequestAsync(cleared.Id);
            Assert.IsNull(afterClear.BibId);
            Assert.IsFalse(afterClear.BibIdStaffVerified);
            Assert.AreEqual("pending", afterClear.IsbnCheckStatus);
            AssertIdentifierEvidenceWasCleared(afterClear);

            var replaced = await SeedBibOwnershipRequestAsync(
                "identifier-found-replace",
                123,
                staffVerified: false,
                isbnCheckStatus: "found",
                checkResult: "Identifier found BIB 123.",
                lastCheckedUtc: checkedUtc,
                identifierTags: true);
            requests.Add(replaced.Id);
            using (var edit = JsonDocument.Parse("""{"identifier":"identifier-found-replace","bibid":"456"}"""))
            {
                var result = await mutations.ActionAsync(actor, replaced.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(replaced.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterReplacement = await ReadBibOwnershipRequestAsync(replaced.Id);
            Assert.AreEqual(456, afterReplacement.BibId);
            Assert.IsTrue(afterReplacement.BibIdStaffVerified);
            Assert.AreEqual("pending", afterReplacement.IsbnCheckStatus,
                "A manually validated BIB must not inherit the previous identifier lookup's found state.");
            AssertIdentifierEvidenceWasCleared(afterReplacement);

            var notFound = await SeedBibOwnershipRequestAsync(
                "identifier-not-found-replace",
                789,
                staffVerified: true,
                isbnCheckStatus: "not_found",
                checkResult: "Identifier not found.",
                lastCheckedUtc: checkedUtc,
                identifierNotFoundTag: true);
            requests.Add(notFound.Id);
            using (var rejectedEdit = JsonDocument.Parse("""{"identifier":"identifier-not-found-replace","bibid":"0"}"""))
            {
                var result = await mutations.ActionAsync(actor, notFound.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(notFound.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = rejectedEdit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(rejectedEdit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("invalid_bib", result.Code);
            }

            var afterRejectedEdit = await ReadBibOwnershipRequestAsync(notFound.Id);
            Assert.AreEqual(789, afterRejectedEdit.BibId);
            Assert.IsTrue(afterRejectedEdit.BibIdStaffVerified);
            Assert.AreEqual("not_found", afterRejectedEdit.IsbnCheckStatus);
            Assert.AreEqual("Identifier not found.", afterRejectedEdit.IsbnCheckResult);
            Assert.AreEqual(checkedUtc, afterRejectedEdit.LastCheckedUtc);
            Assert.IsTrue(notFound.RowVersion.SequenceEqual(afterRejectedEdit.RowVersion));
            CollectionAssert.AreEqual(new[] { "polaris_bib_not_found" }, afterRejectedEdit.IdentifierTags.ToArray());

            using (var edit = JsonDocument.Parse("""{"identifier":"identifier-not-found-replace","bibid":"456"}"""))
            {
                var result = await mutations.ActionAsync(actor, notFound.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(afterRejectedEdit.RowVersion),
                    Action = "edit",
                    Status = "suggestion",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterNotFoundReplacement = await ReadBibOwnershipRequestAsync(notFound.Id);
            Assert.AreEqual(456, afterNotFoundReplacement.BibId);
            Assert.IsTrue(afterNotFoundReplacement.BibIdStaffVerified);
            Assert.AreEqual("pending", afterNotFoundReplacement.IsbnCheckStatus);
            AssertIdentifierEvidenceWasCleared(afterNotFoundReplacement);
        }
        finally
        {
            await DeleteBibOwnershipRequestsAsync(requests);
        }
    }

    [TestMethod]
    [DataRow("catalogFound")]
    [DataRow("purchase")]
    [DataRow("alreadyOwn")]
    [DataRow("edit")]
    public async Task StaffBibActionsRejectActiveDuplicateBeforeAnyWrite(string action)
    {
        var actor = await GetOwnershipTestActorAsync();
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var target = await SeedBibOwnershipRequestAsync(
            "duplicate-action-target", action == "edit" ? 9002 : 9001,
            staffVerified: true, status: action == "edit" ? "pending_hold" : "suggestion",
            autoHold: true);
        var nonmatching = await SeedBibOwnershipRequestAsync(
            "duplicate-action-other-bib", 9003, staffVerified: true,
            status: "pending_hold", autoHold: true);
        var blocker = await SeedBibOwnershipRequestAsync(
            "duplicate-action-blocker", 9001, staffVerified: true,
            status: "pending_hold", autoHold: true);
        var laterMatch = await SeedBibOwnershipRequestAsync(
            "duplicate-action-later-match", 9001, staffVerified: true,
            status: "pending_hold", autoHold: true);
        try
        {
            byte[] blockerVersion;
            await using (var setup = await contextFactory.CreateDbContextAsync())
            {
                var targetRow = await setup.TitleRequests.SingleAsync(item => item.Id == target.Id);
                var blockerRow = await setup.TitleRequests.SingleAsync(item => item.Id == blocker.Id);
                blockerRow.Barcode = targetRow.Barcode;
                (await setup.TitleRequests.SingleAsync(item => item.Id == nonmatching.Id)).Barcode = targetRow.Barcode;
                (await setup.TitleRequests.SingleAsync(item => item.Id == laterMatch.Id)).Barcode = targetRow.Barcode;
                await setup.SaveChangesAsync();
                blockerVersion = blockerRow.RowVersion.ToArray();
            }
            using var bib = JsonDocument.Parse("\"9001\"");
            var input = action == "edit"
                ? new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(target.RowVersion),
                    Action = action,
                    Bibid = ReadNativeBib(bib.RootElement)
                }.ToCommand()
                : new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(target.RowVersion),
                    Action = action
                }.ToCommand();
            var result = await factory.Services.GetRequiredService<TitleRequestMutationService>().ActionAsync(
                actor, target.Id, input, CancellationToken.None);
            Assert.IsLessThan(blocker.Id, nonmatching.Id, "A lower-ID candidate has a different numeric BIB.");
            Assert.IsGreaterThan(blocker.Id, laterMatch.Id, "Multiple matching BIBs must select the earliest ID.");
            Assert.AreEqual("duplicate_open_request", result.Code);
            Assert.IsNotNull(result.Duplicate);
            Assert.AreEqual(blocker.Id, result.Duplicate.Id);
            Assert.AreEqual("Staff entered title", result.Duplicate.Title);
            Assert.AreEqual("pending_hold", result.Duplicate.Status);
            Assert.AreEqual(9001, result.Duplicate.BibId);
            Assert.AreEqual("bibid", result.Duplicate.MatchType);
            if (action is "purchase" or "edit")
            {
                using var client = factory.CreateClient();
                var identity = TestConfigurationFactory.Create().Authentication.Entra.InitialSuperAdmin;
                client.DefaultRequestHeaders.Add("X-ASAP-Test-Staff-Id", actor.Id.ToString());
                client.DefaultRequestHeaders.Add("X-ASAP-Test-Tenant-Id", identity.TenantId);
                using var session = await client.GetAsync("/api/asap/staff/session");
                Assert.AreEqual(HttpStatusCode.OK, session.StatusCode);
                using var sessionJson = JsonDocument.Parse(await session.Content.ReadAsStringAsync());
                client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery",
                    sessionJson.RootElement.GetProperty("antiforgeryToken").GetString());
                using var response = await client.PostAsJsonAsync($"/api/asap/staff/title-requests/{target.Id}/action",
                    new { version = StaffVersion.Encode(target.RowVersion), action, bibid = "09001" });
                Assert.AreEqual(HttpStatusCode.Conflict, response.StatusCode);
                using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
                Assert.AreEqual("duplicate_open_request", body.RootElement.GetProperty("code").GetString());
                Assert.AreEqual(JsonValueKind.String, body.RootElement.GetProperty("duplicate").GetProperty("id").ValueKind);
                Assert.AreEqual(blocker.Id.ToString(), body.RootElement.GetProperty("duplicate").GetProperty("id").GetString());
                Assert.AreEqual("Staff entered title", body.RootElement.GetProperty("duplicate").GetProperty("title").GetString());
                Assert.AreEqual("pending_hold", body.RootElement.GetProperty("duplicate").GetProperty("status").GetString());
                Assert.AreEqual(9001, body.RootElement.GetProperty("duplicate").GetProperty("bibid").GetInt32());
                Assert.AreEqual("bibid", body.RootElement.GetProperty("duplicate").GetProperty("matchType").GetString());
                if (action == "edit")
                {
                    foreach (var invalid in new[] { "0", "-1", "2147483648", "not-a-bib" })
                    {
                        using var invalidResponse = await client.PostAsJsonAsync(
                            $"/api/asap/staff/title-requests/{target.Id}/action",
                            new { version = StaffVersion.Encode(target.RowVersion), action, bibid = invalid });
                        Assert.AreEqual(HttpStatusCode.BadRequest, invalidResponse.StatusCode, invalid);
                    }
                }
            }
            await using var verify = await contextFactory.CreateDbContextAsync();
            var unchanged = await verify.TitleRequests.AsNoTracking().SingleAsync(item => item.Id == target.Id);
            var unchangedBlocker = await verify.TitleRequests.AsNoTracking().SingleAsync(item => item.Id == blocker.Id);
            CollectionAssert.AreEqual(target.RowVersion, unchanged.RowVersion);
            Assert.AreEqual(action == "edit" ? "pending_hold" : "suggestion", unchanged.Status);
            Assert.AreEqual(action == "edit" ? 9002 : 9001, unchanged.BibId);
            CollectionAssert.AreEqual(blockerVersion, unchangedBlocker.RowVersion);
            Assert.AreEqual("pending_hold", unchangedBlocker.Status);
            Assert.AreEqual(9001, unchangedBlocker.BibId);
            Assert.IsFalse(await verify.TitleRequestEvents.AnyAsync(item => item.TitleRequestId == target.Id));
            Assert.IsFalse(await verify.HoldPlacementOperations.AnyAsync(item => item.TitleRequestId == target.Id));
        }
        finally
        {
            await DeleteBibOwnershipRequestsAsync([target.Id, nonmatching.Id, blocker.Id, laterMatch.Id]);
        }
    }

    [TestMethod]
    public async Task ConcurrentStaffBibActionsAllowOnlyOnePendingHold()
    {
        var actor = await GetOwnershipTestActorAsync();
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var first = await SeedBibOwnershipRequestAsync("concurrent-bib-first", null, false, status: "suggestion", autoHold: true);
        var second = await SeedBibOwnershipRequestAsync("concurrent-bib-second", null, false, status: "suggestion", autoHold: true);
        try
        {
            byte[] secondVersion;
            await using (var setup = await contextFactory.CreateDbContextAsync())
            {
                var firstRow = await setup.TitleRequests.SingleAsync(item => item.Id == first.Id);
                var secondRow = await setup.TitleRequests.SingleAsync(item => item.Id == second.Id);
                secondRow.Barcode = firstRow.Barcode;
                await setup.SaveChangesAsync();
                secondVersion = secondRow.RowVersion.ToArray();
            }
            var mutations = factory.Services.GetRequiredService<TitleRequestMutationService>();
            using var bib = JsonDocument.Parse("\"9001\"");
            var results = await Task.WhenAll(
                mutations.ActionAsync(actor, first.Id, new TitleRequestActionInput
                    { Version = StaffVersion.Encode(first.RowVersion), Action = "catalogFound", Bibid = ReadNativeBib(bib.RootElement) }.ToCommand(), CancellationToken.None),
                mutations.ActionAsync(actor, second.Id, new TitleRequestActionInput
                    { Version = StaffVersion.Encode(secondVersion), Action = "catalogFound", Bibid = ReadNativeBib(bib.RootElement) }.ToCommand(), CancellationToken.None));
            CollectionAssert.AreEquivalent(new[] { "updated", "duplicate_open_request" },
                results.Select(item => item.Code).ToArray(),
                string.Join(", ", results.Select(item => item.Code)));
            await using var verify = await contextFactory.CreateDbContextAsync();
            var rows = await verify.TitleRequests.AsNoTracking()
                .Where(item => item.Id == first.Id || item.Id == second.Id).ToListAsync();
            Assert.AreEqual(1, rows.Count(item => item.Status == "pending_hold"));
            var rejected = results[0].Code == "duplicate_open_request" ? first : second;
            var rejectedRow = rows.Single(item => item.Id == rejected.Id);
            CollectionAssert.AreEqual(rejected.Id == second.Id ? secondVersion : rejected.RowVersion, rejectedRow.RowVersion);
            Assert.IsFalse(await verify.TitleRequestEvents.AnyAsync(item => item.TitleRequestId == rejected.Id));
        }
        finally
        {
            await DeleteBibOwnershipRequestsAsync([first.Id, second.Id]);
        }
    }

    [TestMethod]
    public async Task HoldAcquisitionRejectsPreexistingSamePatronBibDuplicates()
    {
        var actor = await GetOwnershipTestActorAsync();
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var holdProvider = ScriptedHoldProvider.ReplyRequiredThenSuccess();
        await using var holdFactory = factory.WithWebHostBuilder(builder =>
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<IPatronProvider>();
                services.RemoveAll<IStaffPolarisProvider>();
                services.AddSingleton<IPatronProvider>(holdProvider);
                services.AddSingleton<IStaffPolarisProvider>(holdProvider);
            }));
        var first = await SeedBibOwnershipRequestAsync("duplicate-hold-first", 9001, true, status: "pending_hold", autoHold: true);
        var second = await SeedBibOwnershipRequestAsync("duplicate-hold-second", 9001, true, status: "pending_hold", autoHold: true);
        try
        {
            byte[] secondVersion;
            await using (var setup = await contextFactory.CreateDbContextAsync())
            {
                var firstRow = await setup.TitleRequests.SingleAsync(item => item.Id == first.Id);
                var secondRow = await setup.TitleRequests.SingleAsync(item => item.Id == second.Id);
                secondRow.Barcode = firstRow.Barcode;
                await setup.SaveChangesAsync();
                secondVersion = secondRow.RowVersion.ToArray();
            }
            var result = await holdFactory.Services.GetRequiredService<HoldPlacementService>().PlaceAsync(
                actor, first.Id, new VersionInput(StaffVersion.Encode(first.RowVersion)), CancellationToken.None);
            Assert.AreEqual("duplicate_open_request", result.Code);
            Assert.IsFalse(result.ProviderOutcomeRecorded);
            Assert.IsNotNull(result.Duplicate);
            Assert.AreEqual(second.Id, result.Duplicate.Id);
            Assert.AreEqual("Staff entered title", result.Duplicate.Title);
            Assert.AreEqual("pending_hold", result.Duplicate.Status);
            Assert.AreEqual(9001, result.Duplicate.BibId);
            Assert.AreEqual("bibid", result.Duplicate.MatchType);

            using var client = holdFactory.CreateClient();
            var identity = TestConfigurationFactory.Create().Authentication.Entra.InitialSuperAdmin;
            client.DefaultRequestHeaders.Add("X-ASAP-Test-Staff-Id", actor.Id.ToString());
            client.DefaultRequestHeaders.Add("X-ASAP-Test-Tenant-Id", identity.TenantId);
            using var session = await client.GetAsync("/api/asap/staff/session");
            Assert.AreEqual(HttpStatusCode.OK, session.StatusCode);
            using var sessionJson = JsonDocument.Parse(await session.Content.ReadAsStringAsync());
            client.DefaultRequestHeaders.Add("X-ASAP-Antiforgery",
                sessionJson.RootElement.GetProperty("antiforgeryToken").GetString());
            using var response = await client.PostAsJsonAsync($"/api/asap/staff/title-requests/{first.Id}/place-hold",
                new { version = StaffVersion.Encode(first.RowVersion) });
            Assert.AreEqual(HttpStatusCode.Conflict, response.StatusCode);
            using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            Assert.AreEqual("duplicate_open_request", body.RootElement.GetProperty("code").GetString());
            Assert.IsFalse(body.RootElement.GetProperty("providerOutcomeRecorded").GetBoolean());
            Assert.AreEqual(JsonValueKind.String, body.RootElement.GetProperty("duplicate").GetProperty("id").ValueKind);
            Assert.AreEqual(second.Id.ToString(), body.RootElement.GetProperty("duplicate").GetProperty("id").GetString());
            Assert.AreEqual("Staff entered title", body.RootElement.GetProperty("duplicate").GetProperty("title").GetString());
            Assert.AreEqual("pending_hold", body.RootElement.GetProperty("duplicate").GetProperty("status").GetString());
            Assert.AreEqual(9001, body.RootElement.GetProperty("duplicate").GetProperty("bibid").GetInt32());
            Assert.AreEqual("bibid", body.RootElement.GetProperty("duplicate").GetProperty("matchType").GetString());

            await using var verify = await contextFactory.CreateDbContextAsync();
            var unchangedFirst = await verify.TitleRequests.AsNoTracking().SingleAsync(item => item.Id == first.Id);
            var unchangedSecond = await verify.TitleRequests.AsNoTracking().SingleAsync(item => item.Id == second.Id);
            CollectionAssert.AreEqual(first.RowVersion, unchangedFirst.RowVersion);
            CollectionAssert.AreEqual(secondVersion, unchangedSecond.RowVersion);
            Assert.AreEqual("pending_hold", unchangedFirst.Status);
            Assert.AreEqual("pending_hold", unchangedSecond.Status);
            Assert.AreEqual(9001, unchangedFirst.BibId);
            Assert.AreEqual(9001, unchangedSecond.BibId);
            Assert.IsFalse(await verify.HoldPlacementOperations.AnyAsync(item =>
                item.TitleRequestId == first.Id || item.TitleRequestId == second.Id));
            Assert.IsFalse(await verify.TitleRequestEvents.AnyAsync(item =>
                item.TitleRequestId == first.Id || item.TitleRequestId == second.Id));
            Assert.AreEqual(0, holdProvider.CreateCount);
            Assert.AreEqual(0, holdProvider.ReplyCount);
            Assert.AreEqual(0, holdProvider.HoldReadCount);
        }
        finally
        {
            await DeleteBibOwnershipRequestsAsync([first.Id, second.Id]);
        }
    }

    [TestMethod]
    public async Task IdentifierEditClearsStaffBibBeforePurchasePromotionWorkflow()
    {
        var actor = await GetOwnershipTestActorAsync();
        var mutations = factory!.Services.GetRequiredService<TitleRequestMutationService>();
        var contextFactory = factory.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        var scope = Slice5IsolatedLibraryId;
        await EnsureSlice5IsolatedLibraryAsync(contextFactory, scope);
        WorkflowSettings? settingsBefore;
        var settingsExisted = false;
        await using (var setup = await contextFactory.CreateDbContextAsync())
        {
            var settings = await setup.WorkflowSettings.SingleOrDefaultAsync(item => item.OrganizationId == scope);
            settingsExisted = settings is not null;
            settingsBefore = settings is null ? null : new WorkflowSettings
            {
                OrganizationId = scope,
                AutoPromote = settings.AutoPromote,
                UpdatedUtc = settings.UpdatedUtc
            };
            if (settings is null)
            {
                settings = new WorkflowSettings { OrganizationId = scope, UpdatedUtc = timeProvider!.GetUtcNow().UtcDateTime };
                setup.WorkflowSettings.Add(settings);
            }
            settings.AutoPromote = true;
            settings.UpdatedUtc = timeProvider!.GetUtcNow().UtcDateTime;
            await setup.SaveChangesAsync();
        }

        var seeded = await SeedBibOwnershipRequestAsync(
            "purchase-identifier-A",
            123,
            staffVerified: true,
            isbnCheckStatus: "found",
            status: "outstanding_purchase",
            autoHold: true,
            checkResult: "Identifier found BIB 123.",
            lastCheckedUtc: timeProvider!.GetUtcNow().UtcDateTime.AddMinutes(-10),
            identifierTags: true,
            libraryOrganizationId: scope);
        long? unverifiedId = null;
        long? duplicateTargetId = null;
        long? duplicateBlockerId = null;

        try
        {
            using (var edit = JsonDocument.Parse("""{"identifier":"purchase-identifier-B","bibid":"123"}"""))
            {
                var result = await mutations.ActionAsync(actor, seeded.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(seeded.RowVersion),
                    Action = "edit",
                    Status = "outstanding_purchase",
                    Identifier = edit.RootElement.GetProperty("identifier"),
                    Bibid = ReadNativeBib(edit.RootElement.GetProperty("bibid"))
                }.ToCommand(), CancellationToken.None);
                Assert.AreEqual("updated", result.Code);
            }

            var afterEdit = await ReadBibOwnershipRequestAsync(seeded.Id);
            Assert.AreEqual("purchase-identifier-B", afterEdit.Identifier);
            Assert.IsNull(afterEdit.BibId);
            Assert.IsFalse(afterEdit.BibIdStaffVerified);
            Assert.IsNull(afterEdit.IsbnCheckStatus);
            Assert.AreEqual("Identifier processing was not completed before this request left suggestions.",
                afterEdit.IsbnCheckResult);
            Assert.AreEqual(0, afterEdit.IsbnCheckRetryCount);
            Assert.IsNull(afterEdit.IsbnCheckLastErrorCode);
            Assert.IsNull(afterEdit.LastCheckedUtc);
            Assert.AreEqual(0, afterEdit.IdentifierTags.Count);

            await PrepareSingleItemCycleAsync(QueueNames.PurchasePromotion, scope, seeded.Id);
            var workflow = factory.Services.GetRequiredService<WorkflowProcessingService>();
            var workflowResult = await workflow.ProcessWorkflowAsync(scope, CancellationToken.None);
            Assert.AreEqual("completed", workflowResult.Code);

            var afterPromotion = await ReadBibOwnershipRequestAsync(seeded.Id);
            Assert.AreEqual("outstanding_purchase", afterPromotion.Status,
                "Automatic promotion cannot enter pending_hold based on the stale staff-authoritative BIB.");
            Assert.IsNull(afterPromotion.BibId);
            await using var verify = await contextFactory.CreateDbContextAsync();
            Assert.IsFalse(await verify.TitleRequestEvents.AnyAsync(item =>
                item.TitleRequestId == seeded.Id && item.EventType == "promoted"));

            var unverified = await SeedBibOwnershipRequestAsync(
                "purchase-unverified-bib",
                456,
                staffVerified: false,
                isbnCheckStatus: "found",
                status: "outstanding_purchase",
                autoHold: true,
                libraryOrganizationId: scope);
            unverifiedId = unverified.Id;
            await PrepareSingleItemCycleAsync(QueueNames.PurchasePromotion, scope, unverified.Id);
            var unverifiedCycle = await workflow.ProcessWorkflowAsync(scope, CancellationToken.None);
            Assert.AreEqual("completed", unverifiedCycle.Code);
            var afterUnverifiedCycle = await ReadBibOwnershipRequestAsync(unverified.Id);
            Assert.AreEqual("outstanding_purchase", afterUnverifiedCycle.Status,
                "Automatic promotion cannot enter Pending hold with an unverified effective BIB.");
            Assert.AreEqual(456, afterUnverifiedCycle.BibId);
            Assert.IsFalse(afterUnverifiedCycle.BibIdStaffVerified);
            await using var verifyUnverified = await contextFactory.CreateDbContextAsync();
            Assert.IsFalse(await verifyUnverified.TitleRequestEvents.AnyAsync(item =>
                item.TitleRequestId == unverified.Id && item.EventType == "promoted"));

            var duplicateTarget = await SeedBibOwnershipRequestAsync(
                "purchase-duplicate-target", 789, staffVerified: true,
                status: "outstanding_purchase", autoHold: true,
                libraryOrganizationId: scope);
            duplicateTargetId = duplicateTarget.Id;
            var duplicateBlocker = await SeedBibOwnershipRequestAsync(
                "purchase-duplicate-blocker", 789, staffVerified: true,
                status: "suggestion", autoHold: true,
                libraryOrganizationId: scope);
            duplicateBlockerId = duplicateBlocker.Id;
            await using (var duplicateSetup = await contextFactory.CreateDbContextAsync())
            {
                var target = await duplicateSetup.TitleRequests.SingleAsync(item => item.Id == duplicateTarget.Id);
                var blocker = await duplicateSetup.TitleRequests.SingleAsync(item => item.Id == duplicateBlocker.Id);
                blocker.Barcode = target.Barcode;
                await duplicateSetup.SaveChangesAsync();
            }
            await PrepareSingleItemCycleAsync(QueueNames.PurchasePromotion, scope, duplicateTarget.Id);
            var duplicateCycle = await workflow.ProcessWorkflowAsync(scope, CancellationToken.None);
            Assert.AreEqual("completed", duplicateCycle.Code);
            var afterDuplicateCycle = await ReadBibOwnershipRequestAsync(duplicateTarget.Id);
            Assert.AreEqual("outstanding_purchase", afterDuplicateCycle.Status,
                "Promotion must not queue another open hold for the same patron and BIB.");
            await using var verifyDuplicate = await contextFactory.CreateDbContextAsync();
            Assert.IsFalse(await verifyDuplicate.TitleRequestEvents.AnyAsync(item =>
                item.TitleRequestId == duplicateTarget.Id && item.EventType == "promoted"));
        }
        finally
        {
            await DeleteBibOwnershipRequestsAsync(new long?[]
                { seeded.Id, unverifiedId, duplicateTargetId, duplicateBlockerId }
                .Where(item => item.HasValue).Select(item => item!.Value));
            await using var restore = await contextFactory.CreateDbContextAsync();
            var settings = await restore.WorkflowSettings.SingleOrDefaultAsync(item => item.OrganizationId == scope);
            if (!settingsExisted)
            {
                if (settings is not null)
                {
                    restore.WorkflowSettings.Remove(settings);
                }
            }
            else if (settings is not null)
            {
                settings.AutoPromote = settingsBefore!.AutoPromote;
                settings.UpdatedUtc = settingsBefore.UpdatedUtc;
            }
            await restore.SaveChangesAsync();
        }
    }

    private async Task<CurrentStaff> GetOwnershipTestActorAsync()
    {
        var provider = factory!.Services.GetRequiredService<DeterministicTestingPatronProvider>();
        foreach (var bibId in new[] { 123, 321, 456 })
        {
            provider.SetBib(bibId, 2, new BibValidationResult(true, $"Declared ownership BIB {bibId}"));
        }
        var identity = TestConfigurationFactory.Create().Authentication.Entra.InitialSuperAdmin;
        var result = await factory!.Services.GetRequiredService<StaffEligibilityService>().FindByEmailAsync(
            identity.UserPrincipalName!,
            Guid.Parse(identity.TenantId!),
            2,
            StaffRoleRequirement.Any,
            requireParticipation: true,
            CancellationToken.None);
        Assert.AreEqual(StaffEligibilityOutcome.Allowed, result.Outcome);
        return result.Staff!;
    }

    private async Task<(long Id, byte[] RowVersion)> SeedBibOwnershipRequestAsync(
        string identifier,
        int? bibId,
        bool staffVerified,
        string? isbnCheckStatus = "pending",
        int retryCount = 0,
        string? checkResult = null,
        string? lastErrorCode = null,
        DateTime? lastCheckedUtc = null,
        string status = "suggestion",
        bool autoHold = false,
        bool identifierTags = false,
        bool identifierNotFoundTag = false,
        int libraryOrganizationId = 2)
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var context = await contextFactory.CreateDbContextAsync();
        var format = await context.MaterialFormats.SingleAsync(item => item.Code == "book");
        var now = timeProvider!.GetUtcNow().UtcDateTime;
        var request = new TitleRequest
        {
            LibraryOrganizationId = libraryOrganizationId,
            Barcode = $"bib-owner-{Guid.NewGuid():N}",
            Title = "Staff entered title",
            Author = "Staff entered author",
            Identifier = identifier,
            BibId = bibId,
            BibIdStaffVerified = staffVerified,
            MaterialFormatId = format.Id,
            Status = status,
            IsbnCheckStatus = isbnCheckStatus,
            IsbnCheckResult = checkResult,
            IsbnCheckRetryCount = retryCount,
            IsbnCheckLastErrorCode = lastErrorCode,
            LastCheckedUtc = lastCheckedUtc,
            AutoHold = autoHold,
            CreatedUtc = now,
            UpdatedUtc = now
        };
        factory.Services.GetRequiredService<DeterministicTestingPatronProvider>().AddPatron(
            new PatronSnapshot(7001, request.Barcode, "ownership@example.org", "Ownership", "Patron",
                1, "Adult", 101, 2, "Test Library", 101), [new PickupBranch(101, "Main Library")], libraryOrganizationId);
        context.TitleRequests.Add(request);
        await context.SaveChangesAsync();
        if (identifierTags || identifierNotFoundTag)
        {
            var tagCodes = new List<string>();
            if (identifierTags)
            {
                tagCodes.AddRange(["polaris_bib_found", "polaris_multiple_matches"]);
            }
            if (identifierNotFoundTag)
            {
                tagCodes.Add("polaris_bib_not_found");
            }
            var tagIds = await context.WorkflowTags.AsNoTracking()
                .Where(item => tagCodes.Contains(item.Code))
                .Select(item => item.Id)
                .ToListAsync();
            context.TitleRequestWorkflowTags.AddRange(tagIds.Select(tagId => new TitleRequestWorkflowTag
            {
                TitleRequestId = request.Id,
                WorkflowTagId = tagId
            }));
            await context.SaveChangesAsync();
        }
        return (request.Id, request.RowVersion.ToArray());
    }

    private async Task<BibOwnershipRequestState> ReadBibOwnershipRequestAsync(long requestId)
    {
        var contextFactory = factory!.Services.GetRequiredService<IDbContextFactory<AsapDbContext>>();
        await using var context = await contextFactory.CreateDbContextAsync();
        var request = await context.TitleRequests.AsNoTracking().SingleAsync(item => item.Id == requestId);
        var identifierTags = await (
                from link in context.TitleRequestWorkflowTags.AsNoTracking()
                join tag in context.WorkflowTags.AsNoTracking() on link.WorkflowTagId equals tag.Id
                where link.TitleRequestId == requestId &&
                      (tag.Code == "polaris_bib_found" || tag.Code == "polaris_bib_not_found" ||
                       tag.Code == "polaris_multiple_matches" || tag.Code == "polaris_ematerials_only")
                select tag.Code)
            .ToListAsync();
        return new BibOwnershipRequestState(
            request.Title,
            request.Status,
            request.Author,
            request.Identifier,
            request.BibId,
            request.BibIdStaffVerified,
            request.IsbnCheckStatus,
            request.IsbnCheckResult,
            request.IsbnCheckRetryCount,
            request.IsbnCheckLastErrorCode,
            request.LastCheckedUtc,
            identifierTags,
            request.RowVersion.ToArray());
    }

    private static void AssertIdentifierEvidenceWasCleared(BibOwnershipRequestState request)
    {
        Assert.IsNull(request.IsbnCheckResult);
        Assert.AreEqual(0, request.IsbnCheckRetryCount);
        Assert.IsNull(request.IsbnCheckLastErrorCode);
        Assert.IsNull(request.LastCheckedUtc);
        Assert.AreEqual(0, request.IdentifierTags.Count,
            "Identifier-derived tags must be removed when the BIB/check evidence is invalidated.");
    }

    private PatronSuggestionService CreateBibOwnershipSuggestionService(IdentifierLookupResult lookupResult)
    {
        var services = factory!.Services;
        var configuration = services.GetRequiredService<ExternalConfiguration>();
        var provider = new BibOwnershipIdentifierProvider(lookupResult);
        return new PatronSuggestionService(
            configuration,
            services.GetRequiredService<PatronConfigurationService>(),
            provider,
            services.GetRequiredService<IEmailOutboxDispatcher>(),
            services.GetRequiredService<IEmailSender>(),
            services.GetRequiredService<RecipientDomainPolicy>(),
            timeProvider!,
            NullLogger<PatronSuggestionService>.Instance,
            services.GetRequiredService<IDbContextFactory<AsapDbContext>>(),
            services.GetRequiredService<StaffEligibilityService>(),
            services.GetRequiredService<IStaffPolarisProvider>(),
            new PickupPreferenceMutationService(configuration, provider, timeProvider!));
    }

    private static async Task DeleteBibOwnershipRequestsAsync(IEnumerable<long> requestIds)
    {
        foreach (var requestId in requestIds)
        {
            await ExecuteNonQueryAsync(
                "DELETE FROM [asap].[TitleRequestWorkflowTag] WHERE [TitleRequestId] = @id; " +
                "DELETE FROM [asap].[TitleRequestEvent] WHERE [TitleRequestId] = @id; " +
                "DELETE FROM [asap].[TitleRequest] WHERE [Id] = @id;",
                ("@id", requestId));
        }
    }

    private sealed record BibOwnershipRequestState(
        string Title,
        string Status,
        string? Author,
        string? Identifier,
        int? BibId,
        bool BibIdStaffVerified,
        string? IsbnCheckStatus,
        string? IsbnCheckResult,
        int IsbnCheckRetryCount,
        string? IsbnCheckLastErrorCode,
        DateTime? LastCheckedUtc,
        IReadOnlyList<string> IdentifierTags,
        byte[] RowVersion);

    private sealed class BibOwnershipIdentifierProvider(IdentifierLookupResult result) : IPatronProvider
    {
        public Task<PatronSnapshot> AuthenticateAsync(
            string barcode,
            string pin,
            CancellationToken cancellationToken) => throw new NotSupportedException();

        public Task<PatronSnapshot> RefreshAsync(
            string barcode,
            int organizationId, CancellationToken cancellationToken) => throw new NotSupportedException();

        public Task<IReadOnlyList<PickupBranch>> GetPickupBranchesAsync(
            PatronSnapshot patron,
            int organizationId, CancellationToken cancellationToken) => throw new NotSupportedException();

        public Task UpdatePreferredPickupBranchAsync(
            string barcode,
            int pickupBranchId,
            int organizationId, CancellationToken cancellationToken) => throw new NotSupportedException();

        public Task<IdentifierLookupResult> LookupIdentifierAsync(
            string identifier,
            int organizationId, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return Task.FromResult(result);
        }
    }
}
