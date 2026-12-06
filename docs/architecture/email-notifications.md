# Email notification contracts

## Staff notification producers

| Message | Producer | Recipients | Template scope |
| --- | --- | --- | --- |
| New patron purchase request | Public and staff-assisted suggestion creation | Active eligible staff who can view the request and opted in through Profile; primary notification address | Request library override, then System default |
| Title request assignment | Assignment mutation | Assigned staff member; primary notification address | Request library, then System default |
| Purchase reminder | Purchase mutation when a reminder is requested | Eligible request staff; primary notification address | Request library, then System default |
| Additional-copy reminder or assignment | Additional-copy create and assignment mutations | Eligible task staff; primary notification address | Source request library, then System default |
| Weekly action summary | Weekly summary job | Active opted-in staff in the authorized scope; primary address and distinct additional weekly address when configured | Library scope, then System default |

Both public and staff-assisted submissions notify eligible subscribed staff, including the submitting staff member. Library staff receive only their library's requests. Active System super-admins can receive requests across authorized libraries; each message uses the request-owning library's template and email policy.

## Templates and research links

New-request and assignment templates can include `{{researchLinks}}`. Configure the public catalog title-search URL in Settings under External search providers, enable it at System or library scope, and use `{{title}}` in the URL. The seeded catalog row is disabled with an empty destination. Other providers use their configured labels, order, and title or identifier placeholders.

The built-in templates place the links near the title. A customized System or library template can insert **Catalog and research links** on its own line. That line is omitted when no links apply.

## Delivery and privacy

New-request outbox rows and initial delivery evidence are written in the same SQL transaction as the accepted request. Dispatch begins after commit; the recurring outbox sweep recovers pending rows after interruption. Delivery rechecks staff identity, current access, active status, primary address, and the new-request preference. Subject and body are rendered and saved at submission time.

`requestUrl` is blank when the configured staff URL is absent or invalid; the application never invents a host. Staff templates do not receive patron name, barcode, or email tokens.

The diagnostic test email is a transport check, not a business notification. Use the [email operations procedure](../operations/test-email.md) for test delivery and live acceptance.