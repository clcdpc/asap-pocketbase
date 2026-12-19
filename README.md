# Auto Suggest a Purchase (ASAP)

ASAP is a self-hosted material-suggestion system for public libraries using the Polaris ILS. Patrons submit suggestions through the public portal; staff review, purchase, place holds, and track fulfillment from the staff portal.

The application is ASP.NET Core 10 on .NET 10 with SQL Server 2022. The SDK-style DACPAC in `database/Asap.Database` owns the ASAP schema. The web application uses Entra authentication, EF Core for ordinary persistence, selective parameterized ADO.NET/raw SQL for established feature queries, and Hangfire for recurring work. Tracked browser source lives under `src/Asap.Web/Frontend` and is copied to generated `wwwroot` by MSBuild.

See the [documentation index](docs/README.md), [architecture](ARCHITECTURE.md), [stack](STACK.md), [product](PRODUCT.md), and [design system](DESIGN.md).

## Prerequisites

- .NET SDK 10.0.405 or the compatible SDK selected by `global.json`.
- SQL Server 2022 for development and real-SQL tests.
- Node.js 24.15.0 or later in the 24.x series for frontend tests. Browser suites also require installed Chromium.
- Python 3 on Linux for owned test subprocess cleanup (hosted CI supplies it).
- An Entra test identity/configuration for local authenticated journeys.

## Local development

1. Copy `src/Asap.Web/Development.local.example.json` to the ignored `src/Asap.Web/Development.local.json` and replace local paths, connection strings, and test credentials. Keep this file out of commits; build and publish output exclude it.
2. Start the application with the configured HTTPS launch profile:

   ```powershell
   dotnet run --project src/Asap.Web/Asap.Web.csproj --launch-profile https
   ```

   Development reads the private file through the shared configuration reader. Local hosts log to stderr. The application serves both portals and exposes `/health/live` and `/health/ready`.
3. Apply the current DACPAC to a development SQL database before exercising persistence features.

Operational configuration, Data Protection keys, and logs belong outside the replaceable application directory. Deployment does not create or overwrite those files.

## Build and test

```powershell
dotnet restore Asap.sln
dotnet build Asap.sln --configuration Release
npm ci
npm test
```

The Node suite discovers `tests/*.test.js` plus the portable acceptance files declared in `tests/frontend-tests.json`. See [acceptance prerequisites](tests/acceptance/README.md) for other separately invoked suites. The complete .NET suite uses real SQL Server and deterministic Polaris/Postmark boundaries:

```powershell
dotnet test --project tests/Asap.Tests/Asap.Tests.csproj --configuration Release
npm run test:browser
```

Set `ASAP_TEST_SQL_CONNECTION_STRING` when the local SQL connection is not the default integrated localhost connection. Browser journeys run against loopback Kestrel with real SQL; ordinary CI does not require live Polaris, Postmark, or IIS.

## Database lifecycle

SQL Server 2022 and the schema-13 DACPAC are the supported database baseline. The DACPAC supports fresh databases and repeat deployment of schema 13. Unsupported versions fail explicitly. The application and deployment scripts do not automatically reset a configured database.

PocketBase was an internal proof of concept, never a production deployment. It had no production data to migrate. Its migration executable and historical compatibility paths are retired; Git history preserves that work.

## IIS deployment

DEVWEB deploys the exact qualified package after Full CI. Main snapshots and explicit `vX.Y.Z-test.N` tags retain their existing DEV deployment behavior. See [DEVWEB setup and upgrade](docs/deployment/test-iis-activation.md). The recorded initial activation of `v1.0.0-test.32` proves that deployment's activation, HTTPS readiness, and state recording; it does not establish today's installed commit or host health.

Production deployment is authorized when a designated release actor pushes a new protected, immutable `vX.Y.Z` tag on a commit reachable from `main`. Deployment requires successful Full CI and the repository variable `ASAP_PRODUCTION_DEPLOYMENT_ENABLED=true`. The `asap-production` environment admits version tags without manual approval. See [production IIS commissioning](docs/deployment/production-iis.md).

## Production status

The production workflow, shared configuration/logging integration, and commissioning procedure are implemented. Production host provisioning, release authorization, and the first deployment remain operator tasks. Live Polaris/Postmark acceptance, external mutations, backup/restore rehearsal, Data Protection recovery, and cutover require separate authorization and evidence. Passing CI or a historical DEVWEB receipt does not establish those outcomes.

## License

This project is licensed under the terms included in [COPYING.md](COPYING.md).
