using Asap.Tests.Email;
using Microsoft.Data.SqlClient;

namespace Asap.Tests.Sql;

public sealed partial class EmailDefaultsDeploymentTests
{
    [TestMethod]
    public async Task PatronUpgradeRecognizesCompleteShippedPairsAndSplitsOnlyOnce()
    {
        // Literal prior releases, including the pairs shipped immediately before the split.
        const string submission = "Suggestion received: {{title}}";
        const string firstSubmission = "Hello {{name}},\n\nThank you for suggesting {{title}} by {{author}} in {{format}} format. " +
            "Our collection development team has received your request and will review it.\n\nThank you for helping us shape the library collection.";
        const string lastSubmission = "Hello {{name}},\n\nThank you for your suggestion. We received your request for the following item.\n\n" +
            "Title: {{title}} by {{author}}\nFormat: {{format}}\n\nOur collection development team will review your suggestion.";
        const string purchase = "Purchase approved: {{title}}";
        const string firstPurchase = "Hello {{name}},\n\nGood news. The library has approved your suggestion for purchase: {{title}} by {{author}} in {{format}} format.\n\n" +
            "This request is now awaiting ordering and cataloging.\n\nThank you for your suggestion.";
        const string lastPurchase = "Hello {{name}},\n\nThe library has approved your suggestion for purchase.\n\n" +
            "Title: {{title}} by {{author}}\nFormat: {{format}}\n\nThe item is awaiting ordering and cataloging.";
        const string firstOwned = "{{title}} is already available";
        const string firstBody = "Hello {{name}},\n\nThank you for suggesting {{title}} by {{author}} in {{format}} format.\n\n" +
            "The library already owns this title or has it on order.\n\nThank you for using the library's suggestion service.";
        const string lastOwned = "Already owned or on order: {{title}}";
        const string lastBody = "Hello {{name}},\n\nThank you for your suggestion. The library already owns this title or has it on order.\n\nTitle: {{title}} by {{author}}\nFormat: {{format}}";
        await using var connection = new SqlConnection(target);
        await connection.OpenAsync();
        await ExecuteAsync(connection, """
            INSERT INTO asap.Organization (Id, DisplayName, OrganizationCodeId, ParentOrganizationId, IsActive)
            VALUES (2, N'Subject pin', 2, 1, 1), (3, N'Body pin', 2, 1, 1), (4, N'Both', 2, 1, 1), (5, N'Neither', 2, 1, 1);
            """);
        foreach (var scenario in new[] { "renamed", "first", "last", "subject", "body", "trailing subject", "trailing body", "hidden", "mixed" })
        {
            var first = scenario == "first";
            var stock = first || scenario == "last";
            var hidden = scenario == "hidden";
            string Subject(string value) => scenario switch { "subject" => "Edited", "trailing subject" => value + " ", _ => value };
            string Body(string value) => scenario switch { "body" => "Edited\r\n\t ", "trailing body" => value + " ", _ => value };
            var ownedSubject = Subject(first || scenario == "mixed" ? firstOwned : lastOwned);
            var ownedBody = Body(first ? firstBody : lastBody);
            await using var seed = new SqlCommand("""
                DELETE FROM asap.EmailTemplate WHERE OrganizationId <> 1;
                DELETE FROM asap.EmailTemplate WHERE TemplateKey IN (N'already_owned_pending', N'already_owned_closed', N'already_owned');
                UPDATE asap.EmailTemplate SET SubjectTemplate = @submission, BodyTemplate = @submissionBody, IsHidden = @hidden
                WHERE TemplateKey = N'suggestion_submitted';
                UPDATE asap.EmailTemplate SET SubjectTemplate = @purchase, BodyTemplate = @purchaseBody, IsHidden = @hidden
                WHERE TemplateKey = N'purchase_approved';
                INSERT INTO asap.EmailTemplate (OrganizationId, TemplateKey, DisplayName, SortOrder, SubjectTemplate, BodyTemplate, IsCustom, IsHidden)
                VALUES (1, N'already_owned', @name, 30, @owned, @ownedBody, 0, @hidden);
                INSERT INTO asap.EmailTemplate (OrganizationId, TemplateKey, SourceTemplateId, SortOrder, SubjectTemplate, BodyTemplate, IsCustom, IsHidden)
                SELECT pin.Org, t.TemplateKey, t.Id, t.SortOrder,
                    CASE WHEN pin.Org <> 3 THEN t.SubjectTemplate END,
                    CASE WHEN pin.Org = 4 THEN t.BodyTemplate WHEN pin.Org = 3 THEN N'Local' + NCHAR(13) + NCHAR(10) + N'  ' END,
                    0, CASE WHEN pin.Org = 3 THEN 1 ELSE 0 END
                FROM asap.EmailTemplate t CROSS JOIN (VALUES (2), (3), (4)) pin(Org)
                WHERE t.OrganizationId = 1 AND t.TemplateKey IN (N'already_owned', N'purchase_approved', N'suggestion_submitted');
                """, connection);
            seed.Parameters.AddWithValue("@submission", Subject(submission));
            seed.Parameters.AddWithValue("@submissionBody", Body(first ? firstSubmission : lastSubmission));
            seed.Parameters.AddWithValue("@purchase", Subject(purchase));
            seed.Parameters.AddWithValue("@purchaseBody", Body(first ? firstPurchase : lastPurchase));
            seed.Parameters.AddWithValue("@owned", ownedSubject);
            seed.Parameters.AddWithValue("@name", scenario == "renamed" ? "Custom label  " : "Already owned");
            seed.Parameters.AddWithValue("@ownedBody", ownedBody);
            seed.Parameters.AddWithValue("@hidden", hidden);
            await seed.ExecuteNonQueryAsync();
            var before = await ReadTemplatesAsync();
            Deploy();
            var after = await ReadTemplatesAsync();
            Assert.IsFalse(after.Any(row => row.Key == "already_owned" || row.OrganizationId == 5));
            foreach (var expected in BuiltInEmailTemplateExpectations.All.Where(item => item.Key is
                         "suggestion_submitted" or "purchase_approved" or "already_owned_pending" or "already_owned_closed"))
            {
                var split = expected.Key.StartsWith("already_owned_", StringComparison.Ordinal);
                var original = before.Single(row => row.OrganizationId == 1 && row.Key == (split ? "already_owned" : expected.Key));
                var system = after.Single(row => row.OrganizationId == 1 && row.Key == expected.Key);
                var upgrade = stock || !split && scenario is "mixed" or "renamed";
                Assert.AreEqual(upgrade ? expected.Subject : original.Subject, system.Subject, scenario + expected.Key);
                Assert.AreEqual(upgrade ? expected.Body : original.Body, system.Body, scenario + expected.Key);
                Assert.AreEqual(hidden, system.Hidden);
                Assert.AreEqual(split && scenario == "renamed" ? original.Name : expected.Name, system.Name);
                if (expected.Key != "already_owned_closed")
                {
                    Assert.AreEqual(original.Id, system.Id);
                }
                foreach (var pin in before.Where(row => row.SourceId == original.Id))
                {
                    var child = after.Single(row => row.OrganizationId == pin.OrganizationId && row.SourceId == system.Id);
                    Assert.AreEqual((expected.Key, pin.Subject, pin.Body, pin.Hidden), (child.Key, child.Subject, child.Body, child.Hidden));
                    if (expected.Key == "already_owned_pending")
                    {
                        Assert.AreEqual(pin.Id, child.Id);
                    }
                    if (!split)
                    {
                        Assert.AreEqual(pin, child);
                    }
                }
            }
            if (scenario is not ("last" or "body"))
            {
                continue;
            }
            // A reset must stay reset even if the other variant still has the old explicit pin.
            await ExecuteAsync(connection, """
                DELETE FROM asap.EmailTemplate WHERE OrganizationId = 2 AND TemplateKey = N'already_owned_closed';
                UPDATE asap.EmailTemplate SET BodyTemplate = NULL WHERE OrganizationId = 4 AND TemplateKey = N'already_owned_pending';
                UPDATE asap.EmailTemplate SET SubjectTemplate = N'Independent' WHERE OrganizationId = 1 AND TemplateKey = N'already_owned_pending';
                UPDATE asap.EmailTemplate SET BodyTemplate = N'Independent  ' WHERE OrganizationId = 4 AND TemplateKey = N'already_owned_closed';
                """);
            var diverged = await ReadTemplatesAsync();
            Deploy();
            CollectionAssert.AreEqual(diverged, await ReadTemplatesAsync(), scenario);
        }
    }
}
