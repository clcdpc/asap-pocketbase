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
    [DataRow(StaffEmailTemplateCatalog.AutomaticAssignment)]
    [DataRow(StaffEmailTemplateCatalog.PurchaseReminder)]
    public void RequestDefaultsRenderOnlyApplicableSearchesAfterTheScopedLink(string key)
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
        var links = StaffSearchProvider.Resolve(providers, title, null, null);
        var pathTitle = encoded.Replace("%27", "'");
        var catalog = $"https://catalog.test/t/{pathTitle}#Caf%C3%A9%20books|{pathTitle}|%7C";
        var local = "https://local.test/?q=" + encoded;
        CollectionAssert.AreEqual(new[] { new StaffResearchLink("Library catalog", catalog),
            new StaffResearchLink("Search <Local> & partners", local + "&lang=en") }, links.ToArray());
        var stage = key == StaffEmailTemplateCatalog.PurchaseReminder ? "outstanding_purchase" : "suggestion";
        var request = new StaffEmailRequestValues(2, "https://staff.example.org/staff/", "Casey", null, null,
            "Local", "17", null, stage, null, title, null, "Print", links);
        var mail = StaffEmailTemplateRenderer.RenderRequest(template, request);
        var label = key switch
        {
            StaffEmailTemplateCatalog.NewPatronRequest => "Review suggestion in ASAP",
            StaffEmailTemplateCatalog.PurchaseReminder => "Open purchase in ASAP",
            _ => "Open request in ASAP"
        };
        StringAssert.Contains(mail.BodyText, $"Title: {title}\nFormat: Print");
        StringAssert.EndsWith(mail.BodyText, $"{label}: https://staff.example.org/staff/?request=17&stage={stage}&scope=2\nLibrary catalog: {catalog}\nSearch <Local> & partners: {local}&lang=en");
        StringAssert.EndsWith(mail.BodyHtml, $"<a href=\"https://staff.example.org/staff/?request=17&amp;stage={stage}&amp;scope=2\">{label}</a><br>" +
            $"<a href=\"{System.Text.Encodings.Web.HtmlEncoder.Default.Encode(catalog)}\">Library catalog</a> · <a href=\"{local}&amp;lang=en\">Search &lt;Local&gt; &amp; partners</a>");
        var empty = StaffEmailTemplateRenderer.RenderRequest(template, request with { ResearchLinks = [] });
        StringAssert.Contains(empty.BodyText, $"Title: {title}\nFormat: Print");
        Assert.IsFalse(empty.BodyHtml.Contains(" · "));
        var withIdentifier = StaffSearchProvider.Resolve(providers, title, " A/B ", null);
        Assert.AreEqual(new StaffResearchLink("Both", $"https://both.test/?title={encoded}&id=A%2FB"), withIdentifier[1]);
    }

    [TestMethod]
    public void ResearchLinksTrimEachItemFieldAndOmitOnlyIncompleteSearches()
    {
        EffectiveExternalSearchProvider[] providers =
        [
            new(1, "catalog_title_search", true, "Catalog", "https://catalog.test/?q={{title}}&id={{identifier}}&by={{author}}", 0),
            new(2, "by", true, "By", "https://search.test/?by={{author}}", 1),
            new(3, "id", true, "ID", "https://search.test/?id={{identifier}}", 2),
            new(4, "title", true, "Title", "https://search.test/?q={{title}}", 3)
        ];
        const string title = " Example title ", identifier = " 012345678X ", author = " O'Brien & D’Arcy ";
        var catalog = new StaffResearchLink("Catalog", "https://catalog.test/?q=Example%20title&id=012345678X&by=O%27Brien%20%26%20D%E2%80%99Arcy");
        var by = new StaffResearchLink("By", "https://search.test/?by=O%27Brien%20%26%20D%E2%80%99Arcy");
        var id = new StaffResearchLink("ID", "https://search.test/?id=012345678X");
        var book = new StaffResearchLink("Title", "https://search.test/?q=Example%20title");
        CollectionAssert.AreEqual(new[] { catalog, by, id, book }, StaffSearchProvider.Resolve(providers, title, identifier, author).ToArray());
        CollectionAssert.AreEqual(new[] { id, book }, StaffSearchProvider.Resolve(providers, title, identifier, " ").ToArray());
        CollectionAssert.AreEqual(new[] { id, book }, StaffSearchProvider.Resolve(providers, title, identifier, "\u0085").ToArray());
        CollectionAssert.AreEqual(new[] { by, id }, StaffSearchProvider.Resolve(providers, "", identifier, author).ToArray());
        CollectionAssert.AreEqual(new[] { by, book }, StaffSearchProvider.Resolve(providers, title, null, author).ToArray());
    }

    [TestMethod]
    public void BadResearchTemplatesLeaveOtherSearchesAvailable()
    {
        string[] invalid = ["javascript:{{title}}", "https://user:pass@host.test/{{title}}",
            "https://{{title}}.test/path", "https:///x", "https://[broken/path", "https://site.test/\\x",
            "http://192.168.1.300/search?q={{title}}", "https://catalog.123/?q={{title}}",
            "https://site.test/?q={{patronId}}", "https://site.test/?q={{title}", "https://site.test/\tx",
            "https://{{author}}.test/", "https://site.test/{{author}}/{{barcode}}"];
        var providers = invalid.Select((url, i) => new EffectiveExternalSearchProvider(i, "bad", true, "Bad", url, i))
            .Append(new(20, "catalog_title_search", true, "Static", "https://catalog.test/bib/123", 20))
            .Append(new(21, "catalog_title_search", true, "Both", "https://catalog.test/{{title}}/{{identifier}}", 21))
            .Append(new(22, "title", true, "Title", "https://192.0.2.1/?q={{title}}", 22));
        CollectionAssert.AreEqual(new[] { new StaffResearchLink("Static", "https://catalog.test/bib/123"),
            new StaffResearchLink("Both", "https://catalog.test/Book/123"),
            new StaffResearchLink("Title", "https://192.0.2.1/?q=Book") },
            StaffSearchProvider.Resolve(providers, "Book", "123", "Someone").ToArray());
        Assert.AreEqual("researchLinks", StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(
            StaffEmailTemplateCatalog.WeeklySummary, "{{researchLinks}}"));
    }

    [TestMethod]
    [DataRow("staff_title_assignment", "submissionDate assignmentDate daysOpen autoHold leapBibUrl")]
    [DataRow("staff_new_patron_request", "submissionDate autoHold assignmentStatus")]
    [DataRow("staff_automatic_assignment", "submissionDate")]
    [DataRow("staff_purchase_reminder", "submissionDate daysOpen leapBibUrl")]
    [DataRow("staff_additional_copy_assignment", "taskCreatedDate assignmentDate daysOpen leapBibUrl")]
    [DataRow("staff_additional_copy_reminder", "taskCreatedDate daysOpen leapBibUrl")]
    public void StaffItemFieldsAreOfferedAndValidatedOnlyForTheirOwnWorkflows(string key, string extra)
    {
        var expected = ("identifier publication researchLinks " + extra).Split(' ');
        if (key == "staff_automatic_assignment")
        {
            Assert.AreEqual("actorName", StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(key, "{{actorName}}"));
        }
        foreach (var field in "identifier publication researchLinks submissionDate taskCreatedDate assignmentDate daysOpen autoHold leapBibUrl assignmentStatus".Split(' '))
        {
            var token = "{{" + field + "}}";
            Assert.AreEqual(expected.Contains(field) ? null : field, StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(key, token));
            Assert.AreEqual(field, StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(StaffEmailTemplateCatalog.WeeklySummary, token));
        }
        var missing = StaffEmailTemplateRenderer.RenderRequest(new(key, "Subject",
            "Start\n" + string.Join("\n", expected.Where(field => field != "researchLinks").Select(field => "Label: {{" + field + "}}")) +
            "\n{{researchLinks}}\n\nEnd", false), new(2, null, null, null, null, null, null, null, null, null, null, null, null));
        Assert.AreEqual("Start\n\nEnd", missing.BodyText);
        Assert.AreEqual("Start<br><br>End", missing.BodyHtml);
    }

    [TestMethod]
    public void LeapLinksRequireMatchingEvidenceAndASafeBibliographicPattern()
    {
        var template = new EffectiveStaffEmailTemplate(StaffEmailTemplateCatalog.AdditionalCopyAssignment,
            "{{identifier}}", "Edition: {{publication}}\nISBN: {{identifier}}\nRelated: {{requestId}}\n" +
                "Check & open: {{leapBibUrl}}\nTask: {{requestUrl}}", false);
        var item = new StaffEmailRequestValues(2, "https://staff.example.org/staff/", null, null, null, null,
            null, "37", "additional_copies", "324", "Title", null, null)
        {
            Identifier = "000123456789", Publication = "Fall <2027>", TrustedBibId = 324,
            LeapBibUrlPattern = "https://leap.example.test/#bib/{{bibid}}/{{bibid}}"
        };
        const string url = "https://leap.example.test/#bib/324/324";
        const string taskUrl = "https://staff.example.org/staff/?request=37&stage=additional_copies&scope=2";
        const string htmlLink = "<a href=\"https://staff.example.org/staff/?request=37&amp;stage=additional_copies&amp;scope=2\">Task</a>";
        var rendered = StaffEmailTemplateRenderer.RenderRequest(template, item);
        Assert.AreEqual("000123456789", rendered.Subject);
        Assert.AreEqual($"Edition: Fall <2027>\nISBN: 000123456789\nCheck & open: {url}\nTask: {taskUrl}", rendered.BodyText);
        Assert.AreEqual($"Edition: Fall &lt;2027&gt;<br>ISBN: 000123456789<br><a href=\"{url}\">Check &amp; open</a><br>{htmlLink}", rendered.BodyHtml);
        var mapped = StaffEmailTemplateRenderer.RenderRequest(template,
            item with { LeapBibUrlPattern = "https://leap\uFEFF.example.test/#bib/{{bibid}}/{{bibid}}" });
        Assert.AreEqual(rendered.BodyText, mapped.BodyText);
        Assert.AreEqual(rendered.BodyHtml, mapped.BodyHtml);
        foreach (var suffix in new[] { "\uFEFF", "%EF%BB%BF" })
        {
            var literal = StaffEmailTemplateRenderer.RenderRequest(template,
                item with { LeapBibUrlPattern = item.LeapBibUrlPattern + suffix });
            Assert.AreEqual(rendered.BodyText.Replace(url, url + "%EF%BB%BF", StringComparison.Ordinal), literal.BodyText);
            Assert.AreEqual(rendered.BodyHtml.Replace(url, url + "%EF%BB%BF", StringComparison.Ordinal), literal.BodyHtml);
        }
        foreach (var invalid in new[] { item with { TrustedBibId = null }, item with { TrustedBibId = 325 },
            item with { BibId = "0", TrustedBibId = 0 }, item with { LeapBibUrlPattern = null },
            item with { LeapBibUrlPattern = "javascript:{{bibid}}" }, item with { LeapBibUrlPattern = "https://test/{{patron-id}}/{{bibid}}" },
            item with { LeapBibUrlPattern = "https://test/{{bibid}}?item={{title}}" },
            item with { LeapBibUrlPattern = "https://test/{{bibid}}?item={{identifier}}" },
            item with { LeapBibUrlPattern = "https://test/{{{bibid}}}" },
            item with { LeapBibUrlPattern = "https://leap..example.test/#bib/{{bibid}}" },
            item with { LeapBibUrlPattern = "https://leap.０/#bib/{{bibid}}" },
            item with { LeapBibUrlPattern = "https://xn--abc.test/#bib/{{bibid}}" },
            item with { LeapBibUrlPattern = "https://[::ffff:192.0.2.012]/#bib/{{bibid}}" },
            item with { LeapBibUrlPattern = "https://[::ffff:192.0.2.09]/#bib/{{bibid}}" },
            item with { LeapBibUrlPattern = "https://leap\u200E.example.test/#bib/{{bibid}}" },
            item with { LeapBibUrlPattern = "https://leap\uFF20.example.test/#bib/{{bibid}}" },
            item with { LeapBibUrlPattern = "https://{{bibid}}.test/" }, item with { LeapBibUrlPattern = "https://user@host/{{bibid}}" },
            item with { LeapBibUrlPattern = "https://host.test/no-token" } })
        {
            var omitted = StaffEmailTemplateRenderer.RenderRequest(template, invalid);
            Assert.AreEqual("Edition: Fall <2027>\nISBN: 000123456789\nTask: " + taskUrl, omitted.BodyText);
            Assert.AreEqual("Edition: Fall &lt;2027&gt;<br>ISBN: 000123456789<br>" + htmlLink, omitted.BodyHtml);
        }
    }

    [TestMethod]
    public void LeapResearchContextOmitsUnusableStoredPatterns()
    {
        foreach (var pattern in new[] { "https://leap..example.test/#bib/{{bibid}}", "https://leap.０/#bib/{{bibid}}",
            "https://leap\u200E.example.test/#bib/{{bibid}}", "https://leap\uFF20.example.test/#bib/{{bibid}}",
            "https://leap\uFF0F.example.test/#bib/{{bibid}}", "https://leap\uFF1A8443/#bib/{{bibid}}",
            "https://leap\uFF03.example.test/#bib/{{bibid}}", "https://leap\u202E.example.test/#bib/{{bibid}}",
            "https://[::1]x/#bib/{{bibid}}",
            "https://[::ffff:192.0.2.09]/#bib/{{bibid}}", "https://[::ffff:192.0.2.012]/#bib/{{bibid}}",
            "https://[2001:db8::019.0.2.12]:8443/#bib/{{bibid}}",
            "https://xn--abc.test/#bib/{{bibid}}", "https://test/{{bibid}}?item={{title}}" })
        {
            Assert.IsNull(new StaffResearchContext(pattern, null, null).LeapBibUrlPattern, pattern);
            Assert.IsNull(StaffSearchProvider.LeapBibUrl(pattern, 75), pattern);
        }
        const string international = "https://bücher.example./{{bibid}}";
        Assert.AreEqual(international, new StaffResearchContext(international, null, null).LeapBibUrlPattern);
        Assert.AreEqual("xn--bcher-kva.example.", new Uri(StaffSearchProvider.LeapBibUrl(international, 75)!).IdnHost);
        Assert.AreEqual("https://xn--bcher-kva.example:8443/75?q=75#bib/75%EF%BB%BF",
            StaffSearchProvider.LeapBibUrl("https://bücher\uFEFF.example:8443/{{bibid}}?q={{bibid}}#bib/{{bibid}}\uFEFF", 75));
        Assert.AreEqual("http://[::1]:8080/75", StaffSearchProvider.LeapBibUrl("http://[::1]:8080/{{bibid}}", 75));
        Assert.AreEqual("https://[::ffff:192.0.2.12]/75", StaffSearchProvider.LeapBibUrl("https://[::ffff:192.0.2.12]/{{bibid}}", 75));
        Assert.AreEqual("https://127.0.0.1/75", StaffSearchProvider.LeapBibUrl("https://127.0.0.1/{{bibid}}", 75));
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
    public void CustomTaskLinesUseTheEditedTextAndDropOnlyUnavailableDetailsAndLinks()
    {
        var template = new EffectiveStaffEmailTemplate(StaffEmailTemplateCatalog.AdditionalCopyReminder, "{{recipientName}}",
            "Task: {{taskId}}\r\nWritten by: {{author}}\r\nMedia & type: {{format}}\r\nCatalog: {{bibId}}\r\n" +
            "Related request: {{requestId}}\r\n\r\nOpen task in ASAP: {{requestUrl}}\r\nEnd", false);
        var task = new StaffEmailRequestValues(3, "https://staff.example.org/staff/", null, null, null,
            "Library", "17", "24", "suggestion", "45", "Book", "A & B", "<Print>");
        const string url = "https://staff.example.org/staff/?request=24&stage=additional_copies&scope=3";
        const string anchor = "<a href=\"https://staff.example.org/staff/?request=24&amp;stage=additional_copies&amp;scope=3\">Open task in ASAP</a>";

        var complete = StaffEmailTemplateRenderer.RenderRequest(template, task);
        Assert.AreEqual("Staff member", complete.Subject);
        Assert.AreEqual("Task: 24\nWritten by: A & B\nMedia & type: <Print>\nCatalog: 45\nRelated request: 17\n\n" +
            "Open task in ASAP: " + url + "\nEnd", complete.BodyText);
        Assert.AreEqual("Task: 24<br>Written by: A &amp; B<br>Media &amp; type: &lt;Print&gt;<br>Catalog: 45<br>" +
            "Related request: 17<br><br>" + anchor + "<br>End", complete.BodyHtml);

        var unlinked = task with { RequestId = null, Author = " \u00A0 ", Format = "", BibId = null };
        var missing = StaffEmailTemplateRenderer.RenderRequest(template, unlinked);
        Assert.AreEqual("Task: 24\n\nOpen task in ASAP: " + url + "\nEnd", missing.BodyText);
        Assert.AreEqual("Task: 24<br><br>" + anchor + "<br>End", missing.BodyHtml);

        var unavailable = StaffEmailTemplateRenderer.RenderRequest(template, unlinked with { StaffUrl = null });
        Assert.AreEqual("Task: 24\n\nEnd", unavailable.BodyText);
        Assert.AreEqual("Task: 24<br><br>End", unavailable.BodyHtml);
    }

    [TestMethod]
    public void OnlyStandaloneLabelsReplaceLinkWordingOrOmitDetails()
    {
        var template = new EffectiveStaffEmailTemplate(StaffEmailTemplateCatalog.TitleAssignment, "Go: {{requestUrl}}",
            "Lire: <ici> & \"là\":\t{{requestUrl}}  \nWritten by:\t{{author}} \n" +
            "Written by {{author}}\nBy: {{author}}.\n{{author}} and: {{author}}\n{{title}}: {{requestUrl}}\n" +
            "See: {{requestUrl}} today\n{{unknown}}: {{author}}\nSearch: {{researchLinks}}", false);
        var values = new StaffEmailRequestValues(2, "https://staff.example.org/staff/", null, null, null, null,
            "17", null, "suggestion", null, "Book", null, null, [new("Local & partners", "https://catalog.test/")]);
        const string url = "https://staff.example.org/staff/?request=17&stage=suggestion&scope=2";
        const string start = "<a href=\"https://staff.example.org/staff/?request=17&amp;stage=suggestion&amp;scope=2\">";
        const string inline = start + "View request in ASAP</a>";

        var mail = StaffEmailTemplateRenderer.RenderRequest(template, values);
        Assert.AreEqual("Go: " + url, mail.Subject);
        Assert.AreEqual("Lire: <ici> & \"là\":\t" + url + "  \nWritten by \nBy: .\n and: \nBook: " + url +
            "\nSee: " + url + " today\n{{unknown}}: \nSearch: Local & partners: https://catalog.test/", mail.BodyText);
        Assert.AreEqual(start + "Lire: &lt;ici&gt; &amp; &quot;l&#xE0;&quot;</a><br>Written by <br>By: .<br> and: <br>Book: " + inline +
            "<br>See: " + inline + " today<br>{{unknown}}: <br>Search: <a href=\"https://catalog.test/\">Local &amp; partners</a>", mail.BodyHtml);
    }

    [TestMethod]
    public void CustomWeeklyLabelsPreserveScopeAndZeroCountsAndOmitUnavailableLinks()
    {
        var template = new EffectiveStaffEmailTemplate(StaffEmailTemplateCatalog.WeeklySummary, "Weekly",
            "Total: {{submissionCount}}\nView suggestions: {{submissionQueueUrl}}\nView purchases: {{purchaseQueueUrl}}\n" +
            "View additional-copy tasks: {{additionalCopiesQueueUrl}}\n\nRecent: {{submissionItems}}", false);
        var summary = new StaffEmailWeeklyValues(LibraryScope.SystemOrganizationId, "https://staff.example.org/staff/",
            null, null, new DateTime(2026, 11, 5), new DateTime(2026, 11, 12), 0, [], 0, [], 0, [], new(0, 0, null), new(0, 0, null));

        var weekly = StaffEmailTemplateRenderer.RenderWeekly(template, summary);
        Assert.AreEqual("Total: 0\nView suggestions: https://staff.example.org/staff/?stage=submitted&scope=system\n" +
            "View purchases: https://staff.example.org/staff/?stage=purchased_waiting_for_bib&scope=system\n" +
            "View additional-copy tasks: https://staff.example.org/staff/?stage=additional_copies&scope=system\n\nRecent: None",
            weekly.BodyText);
        Assert.AreEqual("Total: 0<br><a href=\"https://staff.example.org/staff/?stage=submitted&amp;scope=system\">View suggestions</a><br>" +
            "<a href=\"https://staff.example.org/staff/?stage=purchased_waiting_for_bib&amp;scope=system\">View purchases</a><br>" +
            "<a href=\"https://staff.example.org/staff/?stage=additional_copies&amp;scope=system\">View additional-copy tasks</a><br><br>Recent: None",
            weekly.BodyHtml);

        var unavailable = StaffEmailTemplateRenderer.RenderWeekly(template, summary with { StaffUrl = "//invalid.test/" });
        Assert.AreEqual("Total: 0\n\nRecent: None", unavailable.BodyText);
        Assert.AreEqual("Total: 0<br><br>Recent: None", unavailable.BodyHtml);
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

        var unavailable = StaffEmailTemplateRenderer.RenderRequest(
            template with { Body = "Start\n{{requestUrl}}\n\nSee {{requestUrl}} here\nEnd" },
            values with { StaffUrl = null });
        Assert.AreEqual("Start\n\nSee  here\nEnd", unavailable.BodyText);
        Assert.AreEqual("Start<br><br>See  here<br>End", unavailable.BodyHtml);
    }

    [TestMethod]
    public void WeeklyWorkloadIsWeeklyOnlyAndOmitsMissingStandaloneAgesWithoutLosingZerosOrProse()
    {
        const string counts = "{{myAssignedSubmissionCount}}/{{unassignedSubmissionCount}} " +
            "{{myAssignedAdditionalCopyCount}}/{{unassignedAdditionalCopyCount}}";
        const string ages = "{{oldestSubmissionDays}}/{{oldestAdditionalCopyDays}}";
        var template = new EffectiveStaffEmailTemplate(StaffEmailTemplateCatalog.WeeklySummary, counts + " age " + ages,
            counts + "\nFirst & oldest:\t{{oldestSubmissionDays}} \nTask waiting: {{oldestAdditionalCopyDays}}\n" +
            "{{oldestAdditionalCopyDays}}\n\nAges: " + ages + "\nSee {{oldestSubmissionDays}} days.", false);
        Assert.IsNull(StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(template.TemplateKey, template.Subject));
        foreach (var other in StaffEmailTemplateCatalog.Definitions.Where(item => item.Key != template.TemplateKey))
        {
            foreach (var token in (counts + " " + ages).Split(' ', '/'))
            {
                Assert.AreEqual(token.Trim('{', '}'), StaffEmailTemplateCatalog.FindUnsupportedPlaceholder(other.Key, token));
            }
        }
        var summary = new StaffEmailWeeklyValues(2, null, null, null, new DateTime(2026, 11, 5), new DateTime(2026, 11, 12),
            0, [], 1, [], 0, [], new(0, 0, null), new(0, 0, null));
        var mail = StaffEmailTemplateRenderer.RenderWeekly(template, summary);
        Assert.AreEqual("0/0 0/0 age /", mail.Subject);
        Assert.AreEqual("0/0 0/0\n\nAges: /\nSee  days.", mail.BodyText);
        Assert.AreEqual("0/0 0/0<br><br>Ages: /<br>See  days.", mail.BodyHtml);

        var populated = StaffEmailTemplateRenderer.RenderWeekly(template, summary with
        {
            SubmissionCount = 9, SubmissionWorkload = new(2, 3, 25),
            AdditionalCopyCount = 6, AdditionalCopyWorkload = new(1, 4, 0)
        });
        Assert.AreEqual("2/3 1/4 age 25/0", populated.Subject);
        Assert.AreEqual("2/3 1/4\nFirst & oldest:\t25 \nTask waiting: 0\n0\n\nAges: 25/0\nSee 25 days.", populated.BodyText);
        Assert.AreEqual("2/3 1/4<br>First &amp; oldest:&#x9;25 <br>Task waiting: 0<br>0<br><br>Ages: 25/0<br>See 25 days.", populated.BodyHtml);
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
            AdditionalCopyItems: [new(overlappingId, 2, "Copy title", null, "123456", true, "additional_copies")],
            SubmissionWorkload: new(2, 1, 9), AdditionalCopyWorkload: new(1, 1, 0));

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
            AdditionalCopyCount = 0, AdditionalCopyItems = [],
            SubmissionWorkload = new(0, 0, null), AdditionalCopyWorkload = new(0, 0, null)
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
