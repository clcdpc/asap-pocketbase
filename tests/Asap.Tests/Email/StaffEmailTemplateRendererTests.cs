using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;

namespace Asap.Tests.Email;

[TestClass]
public sealed class StaffEmailTemplateRendererTests
{
    [TestMethod]
    [DataRow("{{submissionCount}}", null)]
    [DataRow("{{wrong}}", "wrong")]
    [DataRow("{{SubmissionCount}}", "SubmissionCount")]
    [DataRow("{{naïve}}", "naïve")]
    [DataRow("{{nai\u0308ve}}", "nai\u0308ve")]
    [DataRow("{{東京}}", "東京")]
    [DataRow("{{_1}}", "_1")]
    [DataRow("{{١}}", "١")]
    [DataRow("{{ǅʰ‿}}", "ǅʰ‿")]
    [DataRow("{{\u0308}}", "\u0308")]
    [DataRow("{{x-y}} {{ x }} {{x.y}} {{}}", null)]
    [DataRow("{{का}} {{Ⅳ}} {{²}} {{x\u200Cy\u200D}}", null)]
    [DataRow("{{𐐀}} {{x𐐀y}} {{𝟘}}", null)]
    [DataRow("{{\u088F}} {{\u1ACF}}", null)]
    [DataRow("Bonjour, café 東京 👋 {{submissionCount}} {{submissionItems}}", null)]
    [DataRow("{{x-y}}{{submissionCount}}{{naïve}}{{wrong}}", "naïve")]
    [DataRow("{wrong} {{wrong} wrong}} {{", null)]
    [DataRow("{{{wrong}}}", "wrong")]
    public void StaffPlaceholderValidationUsesCaseSensitiveDotNetWordTokens(string content, string? unsupported)
    {
        Assert.AreEqual(unsupported, StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(
            StaffEmailTemplateCatalog.WeeklySummary, content));
    }

    [TestMethod]
    [DataRow(StaffEmailTemplateCatalog.TitleAssignment)]
    [DataRow(StaffEmailTemplateCatalog.NewPatronRequest)]
    public void SuggestionTemplatesRenderOnlyApplicableSearchesBesideTheTitle(string key)
    {
        var stock = BuiltInEmailTemplateExpectations.Staff.Single(item => item.Key == key);
        var template = new EffectiveStaffEmailTemplate(key, stock.Subject, stock.Body, false);
        const string title = "Café & <Book> / #? O'Brien!";
        const string encoded = "Caf%C3%A9%20%26%20%3CBook%3E%20%2F%20%23%3F%20O%27Brien!";
        var providers = new EffectiveExternalSearchProvider[]
        {
            new(2, "both", true, "Both", "https://both.test/?title={{title}}&id={{identifier}}", 10),
            new(3, "local", true, "Search <Local> & partners", "https://local.test/?q={{title}}&lang=en", 20),
            new(1, "catalog_title_search", true, "Library catalog", "https://catalog.test/t/{{title}}#Café books|{{title}}|%7C", 0),
            new(4, "disabled", false, "Disabled", "https://disabled.test/", 30),
            new(5, "blank", true, "Empty URL", " ", 40),
            new(6, "empty-label", true, " ", "https://empty.test/", 50)
        };
        var links = StaffSearchProvider.Resolve(providers, title, null);
        var pathTitle = encoded.Replace("%27", "'");
        var catalog = $"https://catalog.test/t/{pathTitle}#Caf%C3%A9%20books|{pathTitle}|%7C";
        var local = "https://local.test/?q=" + encoded;
        CollectionAssert.AreEqual(new[] { new StaffResearchLink("Library catalog", catalog),
            new StaffResearchLink("Search <Local> & partners", local + "&lang=en") }, links.ToArray());
        var request = new StaffEmailRequestValues(2, "https://staff.example.org/staff/", "Casey", null, null,
            "Local", "17", null, "suggestion", null, title, null, "Print", links);
        var mail = StaffEmailTemplateRenderer.RenderRequest(template, request);
        StringAssert.Contains(mail.BodyText, $"Title: {title}\nLibrary catalog: {catalog}\nSearch <Local> & partners: {local}&lang=en\nFormat: Print");
        StringAssert.Contains(mail.BodyHtml, $"<a href=\"{System.Text.Encodings.Web.HtmlEncoder.Default.Encode(catalog)}\">Library catalog</a> · <a href=\"{local}&amp;lang=en\">Search &lt;Local&gt; &amp; partners</a><br>Format: Print");
        StringAssert.Contains(mail.BodyHtml, "<a href=\"https://staff.example.org/staff/?request=17&amp;stage=suggestion&amp;scope=2\">View request in ASAP</a>");
        var empty = StaffEmailTemplateRenderer.RenderRequest(template, request with { ResearchLinks = [] });
        StringAssert.Contains(empty.BodyText, $"Title: {title}\nFormat: Print");
        Assert.IsFalse(empty.BodyHtml.Contains(" · "));
        var withIdentifier = StaffSearchProvider.Resolve(providers, title, " A/B ");
        Assert.AreEqual(new StaffResearchLink("Both", $"https://both.test/?title={encoded}&id=A%2FB"), withIdentifier[1]);
    }

    [TestMethod]
    public void BadResearchTemplatesLeaveOtherSearchesAvailable()
    {
        string[] invalid = ["javascript:{{title}}", "https://user:pass@host.test/{{title}}",
            "https://{{title}}.test/path", "https:///x", "https://[broken/path", "https://site.test/\\x",
            "http://192.168.1.300/search?q={{title}}", "https://catalog.123/?q={{title}}",
            "https://site.test/?q={{patronId}}", "https://site.test/?q={{title}", "https://site.test/\tx"];
        var providers = invalid.Select((url, i) => new EffectiveExternalSearchProvider(i, "bad", true, "Bad", url, i))
            .Append(new(20, "catalog_title_search", true, "BIB", "https://bad.test/bib/123", 20))
            .Append(new(21, "catalog_title_search", true, "Both", "https://bad.test/{{title}}/{{identifier}}", 21))
            .Append(new(22, "title", true, "Title", "https://192.0.2.1/?q={{title}}", 22));
        CollectionAssert.AreEqual(new[] { new StaffResearchLink("Title", "https://192.0.2.1/?q=Book") },
            StaffSearchProvider.Resolve(providers, "Book", "123").ToArray());
        Assert.AreEqual("researchLinks", StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(
            StaffEmailTemplateCatalog.PurchaseReminder, "{{researchLinks}}"));
    }

    [TestMethod]
    [DataRow("\n")]
    [DataRow("\r\n")]
    [DataRow("\r")]
    public void CustomBodyPreservesSpacingAndEncodesMultilineValues(string newline)
    {
        var title = new string('X', 500) + "&" + newline + "<next>";
        var id = new string('3', 150);
        var template = new EffectiveStaffEmailTemplate(StaffEmailTemplateCatalog.NewPatronRequest, " \tSubject:" + newline + "{{title}}\0 ",
            "<Notice>\\n" + newline + "Title: {{title}}" + newline + "Author / creator: {{author}}" + newline +
            "Format: {{format}}" + newline + newline + "View request in ASAP: {{requestUrl}}", false);
        var values = new StaffEmailRequestValues(2, "https://staff.example.org/staff/", null, null, null, null,
            id, null, "suggestion", null, title, "", null);
        var mail = StaffEmailTemplateRenderer.RenderRequest(template, values);
        var url = $"https://staff.example.org/staff/?request={id}&stage=suggestion&scope=2";
        Assert.AreEqual("Subject: " + new string('X', 500) + "& <next>", mail.Subject);
        Assert.AreEqual("<Notice>\n\nTitle: " + title.ReplaceLineEndings("\n") + "\n\nView request in ASAP: " + url, mail.BodyText);
        Assert.AreEqual("&lt;Notice&gt;<br><br>Title: " + new string('X', 500) + "&amp;<br>&lt;next&gt;<br><br>" +
            $"<a href=\"{url.Replace("&", "&amp;")}\">View request in ASAP</a>", mail.BodyHtml);
    }

    [TestMethod]
    public void RequestTemplatesUseStaffTokensTypedScopedLinksAndSafeHtml()
    {
        var template = new EffectiveStaffEmailTemplate(
            StaffEmailTemplateCatalog.TitleAssignment,
            "{{recipientName}}: {{title}}",
            "{{actorName}} assigned {{title}} by {{author}}. {{requestUrl}} {{name}} {{unknown}}",
            false);
        var values = new StaffEmailRequestValues(
            LibraryOrganizationId: 2,
            StaffUrl: "https://staff.example.org/staff/",
            RecipientName: "Casey Staff",
            ActorName: "Morgan Staff",
            AssigneeName: "Casey Staff",
            LibraryName: "Library Two",
            RequestId: "9007199254740993",
            TaskId: null,
            RequestStage: RequestStatus.Suggestion,
            BibId: null,
            Title: "<script>alert('x')</script> & book",
            Author: null,
            Format: "Print");

        var rendered = StaffEmailTemplateRenderer.RenderRequest(template, values);

        Assert.AreEqual("Casey Staff: <script>alert('x')</script> & book", rendered.Subject);
        StringAssert.Contains(rendered.BodyText!, "Morgan Staff assigned <script>alert('x')</script> & book by .");
        StringAssert.Contains(rendered.BodyText!,
            "https://staff.example.org/staff/?request=9007199254740993&stage=suggestion&scope=2");
        StringAssert.Contains(rendered.BodyText!, "{{name}} {{unknown}}");
        Assert.IsFalse(rendered.BodyHtml!.Contains("<script>", StringComparison.OrdinalIgnoreCase));
        StringAssert.Contains(rendered.BodyHtml,
            "&lt;script&gt;alert(");
        StringAssert.Contains(rendered.BodyHtml, "&lt;/script&gt; &amp; book");
        StringAssert.Contains(rendered.BodyHtml,
            "<a href=\"https://staff.example.org/staff/?request=9007199254740993&amp;stage=suggestion&amp;scope=2\">View request in ASAP</a>");
    }

    [TestMethod]
    public void AdditionalCopyLinksKeepTaskIdentityAndInvalidStaffUrlsDoNotInventAHost()
    {
        var template = new EffectiveStaffEmailTemplate(
            StaffEmailTemplateCatalog.AdditionalCopyAssignment,
            "Task {{taskId}} for {{title}}",
            "{{requestUrl}}",
            false);
        var values = new StaffEmailRequestValues(
            LibraryOrganizationId: 2,
            StaffUrl: "https://staff.example.org/staff/",
            RecipientName: "Casey Staff",
            ActorName: "Morgan Staff",
            AssigneeName: "Casey Staff",
            LibraryName: "Library Two",
            RequestId: "9007199254740993",
            TaskId: "9007199254740993",
            RequestStage: RequestStatus.OutstandingPurchase,
            BibId: "123456",
            Title: "Extra copy",
            Author: "Example Author",
            Format: "Print");

        var rendered = StaffEmailTemplateRenderer.RenderRequest(template, values);

        StringAssert.Contains(rendered.BodyText!,
            "https://staff.example.org/staff/?request=9007199254740993&stage=additional_copies&scope=2");
        Assert.IsFalse(rendered.BodyText!.Contains("stage=outstanding_purchase", StringComparison.Ordinal));
        StringAssert.Contains(rendered.BodyHtml, "&amp;stage=additional_copies&amp;scope=2\">View additional-copy task in ASAP</a>");

        var invalid = StaffEmailTemplateRenderer.RenderRequest(template, values with { StaffUrl = "//attacker.example/" });

        Assert.AreEqual(string.Empty, invalid.BodyText);
        Assert.IsFalse(invalid.BodyText.Contains("attacker.example", StringComparison.Ordinal));
        Assert.AreEqual(string.Empty, invalid.BodyHtml);
    }

    [TestMethod]
    public void WeeklyTemplatesUseDataScopeAndKeepPerItemTypeLibraryAndLargeIdLinks()
    {
        var template = new EffectiveStaffEmailTemplate(
            StaffEmailTemplateCatalog.WeeklySummary,
            "{{libraryName}} {{submissionCount}}",
            "{{periodStart}}–{{periodEnd}}\n{{submissionItems}}\n{{purchaseItems}}\n{{additionalCopyItems}}\n" +
            "{{submissionQueueUrl}}\n{{purchaseQueueUrl}}\n{{additionalCopiesQueueUrl}}",
            false);
        var overlappingId = "9007199254740993";
        var summary = new StaffEmailWeeklyValues(
            DataScopeOrganizationId: 2,
            StaffUrl: "https://staff.example.org/staff/",
            RecipientName: "Casey <Staff>",
            LibraryName: "Library Two",
            PeriodStartLocal: new DateTime(2026, 11, 5),
            PeriodEndLocal: new DateTime(2026, 11, 12),
            SubmissionCount: 4,
            SubmissionItems: [new(overlappingId, 2, "<Submission & title>", "Author <script>", null, false, RequestStatus.Suggestion)],
            PurchaseCount: 2,
            PurchaseItems: [new(overlappingId, 3, "Purchase title", "Creator", null, false, RequestStatus.OutstandingPurchase)],
            AdditionalCopyCount: 3,
            AdditionalCopyItems: [new(overlappingId, 2, "Copy title", null, "123456", true, "additional_copies")]);

        var rendered = StaffEmailTemplateRenderer.RenderWeekly(template, summary);

        Assert.AreEqual("Library Two 4", rendered.Subject);
        StringAssert.Contains(rendered.BodyText!, "2026-11-05–2026-11-11");
        StringAssert.Contains(rendered.BodyText!,
            $"request={overlappingId}&stage=suggestion&scope=2");
        StringAssert.Contains(rendered.BodyText!,
            $"request={overlappingId}&stage=outstanding_purchase&scope=3");
        StringAssert.Contains(rendered.BodyText!,
            $"request={overlappingId}&stage=additional_copies&scope=2");
        StringAssert.Contains(rendered.BodyText!, "https://staff.example.org/staff/?stage=submitted&scope=2");
        StringAssert.Contains(rendered.BodyText!, "https://staff.example.org/staff/?stage=purchased_waiting_for_bib&scope=2");
        StringAssert.Contains(rendered.BodyText!, "https://staff.example.org/staff/?stage=additional_copies&scope=2");
        Assert.IsFalse(rendered.BodyHtml!.Contains("<script>", StringComparison.OrdinalIgnoreCase));
        StringAssert.Contains(rendered.BodyHtml, "&lt;Submission &amp; title&gt;");
        StringAssert.Contains(rendered.BodyHtml,
            $"href=\"https://staff.example.org/staff/?request={overlappingId}&amp;stage=suggestion&amp;scope=2\"");
        StringAssert.Contains(rendered.BodyHtml, $">View request {overlappingId} in ASAP</a>");
        StringAssert.Contains(rendered.BodyHtml, $">View additional-copy task {overlappingId} in ASAP</a>");
        StringAssert.Contains(rendered.BodyHtml, ">View new submissions</a>");
        StringAssert.Contains(rendered.BodyHtml, ">View purchases awaiting BIBs</a>");
        StringAssert.Contains(rendered.BodyHtml, ">View Additional copies</a>");

        var empty = StaffEmailTemplateRenderer.RenderWeekly(template, summary with
        {
            SubmissionCount = 0, SubmissionItems = [], PurchaseCount = 0, PurchaseItems = [],
            AdditionalCopyCount = 0, AdditionalCopyItems = []
        });
        StringAssert.Contains(empty.BodyText, "\nNone\nNone\nNone\n");
        StringAssert.Contains(empty.BodyHtml, "<br>None<br>None<br>None<br>");

        var allLibraries = StaffEmailTemplateRenderer.RenderWeekly(template, summary with
        {
            DataScopeOrganizationId = LibraryScope.SystemOrganizationId,
            LibraryName = null
        });
        Assert.AreEqual("All libraries 4", allLibraries.Subject);
        StringAssert.Contains(allLibraries.BodyText!, "?stage=submitted&scope=system");
        StringAssert.Contains(allLibraries.BodyText!, $"request={overlappingId}&stage=outstanding_purchase&scope=3");

        var invalidUrl = StaffEmailTemplateRenderer.RenderWeekly(template, summary with { StaffUrl = "//attacker.example/" });
        Assert.IsFalse(invalidUrl.BodyText!.Contains("attacker.example", StringComparison.Ordinal));
        Assert.IsFalse(invalidUrl.BodyText.Contains("https://staff.example.org", StringComparison.Ordinal));
    }

    [TestMethod]
    public void StaffPlaceholderCatalogKeepsPatronAndTaskCapabilitiesSeparate()
    {
        CollectionAssert.DoesNotContain(StaffEmailTemplateCatalog.SupportedPlaceholderKeys(StaffEmailTemplateCatalog.TitleAssignment).ToArray(), "name");
        CollectionAssert.DoesNotContain(StaffEmailTemplateCatalog.SupportedPlaceholderKeys(StaffEmailTemplateCatalog.TitleAssignment).ToArray(), "taskId");
        CollectionAssert.DoesNotContain(StaffEmailTemplateCatalog.SupportedPlaceholderKeys(StaffEmailTemplateCatalog.AdditionalCopyReminder).ToArray(), "assigneeName");
        CollectionAssert.Contains(StaffEmailTemplateCatalog.SupportedPlaceholderKeys(StaffEmailTemplateCatalog.AdditionalCopyAssignment).ToArray(), "taskId");
        CollectionAssert.Contains(StaffEmailTemplateCatalog.SupportedPlaceholderKeys(StaffEmailTemplateCatalog.AdditionalCopyAssignment).ToArray(), "assigneeName");
        StringAssert.Contains(StaffEmailTemplateCatalog.Find(StaffEmailTemplateCatalog.TitleAssignment)!.Placeholders
            .Single(item => item.Key == "requestUrl").Example, "stage=suggestion");
        StringAssert.Contains(StaffEmailTemplateCatalog.Find(StaffEmailTemplateCatalog.PurchaseReminder)!.Placeholders
            .Single(item => item.Key == "requestUrl").Example, "stage=outstanding_purchase");
        StringAssert.Contains(StaffEmailTemplateCatalog.Find(StaffEmailTemplateCatalog.AdditionalCopyReminder)!.Placeholders
            .Single(item => item.Key == "requestUrl").Example, "stage=additional_copies");
        Assert.AreEqual("name", StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(
            StaffEmailTemplateCatalog.TitleAssignment, "Hello {{name}}"));
        Assert.AreEqual("assigneeName", StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(
            StaffEmailTemplateCatalog.AdditionalCopyReminder, "Assigned to {{assigneeName}}"));
        Assert.IsNull(StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(
            StaffEmailTemplateCatalog.AdditionalCopyAssignment, "Task {{taskId}}: {{requestUrl}}"));
    }
}
