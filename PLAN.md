# ASAP Development Plan

## Current development

Develop the .NET 10 / ASP.NET Core 10 application on `main`, with SQL Server 2022 and the schema-13 DACPAC. The [documentation index](docs/README.md) contains maintained architecture, deployment, and operator guidance. [CI qualification](scripts/ci/test-selection.md) and [evidence reuse](scripts/ci/test-reuse.md) define the required validation contracts.

## Maintained development gates

1. Build the complete solution in Release with zero warnings and errors.
2. Discover the complete native .NET test population and its disjoint Browser and non-browser partitions. Require exact discovered identities, complete passing outcomes, nonzero expected-test guards and zero skips. Use real SQL Server 2022 and deterministic provider boundaries.
3. Run every retained root frontend test and the portable acceptance files declared in `tests/frontend-tests.json`. Keep complete per-file receipts. Run the Browser partition's Playwright journeys and frontend asset contracts, preserving axe, origin, page-error, image and overflow guards.
4. Use the three hosted qualification workers: Frontend, CI checks and package; Non-browser .NET/SQL; and Browser/SQL. Each builds the exact tested source. Keep fixture commands serial within each worker. Guarded evidence reuse must revalidate matching inputs, exact discovered coverage and successful original execution; current-head checks and packaging remain required.
5. Publish Web with its DACPAC, verify frontend/vendor bytes and publish exclusions, and validate the IIS ZIP's exact identity and digest before extraction. Keep build/test/package separate from the IIS activation runner. Deployment-script `-ValidateOnly` must not mutate an IIS host.
6. Check documentation links, removed imports/paths/scripts, secrets, generated output, and whitespace.

## Operational work

- Commission the production host, SQL identities, Data Protection certificate, GitHub environment, protected release tags, and restricted production runner using the [production IIS guide](docs/deployment/production-iis.md).
- Complete the first controlled production release and record the deployment receipt and post-deployment checks.
- Complete live Polaris and Postmark acceptance, including any external mutations, only with explicit operational authorization.
- Rehearse database restore, Data Protection recovery, and host disaster recovery before broad cutover.
- Keep optional synthetic seed/reset tooling outside the maintained application qualification gates.
