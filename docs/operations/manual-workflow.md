# Manual workflow replay

**Run workflow now** sends a new UUID for each intentional run. SQL reserves that UUID for the authenticated staff ID, tenant, authentication email and effective organization before Hangfire is called. Each submission, including a replay, checks current staff authority and organization participation. A conflicting identity receives a conflict without the original job ID.

| Interruption | Result of repeating the same authorized command |
| --- | --- |
| Before the SQL reservation commits | The next submission can reserve the UUID and enqueue. |
| After the reservation commits, before a job ID is recorded | Operations reports an unconfirmed enqueue. Only the original reservation holder can enqueue. A worker that receives the job can record its ID. |
| After the job ID is recorded, including a lost HTTP response | Operations returns the recorded job ID. The receipt confirms enqueue only. |
| After the worker claims the run | A second delivery cannot start another workflow batch. An interrupted worker can leave a partially processed batch. Existing queue and hold recovery evidence remains available. |

For an unresolved enqueue, compare the operation UUID with the Hangfire job arguments and the reservation in `asap.ManualWorkflowRun`. A reservation alone cannot establish whether a job exists. Preserve the reservation while investigating. The worker also checks staff authority at execution time.

**Refresh operations** reviews the current queue, organization and email history evidence. Changing a history filter or page invalidates that review. A workflow command saved by a browser before it began sending the UUID stays visible for investigation. The endpoint requires an operation ID.
