using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;

namespace Asap.Tests.Email;

[TestClass]
public sealed class PatronEmailTemplateRendererTests
{
    private static readonly PatronEmailRequestValues Request = new(2, "Library Two", true, null, 9007199254740993, new DateOnly(2026, 11, 5));

    [TestMethod]
    [DataRow("\n")]
    [DataRow("\r\n")]
    [DataRow("\r")]
    public void CustomRejectionPreservesParagraphsAndEscapesTheWholeBody(string newline)
    {
        var patron = new PatronSnapshot(7, "0007", null, null, null, null, null, 2, 2, "Library Two", null);
        var template = new EffectiveEmailTemplate("rejected", "Review closed:" + newline + "{{title}} by {{author}}",
            "<custom & \"quoted\">\\n{{name}}" + newline + newline + "{{title}} by {{author}}");
        var mail = PatronEmailTemplateRenderer.Render(template, patron, "A & B" + newline + "<end>", null, "Print", patron.Barcode, Request);

        Assert.AreEqual("Review closed: A & B <end>", mail.Subject);
        Assert.AreEqual("<custom & \"quoted\">\nLibrary Patron\n\nA & B\n<end>", mail.BodyText);
        Assert.AreEqual("&lt;custom &amp; &quot;quoted&quot;&gt;<br>Library Patron<br><br>A &amp; B<br>&lt;end&gt;", mail.BodyHtml);
    }

    [TestMethod]
    [DataRow(" \tASAP\0 — {{title}}\u001b\u007f\u2028Notes\u2029[review]\r\n ", "ASAP — Café & 東京! Notes [review]")]
    [DataRow("ASAP — {{title}}  [review]", "ASAP — Café & 東京!  [review]")]
    public void SubjectPreservesTextAndUsesOneLine(string subjectTemplate, string expectedSubject)
    {
        var patron = new PatronSnapshot(7, "0007", null, null, null, null, null, 2, 2, "Library Two", null);
        var template = new EffectiveEmailTemplate("rejected", subjectTemplate, "Body");

        var mail = PatronEmailTemplateRenderer.Render(template, patron, "Café & 東京!", null, "Print", patron.Barcode, Request);

        Assert.AreEqual(expectedSubject, mail.Subject);
    }

    [TestMethod]
    public void UnavailablePortalOmitsOnlyItsOwnLineAndNeverInterpretsPatronText()
    {
        var patron = new PatronSnapshot(7, "0007", null, null, null, null, null, 2, 2, "Library Two", null);
        var template = new EffectiveEmailTemplate("rejected", "Request #{{requestId}}",
            "Keep this sentence. Portal: {{patronPortalUrl}}\nPortal: {{patronPortalUrl}}\n" +
            "Catalog & portal: {{patronPortalUrl}}\nPortal (online): {{patronPortalUrl}}\n" +
            "See {{patronPortalUrl}} or call.\n{{format}}: {{patronPortalUrl}}\n{{title}}");
        var mail = PatronEmailTemplateRenderer.Render(template, patron, "<{{patronPortalUrl}}>", null, "Print", "0007",
            new PatronEmailRequestValues(2, "Library Two", true, "https://example.org/staff/?session=private",
                9007199254740993, new DateOnly(2026, 11, 5)));
        Assert.AreEqual("Keep this sentence. Portal: \nSee  or call.\nPrint: \n<{{patronPortalUrl}}>", mail.BodyText);
        Assert.AreEqual("Keep this sentence. Portal: <br>See  or call.<br>Print: <br>&lt;{{patronPortalUrl}}&gt;", mail.BodyHtml);
    }

    [TestMethod]
    [DataRow(null, "1234", "")]
    [DataRow("012345678X", "00001234", "ISBN No.: 012345678X\nLibrary card no.: ••••1234\n")]
    public void AbbreviatedLabelsDisappearOnlyForStandaloneMissingDetails(string? identifier, string barcode, string details)
    {
        var patron = new PatronSnapshot(7, barcode, null, null, null, null, null, 2, 2, "Library Two", null);
        var template = new EffectiveEmailTemplate("suggestion_submitted", "Notice",
            "First\nISBN No.: {{identifier}}\nLibrary card no.: {{maskedBarcode}}\nLast\n" +
            "Keep this. ISBN No.: {{identifier}}\nSee ISBN No.: {{identifier}} below.\n" +
            "{{title}} No.: {{identifier}}\nOther no.: {{unsupported}}");

        var mail = PatronEmailTemplateRenderer.Render(template, patron, "Item", null, "Print", barcode,
            Request with { Identifier = identifier });

        var expected = $"First\n{details}Last\nKeep this. ISBN No.: {identifier}\nSee ISBN No.: {identifier} below.\n" +
            $"Item No.: {identifier}\nOther no.: {{{{unsupported}}}}";
        Assert.AreEqual(expected, mail.BodyText);
        Assert.AreEqual(expected.Replace("\n", "<br>").Replace("•", "&#x2022;"), mail.BodyHtml);
    }

    [TestMethod]
    [DataRow("suggestion_submitted", "identifier publication preferredPickupLocation maskedBarcode")]
    [DataRow("purchase_approved", "preferredPickupLocation maskedBarcode")]
    [DataRow("already_owned_pending", "identifier")]
    [DataRow("already_owned_closed", "identifier")]
    [DataRow("rejected", "")]
    [DataRow("hold_placed", "pickupLocation maskedBarcode")]
    public void MissingStandaloneDetailsDisappearFromSubjectAndBody(string key, string additions)
    {
        var patron = new PatronSnapshot(7, "0007", null, null, null, null, null, 2, 2, "Library Two", null);
        var request = Request with { PreferredPickupLocation = "Not requested" };
        foreach (var field in ("firstName lastName author patronPortalUrl " + additions).Split(' ', StringSplitOptions.RemoveEmptyEntries))
        {
            var detail = "Field no.: {{" + field + "}}";
            var template = new EffectiveEmailTemplate(key, detail, $"Before\n{detail}\n\nAfter");
            var mail = PatronEmailTemplateRenderer.Render(template, patron, "Book", null, "Print", patron.Barcode, request);

            Assert.AreEqual("", mail.Subject, detail);
            Assert.AreEqual("Before\n\nAfter", mail.BodyText, detail);
            Assert.AreEqual("Before<br><br>After", mail.BodyHtml, detail);
        }
    }

    [TestMethod]
    [DataRow("ISBN: {{identifier}}", "")]
    [DataRow("ISBN:", "ISBN:")]
    [DataRow("Keep this. ISBN: {{identifier}}", "Keep this. ISBN:")]
    [DataRow("For ISBN: {{identifier}} see your library", "For ISBN:  see your library")]
    [DataRow("ISBN: {{identifier}} / {{publication}}", "ISBN:  /")]
    [DataRow("Reference {{requestId}}: {{identifier}}", "Reference 9007199254740993:")]
    [DataRow("Other: {{unsupported}}", "Other: {{unsupported}}")]
    [DataRow("Actual pickup: {{pickupLocation}}", "Actual pickup: {{pickupLocation}}")]
    [DataRow("Automatic: {{autoHold}}", "Automatic: No")]
    [DataRow("Card no.: {{maskedBarcode}}", "Card no.: ••••1234")]
    [DataRow("Reader: {{name}}", "Reader: Library Patron")]
    [DataRow("{{title}} by {{author}}", "ISBN: {{identifier}}")]
    [DataRow(@"Hello\nworld", @"Hello\nworld")]
    [DataRow(@"Hello\nISBN: {{identifier}}", @"Hello\nISBN:")]
    public void SubjectOmitsOnlyStandaloneMissingTemplateDetails(string subject, string expected)
    {
        var patron = new PatronSnapshot(7, "00001234", null, null, null, null, null, 2, 2, "Library Two", null);
        var template = new EffectiveEmailTemplate("suggestion_submitted", subject, "Body");
        var mail = PatronEmailTemplateRenderer.Render(template, patron, "ISBN: {{identifier}}", null, "Print", patron.Barcode, Request);

        Assert.AreEqual(expected, mail.Subject);
        Assert.AreEqual("Body", mail.BodyText);
        Assert.AreEqual("Body", mail.BodyHtml);
    }

    [TestMethod]
    [DataRow("\r")]
    [DataRow("\n")]
    [DataRow("\r\n")]
    [DataRow("\f")]
    [DataRow("\u0085")]
    [DataRow("\u2028")]
    [DataRow("\u2029")]
    public void SubjectPreservesOtherLinesAndNeverReinterpretsExpandedData(string separator)
    {
        var patron = new PatronSnapshot(7, "0007", null, null, null, null, null, 2, 2, "Library Two", null);
        var subject = "Hello" + separator + "ISBN: {{identifier}}" + separator + "Last";
        var template = new EffectiveEmailTemplate("suggestion_submitted", subject, "Body");
        var missing = PatronEmailTemplateRenderer.Render(template, patron, "Book", null, "Print", patron.Barcode, Request);
        var present = PatronEmailTemplateRenderer.Render(template, patron, "Book", null, "Print", patron.Barcode,
            Request with { Identifier = "00123" });
        var data = PatronEmailTemplateRenderer.Render(new EffectiveEmailTemplate("suggestion_submitted", "{{title}}", "Body"),
            patron, subject, null, "Print", patron.Barcode, Request);

        Assert.AreEqual("Hello Last", missing.Subject);
        Assert.AreEqual("Hello ISBN: 00123 Last", present.Subject);
        Assert.AreEqual("Hello ISBN: {{identifier}} Last", data.Subject);
    }

    [TestMethod]
    [DataRow("")]
    [DataRow(" 1234 ")]
    [DataRow("1")]
    [DataRow("💳123")]
    public void HoldOmitsUnsafeCardsAndMissingPickupWithoutRemovingSurroundingText(string barcode)
    {
        var patron = new PatronSnapshot(7, barcode, null, null, null, null, null, 2, 2, "Library Two", null);
        var template = new EffectiveEmailTemplate("hold_placed", "Hold {{maskedBarcode}}{{pickupLocation}}",
            "Library card: {{maskedBarcode}}\nBranch (actual): {{pickupLocation}}\n{{pickupLocation}}\n" +
            "Keep this. Card: {{maskedBarcode}}\n{{title}}: {{pickupLocation}}\nCall {{pickupLocation}} today.");
        var mail = PatronEmailTemplateRenderer.Render(template, patron, "Title", null, "Print", barcode, Request);
        Assert.AreEqual("Hold", mail.Subject);
        Assert.AreEqual("Keep this. Card: \nTitle: \nCall  today.", mail.BodyText);
        Assert.AreEqual("Keep this. Card: <br>Title: <br>Call  today.", mail.BodyHtml);
    }

    [TestMethod]
    public void HoldEmphasizesOnlyTheStandaloneReminderBeforeExpandingValues()
    {
        const string reminder = "Please wait for your pickup notice before visiting the library.";
        var patron = new PatronSnapshot(7, "12345678", null, null, null, null, null, 2, 2, "Library Two", null);
        var template = new EffectiveEmailTemplate("hold_placed", "Hold {{maskedBarcode}}",
            "{{title}}\\n" + reminder + "\r\nEdited: " + reminder + "\n<em>{{barcode}}</em>\n{{patronPortalUrl}}");
        var request = new PatronEmailRequestValues(2, "Library Two", true, "https://example.org/staff/", 1, default);
        var mail = PatronEmailTemplateRenderer.Render(template, patron,
            reminder + "\n<em>{{maskedBarcode}}</em>", null, "Print", patron.Barcode, request);
        Assert.AreEqual("Hold ••••5678", mail.Subject);
        Assert.AreEqual(reminder + "\n<em>{{maskedBarcode}}</em>\n" + reminder + "\nEdited: " + reminder +
            "\n<em>12345678</em>\nhttps://example.org/patron/?libraryOrgId=2", mail.BodyText);
        Assert.AreEqual(reminder + "<br>&lt;em&gt;{{maskedBarcode}}&lt;/em&gt;<br><strong>" + reminder +
            "</strong><br>Edited: " + reminder + "<br>&lt;em&gt;12345678&lt;/em&gt;<br>" +
            "<a href=\"https://example.org/patron/?libraryOrgId=2\">https://example.org/patron/?libraryOrgId=2</a>", mail.BodyHtml);
        var other = PatronEmailTemplateRenderer.Render(new EffectiveEmailTemplate("rejected", "{{maskedBarcode}}",
            reminder + "\n{{pickupLocation}}"), patron, "Title", null, "Print", patron.Barcode, request);
        Assert.AreEqual("{{maskedBarcode}}", other.Subject);
        Assert.AreEqual(reminder + "<br>{{pickupLocation}}", other.BodyHtml);
    }

    [TestMethod]
    [DataRow("suggestion_submitted", "maskedBarcode autoHold preferredPickupLocation identifier publication")]
    [DataRow("purchase_approved", "maskedBarcode autoHold preferredPickupLocation")]
    [DataRow("already_owned_pending", "identifier")]
    [DataRow("already_owned_closed", "identifier")]
    [DataRow("rejected", "")]
    [DataRow("hold_placed", "maskedBarcode pickupLocation")]
    public void AdvertisedPlaceholdersAreResolvedByTheRenderer(string key, string additions)
    {
        var placeholders = PatronEmailTemplateRenderer.SupportedPlaceholders[key];
        const string common = "name firstName lastName title author format barcode libraryName requestId submissionDate patronPortalUrl";
        CollectionAssert.AreEquivalent((common + " " + additions).Split(' ', StringSplitOptions.RemoveEmptyEntries), placeholders);
        var text = string.Join(" ", placeholders.Select(key => $"{{{{{key}}}}}"));
        var patron = new PatronSnapshot(7, "20000000000007", "reader@example.org", "Ada", "Reader",
            null, null, 2, 2, "Library Two", null);
        var template = new EffectiveEmailTemplate(key, text, text + " {{unsupported}}");

        var rendered = PatronEmailTemplateRenderer.Render(template, patron,
            "Book", "Author", "Print", patron.Barcode,
            new PatronEmailRequestValues(2, "Library Two", true, "https://example.org/staff/", 9007199254740993, new DateOnly(2026, 11, 5)));

        foreach (var placeholder in placeholders)
        {
            Assert.IsFalse(rendered.Subject.Contains($"{{{{{placeholder}}}}}", StringComparison.Ordinal));
            Assert.IsFalse(rendered.BodyText.Contains($"{{{{{placeholder}}}}}", StringComparison.Ordinal));
            Assert.IsFalse(rendered.BodyHtml.Contains($"{{{{{placeholder}}}}}", StringComparison.Ordinal));
        }
        StringAssert.Contains(rendered.BodyText, "{{unsupported}}");
        StringAssert.Contains(rendered.Subject, "Library Two 9007199254740993 November 5, 2026 https://example.org/patron/?libraryOrgId=2");
        StringAssert.Contains(rendered.BodyHtml, "<a href=\"https://example.org/patron/?libraryOrgId=2\">https://example.org/patron/?libraryOrgId=2</a>");
    }

    [TestMethod]
    [DataRow("suggestion_submitted", " 1234 ", "")]
    [DataRow("suggestion_submitted", "", "")]
    [DataRow("purchase_approved", "💳123", "")]
    [DataRow("purchase_approved", " 00001234 ", "••••1234")]
    public void EarlyNoticesOmitOnlyUnavailableDetailsAndNeverUseActualPickup(string key, string barcode, string masked)
    {
        var patron = new PatronSnapshot(7, barcode, null, null, null, null, null, 2, 2, "Library Two", null);
        var template = new EffectiveEmailTemplate(key, "{{autoHold}} {{maskedBarcode}}",
            "{{title}} by {{author}}\nAuthor: {{author}}\nPreferred: {{preferredPickupLocation}}\nCard: {{maskedBarcode}}\n" +
            "ISBN/UPC: {{identifier}}\nPublication: {{publication}}\nActual: {{pickupLocation}}\nKeep this. Pickup: {{preferredPickupLocation}}\nEnd");
        var rendered = PatronEmailTemplateRenderer.Render(template, patron, "{{publication}}", null, "Print", barcode,
            Request with { PickupLocation = "B", PreferredPickupLocation = "A", AutoHold = false });
        Assert.AreEqual(("No " + masked).TrimEnd(), rendered.Subject);
        var expected = "{{publication}}\n" + (masked == "" ? "" : "Card: " + masked + "\n") +
            (key == "purchase_approved" ? "ISBN/UPC: {{identifier}}\nPublication: {{publication}}\n" : "") +
            "Actual: {{pickupLocation}}\nKeep this. Pickup: \nEnd";
        Assert.AreEqual(expected, rendered.BodyText);
        Assert.AreEqual(expected.Replace("\n", "<br>").Replace("•", "&#x2022;"), rendered.BodyHtml);
    }
}
