# Manual hold resolution

Use this procedure only to resolve an existing Polaris hold operation whose outcome cannot be established automatically. It is not permission to force a retry or create a replacement hold.

## Required evidence

Resolution is limited to an authorized super-admin and the current version of one existing operation. Identify its request, numbered attempt, and frozen patron/BIB association. Keep secrets and raw patron payloads out of evidence, screenshots, and logs.

For a **succeeded** resolution, obtain an inspectable final provider response or authoritative report/support record proving that this exact attempt finalized the hold. Record its provenance and connection to the operation. A generic successful HTTP response, pending policy prompt, same-BIB hold, sole new hold, BIB number, or bare hold ID is insufficient. A proven success may have no obtainable final `HoldRequestID`; use null in that case. Supply a final ID only when the evidence proves its mapping to this operation. Never use a conversation RequestGUID, qualifier, or BIB as the final ID.

For a **not performed** resolution after a dispatch marker, obtain a correlated final result proving no hold can result, no required reply remains pending, and later acceptance is excluded. Empty searches, timeouts, visibility lag, requested cancellation, and elapsed time do not prove no effect. If that proof is unavailable, leave the operation `operator_required`.

An acquired operation with no create/reply dispatch markers is different: SQL can establish and fence a never-dispatched state. That proof does not require an external provider report or termination of a worker that can no longer acquire its dispatch marker.

## Exclude every possible executor

A dispatch marker can be committed before the provider invocation. Lease expiry or takeover fences later SQL writes but cannot recall a call already sent or prevent a paused executor from later reaching the external call.

For an uncertain marked operation, establish that every potentially responsible execution has actually ended or been terminated. Account for current and superseded Hangfire executions, interactive request hosts, and overlapping IIS worker processes. A disabled schedule, stop request, cancellation token, or expired lease is not proof of process termination.

When needed, stop the affected application/workers and verify that every responsible process, including overlapping old workers, has exited. Record execution/process identities, completion or termination time, method, and inspectable operations reference. Provider work already sent still requires definitive outcome evidence; killing a local worker alone does not prove provider no-effect.

Restart only a validated artifact/configuration under ordinary startup gates. Sign in again, refresh the operation/version, and verify the evidence still applies. Submit the operation-specific proof and executor-exclusion attestations with separate references. A new owner, changed operation, or changed authorization requires a fresh evaluation.

## Application boundary

These are operator-verified external facts. The application checks current authorization, operation version, ownership, phase, and association, then records the accepted decision in the existing journal/event/administrative audit. It does not independently authenticate an external support report or physically terminate workers because an operator checks a box.

Rejected or inconclusive resolution leaves the mutation barrier and business state intact. Accepted success completes local request/event/mail work once. Accepted no-effect resolution does not immediately create a replacement hold; a later eligible visit requires a new active-library acquisition and fresh prechecks. No resolution authorizes guessing a final ID or replaying an uncertain create/reply.

Hold mail describes the frozen operation pickup. A reliable pickup name is used only when its ID agrees with the operation. If no reliable name exists, mail confirms placement without naming a location; it never substitutes the request's historical preferred pickup name.