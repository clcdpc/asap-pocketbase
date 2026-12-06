# Staff search contract

ASAP staff search is a read-only, scoped search across title requests and additional copies.

## Endpoint and authorization

- `POST /api/asap/staff/search` uses the existing staff authentication, current-staff authorization, and antiforgery requirements.
- Search terms are sent in the JSON body. They must not be placed in URLs, browser history, persistent storage, analytics, or application logs.
- Active submission libraries are searchable. Library staff and administrators are always scoped to their current SQL library. Super-admins may select one active library or the authorized all-library scope. System organization 1 is not a selectable library.
- The response owns the effective scope and available choices; client-supplied scope never grants authority.

## Search behavior

- Title workflow groups and additional-copy Open/Closed groups remain distinct.
- Searchable values include title, author, native request ID, submitted identifier, BIB ID, and (for title requests) patron first/last/full name and barcode. Copies do not inherit a patron identity from creator or source links.
- Text matching is case-insensitive and accent-sensitive using `Latin1_General_100_CI_AS_SC`. Whitespace is normalized; every token must match a field on the same submission. LIKE metacharacters are escaped. Quotes, Unicode, and markup are treated as literal text.
- Native request IDs match exact whole numeric tokens. Other identifiers use literal token containment. Overlong numbers must never truncate into a valid request identity.
- Results rank exact identifiers first, then exact title/author/name, then prefixes, then other matches. Ties use copy-before-title and ascending native ID.
- Limits are 160 raw characters, 12 tokens, a 12-row preview, and 25-row full pages (API page size 1–50). Blank input returns idle guidance without scanning requests. Invalid input fails before search, and pages clamp to the last existing page.
- `total` and facets describe the full authorized query scope. `filteredTotal` additionally applies the selected type/status group; neither is merely the preview or current page count. Requests' workflow-tab totals remain independent.

## Data and browser behavior

SQL performs the matching, grouping, and ordering. The service projects minimal rows; it does not materialize activity, notes, email, or provider DTOs for search results. Cancellation flows through HTTP and EF, including empty searches.

Search requests bind query, scope, filter, page, mode, session, and revision. Replacing the query/context, closing the dialog, navigating, or signing out aborts or rejects stale results. Full results retain query and scope only in session memory; reload starts idle and no search history is retained.

Selection carries the typed native ID, accepted scope, and session owner into existing authoritative detail workflows. Those workflows revalidate access and current state. Failed or denied detail preparation preserves the source view and its drafts.
