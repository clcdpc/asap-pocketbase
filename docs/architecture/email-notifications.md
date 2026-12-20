# Email notification contracts

## Staff notification producers

| Message | Producer | Recipients | Template scope |
| --- | --- | --- | --- |
| New patron purchase request | Public and staff-assisted suggestion creation | Eligible subscribers who do not receive the automatic assignment notice for this submission | Request library override, then System default |
| Automatic assignment | Submission or later format change that assigns an active request to a different staff member | Eligible assignee who opted in through Profile, at the primary notification address | Request library override, then System default |
| Title request assignment | Assignment mutation | Assigned staff member; primary notification address | Request library, then System default |
| Purchase reminder | Purchase mutation when a reminder is requested | Eligible request staff; primary notification address | Request library, then System default |
| Additional-copy reminder or assignment | Additional-copy create and assignment mutations | Eligible task staff; primary notification address | Source request library, then System default |
| Weekly action summary | Weekly summary job | Active opted-in staff in the authorized scope; primary address and distinct additional weekly address when configured | Library scope, then System default |

Both public and staff-assisted submissions notify eligible subscribed staff, including the submitting staff member. Library staff receive only their library's requests. Active System super-admins can receive requests across authorized libraries; each message uses the request-owning library's template and email policy.

**New purchase requests** and **Automatic assignments** default to on. Both use the primary address. The format rule runs first. An opted-in assignee receives only the automatic notice for that submission, even if delivery fails. Other subscribers see the submission-time outcome through `{{assignmentStatus}}`. A later automatic reassignment has its own notification and never repeats the broadcast. Closing in the same save keeps the claim history and skips the automatic notice. Neither preference controls manual assignment mail.

## Templates and research links

New-request and assignment templates can include `{{researchLinks}}`. Configure the public catalog title-search URL in Settings under External search providers, enable it at System or library scope, and use `{{title}}` in the URL. The seeded catalog row is disabled with an empty destination. Other providers use their configured labels, order, and title or identifier placeholders.

The built-in templates place the links near the title. A customized System or library template can insert **Catalog and research links** on its own line. That line is omitted when no links apply.

## Delivery and privacy

Staff outbox rows and initial delivery evidence are written in the same SQL transaction as the accepted action. Dispatch begins after commit. The recurring outbox sweep recovers pending rows after interruption. Delivery rechecks staff identity, current access, active status, primary address and the preference for the selected notice. Retries use the same operation, saved subject and body.

`requestUrl` is blank when the configured staff URL is absent or invalid; the application never invents a host. Staff templates do not receive patron name, barcode, or email tokens.

The diagnostic test email is a transport check, not a business notification. Use the [email operations procedure](../operations/test-email.md) for test delivery and live acceptance.
