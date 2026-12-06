# Documentation

This directory contains maintained application contracts, deployment guides, and operator procedures. Completed porting campaigns, one-off implementation plans, review packets, and historical acceptance logs are preserved in Git history rather than kept in the current documentation tree.

## Architecture and technical contracts

- [Patron identity](architecture/patron-identity.md) — native Polaris identity, barcode aliases, and notification/fulfillment correlation.
- [Polaris mutations](architecture/polaris-mutations.md) — pickup and hold write boundaries, dispatch evidence, and uncertain outcomes.
- [Polaris search](architecture/polaris-search.md) — catalog research, exact BIB lookup, holdings, purchase discovery, and direct queue actions.
- [Staff search](architecture/staff-search.md) — scoped staff search, matching, ranking, paging, and stale-result behavior.
- [Staff workflows](architecture/staff-workflows.md) — staff scope, patron-code eligibility, UI state ownership, and mutation boundaries.
- [Email notifications](architecture/email-notifications.md) — staff notification producers, recipients, template scope, and outbox behavior.

The higher-level system design is in the repository's [architecture](../ARCHITECTURE.md), [stack](../STACK.md), [product](../PRODUCT.md), and [design](../DESIGN.md) documents.

## Deployment

- [Production IIS commissioning](deployment/production-iis.md) — first production host, SQL, Entra, runner, release, verification, and recovery.
- [DEVWEB IIS setup and upgrade](deployment/test-iis-activation.md) — existing test host, identities, permissions, and upgrade requirements.

## Operations

- [Manual workflow replay](operations/manual-workflow.md) — safe replay, queue acknowledgement, and Operations review.
- [Manual hold resolution](operations/hold-resolution.md) — evidence required to resolve an uncertain Polaris hold operation.
- [Email operations and testing](operations/test-email.md) — saved test-email workflow, delivery evidence, and controlled live acceptance.
- [Logging diagnostics](operations/logging-diagnostics.md) — log locations, levels, Windows event-log fallback, and temporary diagnostics.

## CI and qualification

The maintained CI contracts live alongside the implementation:

- [Test selection and qualification](../scripts/ci/test-selection.md)
- [Reuse of qualified test evidence](../scripts/ci/test-reuse.md)
- [CI diagnostics](../scripts/ci/README.md)

## Current deployment status

ASAP is the .NET 10 / ASP.NET Core 10 application backed by SQL Server 2022 and the schema-13 DACPAC. The production stable-tag workflow, shared configuration/logging packages, and production commissioning procedure are implemented.

The first production host commissioning and release remain operator tasks. Live Polaris and Postmark acceptance, external mutations, backup/restore rehearsal, Data Protection recovery, and production cutover require separate authorization and evidence. A passing CI run or a historical DEVWEB activation receipt does not establish those outcomes.

PocketBase was an internal proof of concept and was never deployed to production. It has no production data to migrate. Its migration tooling and historical implementation records are retired; Git history remains the archive.
