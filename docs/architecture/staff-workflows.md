# Staff workflow boundaries

## Identity and scope

Staff identity comes from the accepted server-side session. Every staff operation rechecks the current staff record, active status, role, and effective library scope at the mutation boundary. Library staff and administrators remain scoped to their active library; System-wide access belongs only to an authorized super-admin and must be explicit. Client-supplied scope is context, not authority.

## Staff-created suggestions

Staff-created suggestions bypass the patron weekly submission-count limit but do not bypass the effective servicing library's patron-code restrictions. Staff cannot override those restrictions through New suggestion or quick-create.

Code rejection uses `patron_ineligible` with fixed staff-facing text identifying the Polaris patron code and selected servicing library. Library-scope rejection remains `patron_library_forbidden`. Mixed code/library exclusion uses `patron_selection_ineligible` with a general explanation; excluded candidate details and library-excluded patron-code eligibility are not disclosed. Disabled restrictions, an empty effective allowed-code set, and absent patron-code IDs remain unrestricted.

## Browser state ownership

The accepted session owns actor identity and its epoch; the router owns browser history; the shell owns workspace frames and shared status; feature controllers own their local drafts and feature state. Reads are disposable and cancellable. A submitted mutation outcome and its actor-bound recovery evidence have a separate lifetime from the view that initiated it.

Changing scope, session, route, or parent record invalidates stale reads and prevents older responses from replacing current state. Leaving a view does not silently discard a submitted mutation or authorize replay. Draft departure decisions are explicit; navigation never saves a draft implicitly.

## Mutation and recovery

Local state changes, audit events, outbox rows, and idempotency receipts are committed together in their owning SQL transaction. External provider calls occur outside that transaction and use purpose-specific durable operation journals. A timeout or lost response after possible provider dispatch is uncertain, not proof of failure; ordinary workers do not replay uncertain mutations automatically.

Recover an accepted command using its original operation identity and payload. Recheck current staff authorization before returning recovery evidence. Uncertain Polaris hold operations require the [manual hold-resolution procedure](../operations/hold-resolution.md); a new operation ID or repeated provider write is not a recovery shortcut.
