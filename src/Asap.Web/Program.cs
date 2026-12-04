using Asap.Security;
using Asap.Web.Features.Email;
using Asap.Web.Features.Staff;
using Asap.Web.Infrastructure.Configuration;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Development;
using Asap.Web.Infrastructure.Health;
using Asap.Web.Infrastructure.Http;
using Asap.Web.Infrastructure.Jobs;
using Asap.Web.Infrastructure.Logging;
using Asap.Web.Infrastructure.Security;
using Hangfire;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Clc.Configuration;
using Clc.Logging;
using System.Threading.RateLimiting;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Administration;
using Asap.Web.Features.Analytics;

if (ClcConfigurationCommandLine.TryHandle(args, Program.ApplicationDirectoryName, out var exitCode))
{
    return exitCode;
}

// WebApplicationFactory supplies its per-host fixture settings as arguments.
var hostEnvironment = Environment.GetEnvironmentVariable("DOTNET_ENVIRONMENT")
    ?? Environment.GetEnvironmentVariable("ASPNETCORE_ENVIRONMENT")
    ?? Environments.Production;
var builder = WebApplication.CreateBuilder(new WebApplicationOptions
{
    EnvironmentName = hostEnvironment,
    Args = string.Equals(hostEnvironment, "Testing", StringComparison.OrdinalIgnoreCase) ? args : []
});
builder.Services.ConfigureHttpJsonOptions(options =>
{
    options.SerializerOptions.AllowDuplicateProperties = false;
});

var testing = builder.Environment.IsEnvironment("Testing");
var local = testing || builder.Environment.IsDevelopment();
ConfigurationLoadResult configurationResult;
if (local)
{
    var path = testing ? builder.Configuration["Asap:ConfigFile"] : "Development.local.json";
    configurationResult = ExternalConfigurationLoader.LoadLocal(path, builder.Environment.ContentRootPath,
        allowFileWithinContentRoot: true, allowSqlAuthenticationForTesting: testing, builder.Configuration);
}
else
{
    try
    {
        builder.AddClcConfiguration(Program.ApplicationDirectoryName);
    }
    catch (ClcConfigurationException error)
    {
        Console.Error.WriteLine(error.Message);
        return 1;
    }

    var paths = builder.GetClcApplicationPaths();
    configurationResult = ExternalConfigurationLoader.Bind(builder.Configuration, paths.ConfigurationFilePath,
        builder.Environment.ContentRootPath, allowFileWithinContentRoot: false);
    if (configurationResult.Value?.Application.LogPath is { } logPath &&
        !Path.TrimEndingDirectorySeparator(Path.GetFullPath(logPath)).Equals(Path.Combine(paths.ApplicationDataDirectory, "Logs"),
            OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
    {
        configurationResult = ConfigurationLoadResult.Invalid("log_path_must_match_application_logs");
    }
}
var externalConfiguration = configurationResult.Value;
var certificate = externalConfiguration is null
    ? null
    : CertificateLocator.FindWithPrivateKey(
        externalConfiguration.Application.DataProtectionKeyEncryptionCertificateThumbprint!);

if (externalConfiguration is not null && certificate is null)
{
    configurationResult = new ConfigurationLoadResult(
        null,
        configurationResult.SourcePath,
        ["data_protection_certificate_unavailable"]);
    externalConfiguration = null;
}
else if (externalConfiguration is not null &&
         !Directory.Exists(externalConfiguration.Application.DataProtectionKeysPath))
{
    configurationResult = new ConfigurationLoadResult(
        null,
        configurationResult.SourcePath,
        ["data_protection_path_unavailable"]);
    externalConfiguration = null;
}

builder.Logging.ClearProviders();
void ConfigureLogging(ClcLoggingOptions options)
{
    NLogConfiguration.Configure(options, builder.Configuration, externalConfiguration?.LogLevelOverrides);
    if (local || externalConfiguration is null)
    {
        options.File.Enabled = false;
    }
}

try
{
    if (local)
    {
        builder.AddClcLogging(Program.ApplicationDirectoryName, ConfigureLogging);
    }
    else
    {
        builder.AddClcLogging(ConfigureLogging);
    }
}
catch (Exception error) when (error is ArgumentException or InvalidOperationException or FormatException)
{
    Console.Error.WriteLine("ASAP logging configuration is invalid. Check Logging:LogLevel and Logging:File.");
    return 1;
}

builder.Services.AddSingleton(configurationResult);
builder.Services.AddSingleton<RuntimeInitializationState>();
builder.Services.AddSingleton<IReadinessService, ReadinessService>();
var patronLoginRateLimit = externalConfiguration?.PatronLoginRateLimit ?? new PatronLoginRateLimitOptions();
builder.Services.AddRateLimiter(options =>
{
    options.AddPolicy("patron-login", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            httpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown",
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = patronLoginRateLimit.PermitLimit,
                Window = TimeSpan.FromSeconds(patronLoginRateLimit.WindowSeconds),
                QueueLimit = 0,
                AutoReplenishment = true
            }));
    options.OnRejected = async (context, cancellationToken) =>
    {
        context.HttpContext.Response.StatusCode = StatusCodes.Status429TooManyRequests;
        if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
        {
            context.HttpContext.Response.Headers.RetryAfter =
                Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds)).ToString();
        }
        await context.HttpContext.Response.WriteAsJsonAsync(
            new { message = "Too many login attempts. Please try again later." },
            cancellationToken);
    };
});

if (externalConfiguration is not null)
{
    builder.Services.AddSingleton(externalConfiguration);
    builder.Services.AddDbContextFactory<AsapDbContext>(options =>
        options.UseSqlServer(externalConfiguration.ConnectionStrings.AsapDatabase));
    builder.Services.AddHangfire(configuration => configuration
        .SetDataCompatibilityLevel(CompatibilityLevel.Version_180)
        .UseSimpleAssemblyNameTypeSerializer()
        .UseRecommendedSerializerSettings()
        .UseSqlServerStorage(
            externalConfiguration.ConnectionStrings.HangfireDatabase,
            HangfireStorageConfiguration.CreateRuntimeOptions()));

    builder.Services
        .AddDataProtection()
        .SetApplicationName(SecurityContract.DataProtectionApplicationName)
        .PersistKeysToFileSystem(new DirectoryInfo(externalConfiguration.Application.DataProtectionKeysPath!))
        .ProtectKeysWithCertificate(certificate!);

    builder.Services.AddSingleton<IntegrationCredentialProtector>();
    builder.Services.AddSingleton(TimeProvider.System);
    builder.Services.AddHttpClient("Polaris");
    builder.Services.AddHttpClient("Postmark");
    builder.Services.AddSingleton<PatronConfigurationService>();
    builder.Services.AddSingleton<PatronSessionService>();
    builder.Services.AddSingleton<PatronSuggestionService>();
    builder.Services.AddSingleton<PickupPreferenceMutationService>();
    builder.Services.AddSingleton<StaffSuggestionService>();
    builder.Services.AddTransient<IdentifierLookupJobs>();
    builder.Services.AddSingleton<IIdentifierLookupDispatcher, IdentifierLookupDispatcher>();
    builder.Services.AddSingleton<StaffEligibilityService>();
    builder.Services.AddSingleton<StaffSignInService>();
    builder.Services.AddSingleton<StaffProfileService>();
    builder.Services.AddSingleton<StaffLifecycleService>();
    builder.Services.AddSingleton<AdministrationService>();
    builder.Services.AddSingleton<AnalyticsService>();
    builder.Services.AddSingleton<TitleRequestViewService>();
    builder.Services.AddSingleton<SubmissionSearchService>();
    builder.Services.AddSingleton<TitleRequestMutationService>();
    builder.Services.AddSingleton<AdditionalCopyService>();
    builder.Services.AddSingleton<StaffPickupService>();
    builder.Services.AddSingleton<WorkflowProcessingGuard>();
    builder.Services.AddSingleton<QueueProgressService>();
    builder.Services.AddSingleton<WorkflowProcessingService>();
    builder.Services.AddSingleton<ManualWorkflowRuns>();
    builder.Services.AddTransient<BackgroundWorkflowJobs>();
    builder.Services.AddSingleton<HoldPlacementService>();
    builder.Services.AddStaffAuthentication(externalConfiguration, builder.Environment);
    if (builder.Environment.IsEnvironment("Testing") &&
        builder.Configuration.GetValue<bool>("Testing:UseDeterministicPatronProvider"))
    {
        builder.Services.AddSingleton<Asap.Web.Infrastructure.Testing.DeterministicTestingPatronProvider>();
        builder.Services.AddSingleton<IPatronProvider>(services =>
            services.GetRequiredService<Asap.Web.Infrastructure.Testing.DeterministicTestingPatronProvider>());
        builder.Services.AddSingleton<IStaffPolarisProvider>(services =>
            services.GetRequiredService<Asap.Web.Infrastructure.Testing.DeterministicTestingPatronProvider>());
        builder.Services.AddSingleton<IPolarisReferenceProvider>(services =>
            services.GetRequiredService<Asap.Web.Infrastructure.Testing.DeterministicTestingPatronProvider>());
    }
    else
    {
        builder.Services.AddSingleton<PolarisPatronProvider>();
        builder.Services.AddSingleton<IPatronProvider>(services => services.GetRequiredService<PolarisPatronProvider>());
        builder.Services.AddSingleton<IStaffPolarisProvider>(services => services.GetRequiredService<PolarisPatronProvider>());
        builder.Services.AddSingleton<IPolarisReferenceProvider>(services => services.GetRequiredService<PolarisPatronProvider>());
    }
    builder.Services.AddHostedService<DataProtectionInitializer>();
    builder.Services.AddSingleton<RecipientDomainPolicy>();
    builder.Services.AddSingleton(EmailOutboxRuntimeOptions.Default);
    builder.Services.AddTransient<EmailOutboxJobs>();
    builder.Services.AddSingleton<EmailOperationsService>();
    builder.Services.AddSingleton<IEmailOutboxDispatcher, EmailOutboxDispatcher>();
    builder.Services.AddSingleton<IHangfireSchemaCompatibilityChecker, HangfireSchemaCompatibilityChecker>();
    if (externalConfiguration.EmailSafety.DeliveryMode == "postmark")
    {
        builder.Services.AddSingleton<IEmailSender, PostmarkEmailSender>();
    }
    else
    {
        builder.Services.AddSingleton<IEmailSender>(services => new FileEmailSender(
            externalConfiguration.EmailSafety.CapturePath!,
            services.GetRequiredService<TimeProvider>()));
    }
    builder.Services.AddSingleton<DacpacDeploymentService>();
    builder.Services.AddHostedService<DevelopmentDatabaseInitializer>();
    builder.Services.AddHostedService<StaffBootstrapHostedService>();
    builder.Services.AddHostedService<HangfireWorkerHostedService>();
}

var app = builder.Build();

if (!configurationResult.IsValid)
{
    app.Logger.LogError(
        "ASAP startup configuration is invalid. Error codes: {ConfigurationErrors}",
        string.Join(',', configurationResult.Errors));
}

app.UseMiddleware<CorrelationIdMiddleware>();
app.UseRateLimiter();
app.UseDefaultFiles();
if (externalConfiguration is not null)
{
    app.UseMiddleware<PatronContentSecurityPolicyMiddleware>();
    app.UseMiddleware<BusinessReadinessMiddleware>();
}
app.UseFrontendStaticFiles();

if (externalConfiguration is not null)
{
    app.UseAuthentication();
    app.UseMiddleware<StaffCurrentUserMiddleware>();
    app.UseAuthorization();
}

app.MapGet("/health/live", () => Results.Json(new { status = "healthy" }));
app.MapGet("/health/ready", async (IReadinessService readiness, CancellationToken cancellationToken) =>
{
    var result = await readiness.CheckAsync(cancellationToken);
    return Results.Json(
        new { status = result.IsReady ? "healthy" : "unhealthy" },
        statusCode: result.IsReady ? StatusCodes.Status200OK : StatusCodes.Status503ServiceUnavailable);
});

if (externalConfiguration is not null)
{
    app.MapPatronEndpoints();
    app.MapStaffAuthenticationEndpoints();
    app.MapStaffLifecycleEndpoints();
    app.MapAdministrationEndpoints();
    app.MapTitleRequestEndpoints();
    app.MapSubmissionSearchEndpoints();
    app.MapAdditionalCopyEndpoints();
    app.MapAnalyticsEndpoints();
    app.UseHangfireDashboard(
        "/hangfire",
        new Hangfire.DashboardOptions
        {
            Authorization = [new Asap.Web.Infrastructure.Jobs.HangfireDashboardAuthorizationFilter()]
        });
}

app.Run();
return 0;

public partial class Program
{
    internal const string ApplicationDirectoryName = "clc-asap";
}
