# Manual workflow replay

**Run workflow now** sends a new UUID for each intentional run. A double-click starts one run even when Hangfire acknowledges it between clicks. SQL reserves that UUID for the authenticated staff ID, tenant, authentication email and effective organization before Hangfire is called. Each submission, including a replay, checks current staff authority and organization participation. A conflicting identity receives a conflict without the original job ID.

| Interruption | Result of repeating the same authorized command |
| --- | --- |
| Before the SQL reservation commits | The next submission can reserve the UUID and enqueue. |
| After the reservation commits, before a job ID is recorded | Operations reports an unconfirmed enqueue. Only the original reservation holder can enqueue. A worker that receives the job can record its ID. |
| After the job ID is recorded, including a lost HTTP response | Operations returns the recorded job ID. The receipt confirms enqueue only. |
| After the worker claims the run | A second delivery cannot start another workflow batch. An interrupted worker can leave a partially processed batch. Existing queue and hold recovery evidence remains available. |

For an unresolved enqueue, compare the operation UUID with the Hangfire job arguments and the reservation in `asap.ManualWorkflowRun`. A reservation alone cannot establish whether a job exists. Preserve the reservation while investigating. The worker also checks staff authority at execution time.

**Run workflow now** posts only to `/api/asap/staff/workflow/manual-runs`, which requires the UUID. Earlier servers never handled that route. A command saved against the old `run-now` route stays visible for investigation even if it contains a UUID, since an earlier server could have ignored it.

Returning with Browser Back restores the current tab’s journal. Operations replaces the pending entry with its resolved command ID in the same storage slot, which works even when session storage is full. A restored page can release a command another page already acknowledged. Operations checks the journal again before recording or sending a command. A failed session check before the first workflow or test-email POST leaves the controls available. Test email also rechecks the saved scope and draft state after the session check. An earlier unconfirmed POST still needs review.

Reload protects the original command through the session check for a retry. If Operations cannot save the command or newer review evidence, it asks the user to keep the page open until storage is available.

**Refresh operations** reviews the queue, active libraries and email history. Changing a history filter or page, partially entering a date, or changing the libraries in an aggregate command invalidates its approval. An uncertain email retry requires the original SQL row version and an exact read of that row. A later scoped history read can revoke approval if it sees the row advance or lose eligibility. Operations shows the observed state and retains the unconfirmed command.

An inactive library can make the same email row version ineligible. Operations retains this evidence across reload. A fresh review can approve that version again when the exact history read confirms retry eligibility using a newer organization row version.

Email retry requires the server to certify a pre-send `mail_not_configured` failure. A timeout or cancellation during provider dispatch leaves delivery uncertain. A newer row in visible history can revoke an older exact lookup. Observations of the same SQL row version must agree on status and failure code after removing SQL padding. Resolving a sent result requires a valid sent timestamp. A test email acknowledgement requires a valid row version and, for suppression, a suppression reason. The original request remains available for review if its acknowledgement is unreadable. A conflict blocks another send until newer evidence is confirmed. If the write fails, Operations keeps the page in its current scope until the conflict can be saved. Library removals take effect even when the queue read fails, and restoring a library requires fresh review before retry. The browser rechecks the row and library immediately before sending a retry and accepts its acknowledgement only when the same row has a newer SQL row version.

If the response to an email retry was lost, **Acknowledge newer email status** records the original row and versions once a current review sees that the old version can no longer be retried. The action releases the command for the tab while retaining the reference and unresolved outcome. It sends no request. A confirmed result whose receipt could not be saved can be retained by refreshing Operations once browser storage is available again.
