# Polaris catalog and staff queue contracts

## Catalog lookup

Staff catalog research uses `POST /api/asap/staff/bib-lookup` with the staff request helper and antiforgery token. Request IDs are decimal Int64 strings; BIB IDs are positive Int32 numbers. A supplied `requestId` identifies a title request. Additional-copy research supplies its authorized `libraryOrgId` without a title-request ID.

| Mode | Search |
| --- | --- |
| `title` | Polaris keyword search on title |
| `author` | Polaris keyword search on author |
| `identifier` | Boolean ISBN, UPC, or LCCN search |
| `title_author` | Boolean title phrase combined with author phrase(s) |
| `bib` | Exact lookup by positive BIB ID; not paged |

Paired title/author search keeps the complete title and author as quoted phrases. For supported two-part names and names with middle initials, ASAP also tries a surname-first author phrase. Whitespace is normalized and provider Boolean syntax is escaped. Unsupported literal `#` input is rejected rather than broadened into a wildcard search.

ISBN/UPC normalization removes formatting separators while preserving leading zeros and ISBN check letters. LCCN normalization removes revision suffixes and pads hyphenated serials to six digits. Identifiers remain strings.

Keyword and Boolean routes use 1-based paging with ten provider results per page. The API returns page metadata and the provider's `totalMatches`. Provider order is preserved; duplicate BIBs are removed. Material types 36 and 41 are excluded before detail reads. A short or fully excluded page can still have a next page; a successful empty page after catalog changes permits navigation back.

Exact BIB lookup is used for selected records and holdings. Invalid BIBs return 404; search/provider failures return 502. Contradictory counts, incomplete responses, and provider failures surface as lookup errors without replacing the last accepted page.

## Holdings

Holdings are scoped to the request's persisted library. An All-libraries search omits a library ID when opening detail; a conflicting explicit library is rejected. Research without a request requires an authorized operational library and exposes disabled mutation descriptors.

| Status | Meaning |
| --- | --- |
| `owned_by_library` | Confirmed items at the request's library |
| `owned_by_consortium` | Confirmed consortium holdings outside that library |
| `no_holdings` | Successful lookup confirms zero items |
| `not_holdable` | Items exist, but Polaris reports none holdable |
| `unavailable` | Holdings cannot be established; counts remain unknown |

Unavailable holdings are never represented as zero or inferred consortium ownership. `holdingsErrorCode` distinguishes timeout from general unavailability. Cancellation remains cancellation.

## Approved-purchase discovery

Automatic discovery checks outstanding approved purchases using identifier searches and the System-level excluded TOM list. The default exclusions are eBook (`ebk`) and eAudiobook (`aeb`); an explicitly saved empty list means no exclusions. Unresolved configured codes block evaluation.

Zero matches leave a purchase outstanding. Multiple matches require staff review. A unique candidate requires a valid BIB and corroborating identifier evidence. Staff-verified assignments receive an exact BIB check; when TOM exclusions apply, the control number is checked against the same predicate to account for associated formats.

Before committing, the worker rechecks current exclusions, request identity, scope, queue state, and operation fences. The verified BIB/identifier, promotion result, request transition, and queue outcome are recorded together. Pending holds use the existing durable hold-placement worker; opt-outs close as purchased without a hold.

## Direct queue actions

Direct catalog actions revalidate the request, version, scope, queue state, and hold protections. `catalogFound` preserves the saved automatic-hold preference. `additionalCopy` creates exactly one task for the same source request, library, and selected BIB, and explicitly enables automatic hold for that task.

Queueing does not synchronously place a hold. The existing hold processor checks current patron identity and live holds, adopts a matching existing hold, or follows the established placement/reconciliation protocol.

Local action state, audit events, reminder outbox, and the operation receipt are committed together. The receipt binds the operation ID, frozen command, actor, and result. Concurrent identical operations recover one receipt; a different payload or actor conflicts. If the response is lost or commit status is uncertain, retry only the exact same operation ID and payload after rechecking current access. Never generate a new operation ID to bypass an uncertain result.

Automated SQL, browser, and controlled-provider tests verify local contracts. They do not establish live Polaris behavior or authorize production provider mutations.