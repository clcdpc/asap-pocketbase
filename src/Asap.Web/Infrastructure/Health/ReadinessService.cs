using Asap.Web.Infrastructure.Configuration;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Development;
using Microsoft.EntityFrameworkCore;
using Asap.Web.Infrastructure.Jobs;
using Asap.Web.Features.Patron;
using Asap.Web.Infrastructure.Security;

namespace Asap.Web.Infrastructure.Health;

public sealed class ReadinessService(
    ConfigurationLoadResult configurationResult,
    RuntimeInitializationState initializationState,
    IServiceProvider services,
    ILogger<ReadinessService> logger) : IReadinessService
{
    public async Task<ReadinessResult> CheckAsync(CancellationToken cancellationToken, bool requirePolarisConfiguration = true)
    {
        if (!configurationResult.IsValid)
        {
            return ReadinessResult.NotReady("configuration_invalid");
        }

        if (!initializationState.IsHealthy)
        {
            return ReadinessResult.NotReady(initializationState.ErrorCode!);
        }

        var factory = services.GetService<IDbContextFactory<AsapDbContext>>();
        if (factory is null)
        {
            return ReadinessResult.NotReady("database_not_configured");
        }

        try
        {
            await using var context = await factory.CreateDbContextAsync(cancellationToken);
            var version = await context.SchemaVersions
                .AsNoTracking()
                .Where(item => item.Id == 1)
                .Select(item => (int?)item.Version)
                .SingleOrDefaultAsync(cancellationToken);

            if (version != SchemaVersion.ExpectedVersion)
            {
                return ReadinessResult.NotReady("schema_version_mismatch");
            }

            var hangfire = services.GetService<IHangfireSchemaCompatibilityChecker>();
            if (hangfire is not null &&
                await hangfire.GetActualVersionAsync(cancellationToken) !=
                HangfireStorageConfiguration.ExpectedSchemaVersion)
            {
                return ReadinessResult.NotReady("hangfire_schema_version_mismatch");
            }

            if (!requirePolarisConfiguration)
            {
                return ReadinessResult.Ready;
            }

            var polaris = await context.PolarisSettings.AsNoTracking()
                .SingleOrDefaultAsync(item => item.OrganizationId == PolarisConfigurationValidation.SystemOrganizationId,
                    cancellationToken);
            var protector = services.GetService<IntegrationCredentialProtector>();
            if (polaris is null || protector is null ||
                !PolarisConfigurationValidation.TryReadCredentials(polaris, protector, out _, out _))
            {
                return ReadinessResult.NotReady("polaris_configuration_invalid");
            }

            return ReadinessResult.Ready;
        }
        catch (Exception exception) when (SqlReadCancellation.Matches(exception, cancellationToken))
        {
            throw new OperationCanceledException("SQL readiness check was cancelled.", exception, cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger.LogWarning(exception, "SQL readiness check failed.");
            return ReadinessResult.NotReady("database_unavailable");
        }
    }
}
