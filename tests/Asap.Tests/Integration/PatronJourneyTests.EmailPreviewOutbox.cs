using System.Globalization;
using Asap.Tests.Email;
using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Jobs;
using Asap.Web.Infrastructure.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    private static void AssertPreviewMail(EmailOutbox mail, RenderedEmailTemplate preview)
    {
        Assert.AreEqual("pending", mail.Status, mail.SuppressionReason);
        Assert.AreEqual(new RenderedEmailTemplate(mail.Subject!, mail.BodyText!, mail.BodyHtml!), preview, mail.BusinessKey);
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task EmailPreviewMatchesWeeklyOutboxIncludingOlderWorkAndEmptyCategories(bool complete)
    {
        var token = TestContext.CancellationToken;
        var now = new DateTimeOffset(2026, 11, 11, 18, 0, 0, TimeSpan.Zero);
        timeProvider!.SetUtcNow(now);
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, await ReadConfiguredSuperAdminAsync());
        await WithWeeklyRecipientsAsync("primary@example.org", null, true, async id =>
        {
            await using var db = await ActivityContexts().CreateDbContextAsync(token);
            var recipient = await db.StaffUsers.SingleAsync(row => row.Id == id, token);
            recipient.DisplayName = "Casey Staff";
            var system = await db.EmailTemplates.SingleAsync(row => row.OrganizationId == 1 &&
                row.TemplateKey == StaffEmailTemplateCatalog.WeeklySummary, token);
            var original = (system.SubjectTemplate, system.BodyTemplate);
            var library = new EmailTemplate { TemplateKey = system.TemplateKey, SourceTemplateId = system.Id,
                OrganizationId = WeeklyRecipientLibrary };
            var purchase = await db.TitleRequests.SingleAsync(row => row.LibraryOrganizationId == WeeklyRecipientLibrary, token);
            purchase.Status = "outstanding_purchase";
            var old = now.AddDays(-12).UtcDateTime;
            var suggestion = new TitleRequest
            {
                LibraryOrganizationId = WeeklyRecipientLibrary, Barcode = "preview-weekly", Title = "Example title",
                MaterialFormatId = purchase.MaterialFormatId, Status = "suggestion", CreatedUtc = old, UpdatedUtc = old,
                ClaimedByStaffUserId = id, ClaimedByDisplayName = recipient.DisplayName, ClaimedAtUtc = old, ClaimType = "manual"
            };
            var copy = new AdditionalCopyRequest
            {
                LibraryOrganizationId = WeeklyRecipientLibrary, Title = "Example copy", BibId = 123456, Status = "open",
                CreatedUtc = now.UtcDateTime, UpdatedUtc = now.UtcDateTime
            };
            try
            {
                if (complete)
                {
                    db.AddRange(suggestion, copy);
                }
                await db.SaveChangesAsync(token);
                var stock = BuiltInEmailTemplateExpectations.Staff.Single(item => item.Key == StaffEmailTemplateCatalog.WeeklySummary);
                var preview = await PreviewDraftAsync(client, WeeklyRecipientLibrary.ToString(CultureInfo.InvariantCulture),
                    complete, stock.Key, stock.Subject, stock.Body);
                Assert.IsEmpty(await ReadWeeklyRecipientRowsAsync(id));
                await QueueWeeklyRecipientsAsync();
                AssertPreviewMail((await ReadWeeklyRecipientRowsAsync(id)).Single(), preview);

                // The same library recipient first inherits a System edit and then receives a local override.
                foreach (var edited in new[] { system, library })
                {
                    var inherited = edited == system;
                    var scope = inherited ? "system" : WeeklyRecipientLibrary.ToString(CultureInfo.InvariantCulture);
                    edited.SubjectTemplate = (inherited ? "Global " : "Local ") + "{{submissionCount}}/{{purchaseCount}}/{{additionalCopyCount}}";
                    edited.BodyTemplate = "Mine: {{myAssignedSubmissionCount}}/{{myAssignedAdditionalCopyCount}}\n" +
                        "Unassigned: {{unassignedSubmissionCount}}/{{unassignedAdditionalCopyCount}}\n" +
                        "Oldest: {{oldestSubmissionDays}}\nOldest task: {{oldestAdditionalCopyDays}}\nEnd";
                    if (!inherited)
                    {
                        db.EmailTemplates.Add(edited);
                    }
                    var custom = await PreviewDraftAsync(client, scope, complete, stock.Key, edited.SubjectTemplate, edited.BodyTemplate);
                    Assert.AreEqual((inherited ? "Global " : "Local ") + (complete ? "1/1/1" : "0/1/0"), custom.Subject);
                    var text = complete ? "Mine: 1/0\nUnassigned: 0/1\nOldest: 12\nOldest task: 0\nEnd" : "Mine: 0/0\nUnassigned: 0/0\nEnd";
                    Assert.AreEqual(text, custom.BodyText);
                    Assert.AreEqual(text.Replace("\n", "<br>"), custom.BodyHtml);
                    await db.SaveChangesAsync(token);
                    var run = Guid.NewGuid();
                    await QueueWeeklyRecipientsAsync(run);
                    AssertPreviewMail((await ReadWeeklyRecipientRowsAsync(id)).Single(row => row.BusinessKey!.Contains(run.ToString("N"))), custom);
                }
            }
            finally
            {
                await db.EmailTemplates.Where(row => row.Id == library.Id).ExecuteDeleteAsync();
                (system.SubjectTemplate, system.BodyTemplate) = original;
                await db.SaveChangesAsync();
                if (complete)
                {
                    await db.TitleRequests.Where(row => row.Id == suggestion.Id).ExecuteDeleteAsync();
                    await db.AdditionalCopyRequests.Where(row => row.Id == copy.Id).ExecuteDeleteAsync();
                }
            }
        });
    }

    [TestMethod]
    [DataRow(true, false)]
    [DataRow(false, false)]
    [DataRow(true, true)]
    [DataRow(false, true)]
    public async Task EmailPreviewMatchesSubmissionBroadcastAndHoldOutbox(bool complete, bool assigned)
    {
        var token = TestContext.CancellationToken;
        var actor = await ReadConfiguredSuperAdminAsync();
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, actor);
        var provider = factory!.Services.GetRequiredService<DeterministicTestingPatronProvider>();
        const int home = 99083;
        var barcode = complete ? "20000000000000" : "1234";
        provider.AddPatron(new PatronSnapshot(7105, barcode, "patron-x@example.org", "Alex", "Reader",
            1, "Adult", home, home, "Different home", 101), [new PickupBranch(101, "South Branch")], 2);
        timeProvider!.SetUtcNow(new DateTimeOffset(2026, 11, 5, 20, 0, 0, TimeSpan.Zero));
        var dispatch = new RecordingOutboxDispatcher();
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var parent = await db.EmailTemplates.Where(t => t.OrganizationId == 1).ToDictionaryAsync(t => t.TemplateKey, token);
        const string subject = "Request\r\n{{libraryName}}";
        const string shared = "Submitted: {{submissionDate}}\nHold: {{autoHold}}";
        var bodies = new Dictionary<string, string>
        {
            ["suggestion_submitted"] = shared + "\nPreference: {{preferredPickupLocation}}\nCard: {{maskedBarcode}}\nEnd",
            ["staff_new_patron_request"] = shared + "\nAssignment: {{assignmentStatus}}\n{{libraryName}}",
            ["hold_placed"] = "  {{libraryName}}\nLocation: {{pickupLocation}}\nPlease wait for your pickup notice before visiting the library."
        };
        if (assigned)
        {
            bodies["staff_automatic_assignment"] = "Assigned automatically\nSubmitted: {{submissionDate}}\nCode: {{identifier}}";
        }
        var overrides = bodies.Select(pair => new EmailTemplate { TemplateKey = pair.Key, OrganizationId = 2,
            SourceTemplateId = parent[pair.Key].Id, SubjectTemplate = subject, BodyTemplate = pair.Value }).ToArray();
        var workflow = await db.WorkflowSettings.SingleAsync(item => item.OrganizationId == 1, token);
        var oldOptOut = workflow.AllowPatronAutoholdOptOut;
        var any = workflow.AllowAnyRegisteredCardLogin;
        long? requestId = null, sessionId = null;
        var target = assigned ? await CreateCorrectiveStaffAsync(actor, StaffRole.Staff, 2) : null;
        try
        {
            if (target is not null)
            {
                db.Attach(target);
                target.DisplayName = complete ? "Casey Reed" : target.UserPrincipalName;
                target.NotificationEmail = "casey@example.org";
                await AddNoticeRuleAsync(db, target.Id);
            }
            const int actual = 99085;
            await UpsertTestOrganizationAsync(home, "Different home", "DIF");
            workflow.AllowAnyRegisteredCardLogin = true;
            db.Organizations.Add(new Organization { Id = actual, DisplayName = "North Branch",
                OrganizationCodeId = 3, ParentOrganizationId = 2, IsActive = true });
            db.EmailTemplates.AddRange(overrides);
            workflow.AllowPatronAutoholdOptOut = true;
            await db.SaveChangesAsync(token);
            await SetNewRequestRecipientAsync(actor.Id, enabled: true);
            var expected = new Dictionary<string, RenderedEmailTemplate>();
            foreach (var (key, body) in bodies)
            {
                expected[key] = await PreviewDraftAsync(client, "2", complete, key, subject, body,
                    key == "staff_new_patron_request" ? assigned : null);
                Assert.AreEqual("Request Test Library", expected[key].Subject);
            }
            Assert.AreEqual("Submitted: November 5, 2026\nHold: " + (complete ? "Yes\nPreference: South Branch\nCard: ••••0000" : "No") + "\nEnd",
                expected["suggestion_submitted"].BodyText);
            Assert.AreEqual("  Test Library" + (complete ? "<br>Location: North Branch" : "") +
                "<br><strong>Please wait for your pickup notice before visiting the library.</strong>", expected["hold_placed"].BodyHtml);
            var status = !assigned ? "Unclaimed" : complete ? "Auto-assigned to Casey Reed" : "Auto-assigned";
            Assert.AreEqual("Submitted: November 5, 2026\nHold: " + (complete ? "Yes" : "No") +
                "\nAssignment: " + status + "\nTest Library", expected["staff_new_patron_request"].BodyText);
            Assert.IsEmpty(dispatch.EnqueuedIds);
            var session = await IssueNativePatronSessionAsync(factory.Services, barcode, 7105, 2, home);
            sessionId = session.Context.Id;
            var result = await CreatePostCommitSuggestionService(provider, dispatch).CreateAsync(session.Context,
                Suggestion("Example title") with { Autohold = complete, Isbn = assigned ? "012345678X" : null }, token);
            requestId = result.Id;
            AssertPreviewMail(await db.EmailOutbox.SingleAsync(row => row.TitleRequestId == requestId && row.MessageKind == "confirmation", token),
                expected["suggestion_submitted"]);
            AssertPreviewMail(await db.EmailOutbox.SingleAsync(row => row.TitleRequestId == requestId && row.MessageKind == "new_patron_request" &&
                row.RecipientStaffUserId == actor.Id, token), expected["staff_new_patron_request"]);
            var request = await db.TitleRequests.SingleAsync(row => row.Id == requestId, token);
            Assert.AreEqual(target?.Id, request.ClaimedByStaffUserId);
            var assignments = await db.EmailOutbox.Where(row => row.TitleRequestId == requestId &&
                (row.MessageKind == "automatic_assignment" || row.MessageKind == "assignment")).ToArrayAsync(token);
            if (target is null)
            {
                Assert.IsEmpty(assignments);
            }
            else
            {
                var notice = assignments.Single();
                Assert.AreEqual("automatic_assignment", notice.MessageKind);
                Assert.AreEqual(target.Id, notice.RecipientStaffUserId);
                Assert.AreEqual("Assigned automatically\nSubmitted: November 5, 2026\nCode: 012345678X", notice.BodyText);
                AssertPreviewMail(notice, expected["staff_automatic_assignment"]);
            }
            Assert.AreEqual("Example Title", request.Title);
            Assert.AreEqual(home, request.PatronOrganizationId);
            Assert.AreEqual(complete, request.AutoHold);
            request.Status = "pending_hold";
            request.AutoHold = true;
            request.BibId = 9001;
            request.BibIdStaffVerified = true;
            await db.SaveChangesAsync(token);
            var scripted = ScriptedHoldProvider.AmbiguousCreate();
            scripted.Holds = [new PolarisHoldSnapshot(8123, 9001, 2, "Active", complete ? actual : null)];
            await using var scoped = AuditNotificationFactory(new AuditNotificationProvider(scripted), dispatch);
            var placed = await scoped.Services.GetRequiredService<HoldPlacementService>()
                .PlaceBackgroundAsync(request.Id, request.RowVersion, token);
            Assert.AreEqual("updated", placed.Code);
            Assert.AreEqual(0, scripted.CreateCount);
            AssertPreviewMail(await db.EmailOutbox.SingleAsync(row => row.TitleRequestId == requestId && row.MessageKind == "hold_placed", token),
                expected["hold_placed"]);
        }
        finally
        {
            if (requestId.HasValue)
            {
                await DeleteOwnedEmailFixtureAsync(db, db.EmailOutbox.Where(row => row.TitleRequestId == requestId));
                await DeleteRequestAsync(requestId.Value);
            }
            if (sessionId.HasValue)
            {
                await DeleteTestPatronSessionAsync(sessionId.Value);
            }
            if (target is not null)
            {
                await db.FormatAutoClaimRules.Where(row => row.StaffUserId == target.Id).ExecuteDeleteAsync();
                await DeactivateCorrectiveStaffAsync(target.Id);
            }
            await SetNewRequestRecipientAsync(actor.Id, enabled: actor.NewPatronRequestEmailEnabled);
            await db.EmailTemplates.Where(t => t.OrganizationId == 2 && overrides.Select(o => o.Id).Contains(t.Id)).ExecuteDeleteAsync();
            await db.Organizations.Where(o => o.Id == 99085 || o.Id == home).ExecuteDeleteAsync();
            workflow.AllowAnyRegisteredCardLogin = any;
            workflow.AllowPatronAutoholdOptOut = oldOptOut;
            await db.SaveChangesAsync();
        }
    }

    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task EmailPreviewMatchesAssignmentAndReminderOutbox(bool complete)
    {
        var token = TestContext.CancellationToken;
        var admin = await ReadConfiguredSuperAdminAsync();
        using var client = await CreateAuthenticatedStaffClientAsync(factory!, admin);
        timeProvider!.SetUtcNow(new DateTimeOffset(2026, 11, 5, 20, 0, 0, TimeSpan.Zero));
        await using var title = await SeedPolarisQueueAsync();
        await using var task = await SeedPolarisQueueAsync("pending_hold", true);
        await using var db = await ActivityContexts().CreateDbContextAsync(token);
        var parent = await db.EmailTemplates.Where(t => t.OrganizationId == 1).ToDictionaryAsync(t => t.TemplateKey, token);
        const string subject = "{{title}} • {{identifier}} • {{recipientName}} / {{actorName}}";
        const string details = "Recipient: {{recipientName}}\nActor: {{actorName}}\nAuthor: {{author}}\nISBN: {{identifier}}\n{{researchLinks}}";
        var users = await db.StaffUsers.Where(row => row.Id == admin.Id || row.Id == title.Actor.Id || row.Id == task.Actor.Id)
            .ToArrayAsync(token);
        var names = users.ToDictionary(row => row.Id, row => row.DisplayName);
        var bodies = new Dictionary<string, string>
        {
            ["staff_title_assignment"] = "Assigned\nSubmitted: {{submissionDate}}\n" + details,
            ["staff_purchase_reminder"] = "Purchase\nSubmitted: {{submissionDate}}\n" + details,
            ["staff_additional_copy_reminder"] = "Copy\nCreated: {{taskCreatedDate}}\n" + details,
            ["staff_additional_copy_assignment"] = "Copy assignment\nCreated: {{taskCreatedDate}}\n" +
                "Assigned: {{assignmentDate}}\nAge: {{daysOpen}}\n" + (complete ? "" : "Related: {{requestId}}\n") + details
        };
        var overrides = bodies.Select(pair => new EmailTemplate { TemplateKey = pair.Key, OrganizationId = 2,
            SourceTemplateId = parent[pair.Key].Id, SubjectTemplate = subject, BodyTemplate = pair.Value }).ToArray();
        long? taskId = null, assignmentId = null;
        try
        {
            foreach (var user in users)
            {
                user.DisplayName = user.Id == admin.Id ? "Morgan Staff" : "Casey Staff";
            }
            db.EmailTemplates.AddRange(overrides);
            foreach (var item in new[] { title.Source, task.Source })
            {
                db.Attach(item);
                item.Title = "Example title";
                item.Identifier = "012345678X";
                item.Author = complete ? "O'Brien & D’Arcy" : null;
            }
            title.Source.PatronIdSnapshot = 88001;
            title.Provider.AddPatron(new PatronSnapshot(88001, title.Source.Barcode, "patron@example.org", "Queue", "Patron",
                1, "Adult", 101, 2, "Test Library", 101), [new(101, "Main Library")], 2);
            task.Source.BibId = 123456;
            task.Source.BibIdStaffVerified = true;
            await db.SaveChangesAsync(token);
            var expected = new Dictionary<string, RenderedEmailTemplate>();
            foreach (var (key, body) in bodies)
            {
                var preview = await PreviewDraftAsync(client, "2", complete, key, subject, body);
                Assert.AreEqual(complete, preview.BodyText.Contains("Author: O'Brien & D’Arcy"));
                StringAssert.Contains(preview.BodyText, "Search WorldCat: https://www.worldcat.org/search?q=Example%20title");
                expected.Add(key, preview);
            }
            var titles = QueueService();
            var assigned = await titles.AssignAsync(admin, title.Source.Id, new(StaffVersion.Encode(title.Source.RowVersion), title.Actor.Id), token);
            Assert.AreEqual("updated", assigned.Code);
            await db.Entry(title.Source).ReloadAsync(token);
            var purchase = await titles.ActionAsync(title.Actor, title.Source.Id, new TitleRequestActionInput
            {
                Action = "purchase", Version = StaffVersion.Encode(title.Source.RowVersion), EmailPurchaseReminder = true
            }.ToCommand(), token);
            Assert.AreEqual("updated", purchase.Code);
            timeProvider.SetUtcNow(new DateTimeOffset(2026, 11, 6, 20, 0, 0, TimeSpan.Zero));
            var copies = factory!.Services.GetRequiredService<AdditionalCopyService>();
            var created = await copies.CreateAsync(task.Actor, task.Source.Id, new(StaffVersion.Encode(task.Source.RowVersion), true), token);
            Assert.AreEqual("created", created.Code);
            var copy = await db.AdditionalCopyRequests.SingleAsync(row => row.Id == created.RequestId, token);
            taskId = copy.Id;
            if (complete)
            {
                timeProvider.SetUtcNow(new DateTimeOffset(2026, 11, 7, 20, 0, 0, TimeSpan.Zero));
            }
            else
            {
                copy.SourceTitleRequestId = null;
                await db.SaveChangesAsync(token);
            }
            var assignment = await copies.AssignAsync(admin, copy.Id, new(StaffVersion.Encode(copy.RowVersion), task.Actor.Id), token);
            Assert.AreEqual("updated", assignment.Code);
            assignmentId = assignment.DispatchOutboxId;
            var assignedTask = await db.EmailOutbox.SingleAsync(row => row.Id == assignmentId, token);
            Assert.AreEqual(complete ? task.Source.Id : (long?)null, assignedTask.TitleRequestId);
            Assert.AreEqual(complete ? "additional_copy_assignment" : null, assignedTask.MessageKind);
            Assert.AreEqual($"additional-copy-assignment:{copy.Id}:{Convert.ToHexString(copy.RowVersion)}:{task.Actor.Id}", assignedTask.BusinessKey);
            AssertNotice(assignedTask, "staff_additional_copy_assignment", task.Actor.Id, "Morgan Staff");
            foreach (var (key, kind, fixture, actorName) in new[]
            {
                ("staff_title_assignment", "assignment", title, "Morgan Staff"),
                ("staff_purchase_reminder", "purchase_reminder", title, "Casey Staff"),
                ("staff_additional_copy_reminder", "additional_copy_reminder", task, "Casey Staff")
            })
            {
                var mail = await db.EmailOutbox.SingleAsync(row => row.TitleRequestId == fixture.Source.Id && row.MessageKind == kind, token);
                AssertNotice(mail, key, fixture.Actor.Id, actorName);
            }

            void AssertNotice(EmailOutbox mail, string key, long recipientId, string actorName)
            {
                Assert.AreEqual(recipientId, mail.RecipientStaffUserId);
                Assert.AreEqual("Example title • 012345678X • Casey Staff / " + actorName, mail.Subject);
                StringAssert.Contains(mail.BodyText!, "Recipient: Casey Staff\nActor: " + actorName);
                StringAssert.Contains(mail.BodyHtml!, "Recipient: Casey Staff<br>Actor: " + actorName);
                AssertPreviewMail(mail, expected[key]);
            }
        }
        finally
        {
            foreach (var user in users)
            {
                user.DisplayName = names[user.Id];
            }
            await db.SaveChangesAsync();
            await DeleteOwnedEmailFixtureAsync(db, db.EmailOutbox.Where(row =>
                row.TitleRequestId == title.Source.Id || row.TitleRequestId == task.Source.Id || row.Id == assignmentId));
            await db.AdditionalCopyRequests.Where(row => row.Id == taskId).ExecuteDeleteAsync();
            var ids = overrides.Select(row => row.Id).ToArray();
            await db.EmailTemplates.Where(t => ids.Contains(t.Id)).ExecuteDeleteAsync();
        }
    }

    [TestMethod]
    [DataRow(true, true)]
    [DataRow(true, false)]
    [DataRow(false, true)]
    [DataRow(false, false)]
    public Task EmailPreviewMatchesManualActionsAndTimeoutOutbox(bool complete, bool additional) =>
        WithTimeoutSuggestionAsync(async (db, settings, timeout) =>
        {
            const int library = TimeoutNotificationLibrary;
            const string decision = "Decision\r\n{{title}} • {{libraryName}}";
            const string body = "  {{title}} by {{author}} <&>\\nPortal: {{patronPortalUrl}}\nEnd";
            var token = TestContext.CancellationToken;
            var provider = new ActionPatronEmailProvider();
            await using var scoped = factory!.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
            {
                services.RemoveAll<IPatronProvider>();
                services.AddSingleton<IPatronProvider>(provider);
            }));
            var actor = await ReadConfiguredSuperAdminAsync();
            using var client = await CreateAuthenticatedStaffClientAsync(scoped, actor);
            var service = scoped.Services.GetRequiredService<TitleRequestMutationService>();
            scoped.Services.GetRequiredService<DeterministicTestingPatronProvider>()
                .SetBib(9001, library, new BibValidationResult(true, "Example title"));
            timeout.Title = "Example title";
            timeout.Author = complete ? "Example creator" : null;
            (await db.SystemSettings.SingleAsync(token)).StaffApplicationUrl = complete ? "https://example.org/staff/" : null;
            // Run the timeout before creating a pending hold that belongs to a different job.
            foreach (var (key, action) in new[] { ("rejected", "reject"), ("purchase_approved", "purchase"),
                ("already_owned_closed", "alreadyOwn"), ("already_owned_pending", "alreadyOwn") })
            {
                var named = additional && action == "reject";
                var source = await db.EmailTemplates.SingleAsync(t => t.OrganizationId == 1 && t.TemplateKey == key, token);
                var subject = action == "reject" ? " By {{author}} • " + decision : decision;
                var inherited = key == "rejected" && !named;
                if (inherited)
                {
                    source.SubjectTemplate = subject;
                }
                var template = new EmailTemplate
                {
                    OrganizationId = library, IsCustom = named, SourceTemplateId = named ? null : source.Id,
                    TemplateKey = named ? TimeoutTemplateKey : key, SubjectTemplate = inherited ? "\u0085" : subject,
                    BodyTemplate = key + "\n" + body
                };
                db.EmailTemplates.Add(template);
                await db.SaveChangesAsync(token);
                var preview = await PreviewDraftAsync(client, library.ToString(CultureInfo.InvariantCulture), complete,
                    key, subject, template.BodyTemplate);
                Assert.AreEqual(key + "\n  Example title" + (complete ? " by Example creator" : "") + " <&>" +
                    (complete ? "\nPortal: https://example.org/patron/?libraryOrgId=99280" : "") + "\nEnd", preview.BodyText);
                var manual = (TitleRequest)db.Entry(timeout).CurrentValues.ToObject();
                manual.Id = 0;
                manual.Barcode = $"2{Guid.NewGuid():N}"[..14];
                manual.PatronIdSnapshot = 771;
                provider.PatronIds.Add(manual.Barcode, 771);
                manual.AutoHold = key == "already_owned_pending";
                manual.BibId = action == "alreadyOwn" ? 9001 : null;
                manual.BibIdStaffVerified = action == "alreadyOwn";
                db.TitleRequests.Add(manual);
                await db.SaveChangesAsync(token);
                var result = await service.ActionAsync(actor, manual.Id, new TitleRequestActionInput
                {
                    Version = StaffVersion.Encode(manual.RowVersion), Action = action,
                    RejectionTemplateId = named ? template.Id.ToString(CultureInfo.InvariantCulture) : null
                }.ToCommand(), token);
                Assert.AreEqual("updated", result.Code);
                if (action == "reject")
                {
                    settings.OutstandingTimeoutRejectionTemplateId = named ? template.Id : null;
                    await db.SaveChangesAsync(token);
                    var jobs = factory.Services.GetRequiredService<WorkflowProcessingService>();
                    Assert.AreEqual("completed", (await jobs.ProcessWorkflowAsync(library, token)).Code);
                    AssertPreviewMail(await db.EmailOutbox.SingleAsync(row => row.TitleRequestId == timeout.Id, token), preview);
                }
                AssertPreviewMail(await db.EmailOutbox.SingleAsync(row => row.TitleRequestId == manual.Id, token), preview);
                var prefix = action != "reject" ? "" : complete ? "By Example creator • " : "By  • ";
                Assert.AreEqual(prefix + "Decision Example title • Timeout notification library", preview.Subject);
            }
        });
}
