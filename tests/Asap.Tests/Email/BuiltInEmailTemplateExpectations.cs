namespace Asap.Tests.Email;

// Product copy is pinned independently of SQL and runtime fallbacks so tests
// catch an accidental edit to either implementation.
internal static class BuiltInEmailTemplateExpectations
{
    internal const string HistoricalSubmissionBody =
        "Hello {{name}},\n\nThank you for suggesting {{title}} by {{author}} in {{format}} format. Our collection development team has received your request and will review it.\n\nIf we add this item, we will place a hold for you automatically and send another update.\n\nThank you for helping us shape the library collection.";

    internal sealed record Template(string Key, string Name, string Subject, string Body, int SortOrder);

    internal static readonly Template[] All =
    [
        new("suggestion_submitted", "Suggestion submitted", "Suggestion received: {{title}}",
            "Hello {{name}},\n\nThank you for your suggestion. We received your request for the following item.\n\nTitle: {{title}} by {{author}}\nFormat: {{format}}\n\nOur collection development team will review your suggestion.", 10),
        new("purchase_approved", "Purchase approved", "Purchase approved: {{title}}",
            "Hello {{name}},\n\nThe library has approved your suggestion for purchase.\n\nTitle: {{title}} by {{author}}\nFormat: {{format}}\n\nThe item is awaiting ordering and cataloging.", 20),
        new("already_owned", "Already owned", "Already owned or on order: {{title}}",
            "Hello {{name}},\n\nThank you for your suggestion. The library already owns this title or has it on order.\n\nTitle: {{title}} by {{author}}\nFormat: {{format}}", 30),
        new("hold_placed", "Hold placed", "Hold placed • Please wait for your pickup notice",
            "Hello {{name}},\n\n{{libraryName}} has confirmed your hold.\n\nPlease wait for your pickup notice before visiting the library.\n\n{{title}} by {{author}}\nFormat: {{format}}\nLibrary card: {{maskedBarcode}}\nRequest #{{requestId}}", 40),
        new("rejected", "Rejected", "An update on your suggestion • Request #{{requestId}}",
            "Hello {{name}},\n\nThank you for suggesting this item to {{libraryName}}.\n\n{{title}} by {{author}}\nFormat: {{format}}\n\nWe’re unable to add it to the collection at this time. We’ve closed request #{{requestId}}.\n\nWe welcome your suggestions for future purchases.", 50)
    ];

    internal static readonly Template[] PreviousStaff =
    [
        new("staff_title_assignment", "Title request assigned", "Title request assigned: {{title}}",
            "Hello {{recipientName}},\n\nA title request at {{libraryName}} has been assigned to you.\n\nAssigned by: {{actorName}}\nAssignee: {{assigneeName}}\n\nTitle: {{title}}\nAuthor / creator: {{author}}\n{{researchLinks}}\nFormat: {{format}}\nRequest ID: {{requestId}}\n\nView request in ASAP: {{requestUrl}}", 60),
        new("staff_purchase_reminder", "Purchase reminder", "Purchase reminder: {{title}}",
            "Hello {{recipientName}},\n\nPlease follow up on this purchase for {{libraryName}}.\n\nRequested by: {{actorName}}\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nBIB: {{bibId}}\nRequest ID: {{requestId}}\n\nView request in ASAP: {{requestUrl}}", 70),
        new("staff_additional_copy_reminder", "Additional-copy reminder", "Additional-copy reminder: {{title}}",
            "Hello {{recipientName}},\n\nAn additional-copy task was created for {{libraryName}}. Please review the purchase details.\n\nCreated by: {{actorName}}\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nBIB: {{bibId}}\nTask ID: {{taskId}}\nRequest ID: {{requestId}}\n\nView additional-copy task in ASAP: {{requestUrl}}", 80),
        new("staff_additional_copy_assignment", "Additional-copy task assigned", "Additional-copy task assigned: {{title}}",
            "Hello {{recipientName}},\n\nAn additional-copy task at {{libraryName}} has been assigned to you.\n\nAssigned by: {{actorName}}\nAssignee: {{assigneeName}}\n\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nBIB: {{bibId}}\nTask ID: {{taskId}}\nRequest ID: {{requestId}}\n\nView additional-copy task in ASAP: {{requestUrl}}", 90),
        new("staff_new_patron_request", "New patron purchase request", "New purchase request — {{title}}",
            "Hello {{recipientName}},\n\nA patron submitted a new purchase request to {{libraryName}}.\n\nTitle: {{title}}\nAuthor / creator: {{author}}\n{{researchLinks}}\nFormat: {{format}}\nRequest ID: {{requestId}}\n\nView request in ASAP: {{requestUrl}}", 65),
    ];

    internal static readonly Template[] Staff =
    [
        new("staff_title_assignment", "Title request assigned", "Assigned to you • #{{requestId}} • {{title}}",
            "Hello {{recipientName}},\n\n{{actorName}} assigned request #{{requestId}} to you at {{libraryName}} on {{assignmentDate}}.\n\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nISBN/UPC: {{identifier}}\nPublication: {{publication}}\nSubmitted: {{submissionDate}}\n\nOpen request in ASAP: {{requestUrl}}\n{{researchLinks}}", 60),
        new("staff_purchase_reminder", "Purchase reminder", "Purchase reminder • #{{requestId}} • {{title}}",
            "Hello {{recipientName}},\n\nYou asked for a reminder to follow up on this approved purchase for {{libraryName}}.\n\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nISBN/UPC: {{identifier}}\nPublication: {{publication}}\nRequest #{{requestId}}\nSubmitted: {{submissionDate}}\n\nOpen purchase in ASAP: {{requestUrl}}\nView record in LEAP: {{leapBibUrl}}\n{{researchLinks}}", 70),
        new("staff_additional_copy_reminder", "Additional-copy reminder", "Purchase reminder • Additional copy of {{title}}",
            "Hello {{recipientName}},\n\nYou asked for a reminder to follow up on an additional copy for {{libraryName}}.\n\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nISBN/UPC: {{identifier}}\nBIB: {{bibId}}\nTask #{{taskId}}\nCreated: {{taskCreatedDate}}\nRelated request: {{requestId}}\n\nOpen task in ASAP: {{requestUrl}}\nView record in LEAP: {{leapBibUrl}}", 80),
        new("staff_additional_copy_assignment", "Additional-copy task assigned", "Assigned to you • Additional copy of {{title}}",
            "Hello {{recipientName}},\n\n{{actorName}} assigned you task #{{taskId}} on {{assignmentDate}}. Please review the additional copy request for {{libraryName}}.\n\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nISBN/UPC: {{identifier}}\nBIB: {{bibId}}\nRelated request: {{requestId}}\n\nOpen task in ASAP: {{requestUrl}}\nView record in LEAP: {{leapBibUrl}}", 90),
        new("staff_new_patron_request", "New patron purchase request", "New suggestion • #{{requestId}} • {{title}}",
            "Hello {{recipientName}},\n\n{{libraryName}} received a purchase suggestion on {{submissionDate}}.\n\nTitle: {{title}}\nAuthor / creator: {{author}}\nFormat: {{format}}\nISBN/UPC: {{identifier}}\nPublication: {{publication}}\nRequest #{{requestId}}\nAutomatic hold requested: {{autoHold}}\n\nReview suggestion in ASAP: {{requestUrl}}\n{{researchLinks}}", 65),
        new("staff_weekly_summary", "Weekly action summary", "ASAP weekly summary • {{libraryName}}",
            "Hello {{recipientName}},\n\nWeek ending {{periodEnd}} • {{libraryName}}\nThese counts include open items from earlier weeks.\n\n" +
            "Suggestions awaiting review: {{submissionCount}}\nAssigned to you: {{myAssignedSubmissionCount}}\nUnassigned: {{unassignedSubmissionCount}}\n" +
            "Age of oldest suggestion (days): {{oldestSubmissionDays}}\nView suggestions: {{submissionQueueUrl}}\n\n" +
            "Purchases awaiting BIBs: {{purchaseCount}}\nView purchases: {{purchaseQueueUrl}}\n\n" +
            "Open additional-copy tasks: {{additionalCopyCount}}\nAssigned to you: {{myAssignedAdditionalCopyCount}}\nUnassigned: {{unassignedAdditionalCopyCount}}\n" +
            "Age of oldest task (days): {{oldestAdditionalCopyDays}}\nView additional-copy tasks: {{additionalCopiesQueueUrl}}", 100)
    ];

    internal const string PreviousWeeklySubject =
        "Weekly ASAP summary: {{submissionCount}} new, {{purchaseCount}} awaiting BIBs, {{additionalCopyCount}} additional copies";
    internal const string PreviousWeeklyBody =
        "Hello {{recipientName}},\n\nHere is the weekly action summary for {{libraryName}}.\nBusiness period: {{periodStart}} through {{periodEnd}}\n\n" +
        "New submissions\nActive requests: {{submissionCount}}\nRecent items (up to five):\n{{submissionItems}}\nView new submissions: {{submissionQueueUrl}}\n\n" +
        "Purchases awaiting BIBs\nActive requests: {{purchaseCount}}\nRecent items (up to five):\n{{purchaseItems}}\nView purchases awaiting BIBs: {{purchaseQueueUrl}}\n\n" +
        "Additional copies\nOpen tasks: {{additionalCopyCount}}\nRecent items (up to five):\n{{additionalCopyItems}}\nView Additional copies: {{additionalCopiesQueueUrl}}";
}
