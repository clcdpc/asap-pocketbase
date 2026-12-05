# Polaris pickup and mutation contracts

ASAP treats Polaris as an external system. Local SQL transactions cannot roll back a provider write, and an HTTP status alone does not establish whether a mutation took effect.

## Pickup identity

Polaris pickup choices are branch-level locations. System organization 1 is not an operational pickup branch. Branch identity is distinct from library authorization: the registered branch supplies the PAPI hold member context, while active library scope and current policy govern permission.

ASAP preserves whether `RequestPickupBranchID` was omitted or explicitly supplied. Only a genuinely omitted preference may use the registered-branch fallback, and only when that branch appears in the patron's current eligible pickup list. An explicit zero or System organization 1 is treated as no usable preference and does not fall back. A positive current preference must appear in the refreshed eligible list. Malformed, duplicate, negative, or coerced values fail closed.

Existing-hold adoption treats `PickupBranchID` as optional historical metadata. Omission and explicit zero/System values remain unknown (`NULL`); malformed or contradictory values reject the read. Current patron registration does not prove the original requesting organization for an earlier hold.

## Durable mutation boundary

Pickup changes and hold create/reply operations commit local intent before calling PAPI. The operation journal retains the request, attempt, frozen patron/BIB association, target, phase, owner/lease evidence, and dispatch state. Provider calls happen outside SQL transactions; local acceptance is committed separately after the result is established.

The adapter observes entry into the provider transport hook. Entering that hook means the mutation may have been sent. Positive evidence that transport was never entered can produce an explicit no-dispatch result. A missing response, timeout, cancellation after dispatch, unsuccessful HTTP status alone, malformed body, or incoherent response remains uncertain.

Caller cancellation propagates. Expected transport and protocol failures retain their safe provider contracts. Unexpected programming or configuration-invariant exceptions are not disguised as ordinary provider ambiguity. An unfinished durable marker prevents automatic replay when an outcome is uncertain.

## Recovery rules

- Never infer provider success or no-effect from elapsed time, an empty search, a timeout, or a requested cancellation.
- Never replay a create/reply or pickup mutation whose dispatch may have occurred.
- Reconcile using the original operation and attempt. Require evidence tied to that exact operation; do not infer a final hold ID from a conversation GUID, qualifier, or BIB.
- A lease expiry or takeover fences later SQL writes but cannot recall a provider call already sent or stop a paused executor from reaching the external call.
- For an uncertain marked operation, establish that all potentially responsible Hangfire executions, request hosts, and overlapping IIS workers have ended. Provider work already sent still requires definitive outcome evidence.
- Keep the mutation barrier when evidence is incomplete. Use the [manual hold-resolution procedure](../operations/hold-resolution.md) for operator-verified resolution.

Accepted success completes the local request, event, and notification work once. Accepted no-effect resolution does not immediately issue a replacement hold; a later ordinary eligible visit must acquire a new operation and repeat current prechecks.
