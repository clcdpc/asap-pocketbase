using Asap.Web.Infrastructure.Logging;
using Clc.Logging;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Tokens;
using NLog.Targets;

namespace Asap.Tests.Unit;

[TestClass]
public sealed class NLogConfigurationTests
{
    [TestMethod]
    [DataRow(true, false, false)]
    [DataRow(true, true, true)]
    [DataRow(false, false, true)]
    public void RoutesToFallbackOnlyWhenFileLoggingIsUnavailable(bool enabled, bool cannotWrite, bool expectedFallback)
    {
        var root = Directory.CreateTempSubdirectory("asap-log-fallback-");
        try
        {
            var logDirectory = Path.Combine(root.FullName, "Logs");
            if (cannotWrite)
            {
                File.WriteAllText(logDirectory, "blocks directory creation");
            }

            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            var fallback = new MemoryTarget("asap-fallback-fixture") { Layout = "${message}" };
            using var logging = ClcLogging.CreateForDirectory(root.FullName, options =>
            {
                options.File.Enabled = enabled;
                NLogConfiguration.Configure(options, builder.Configuration);
                var configure = options.ConfigureNLog;
                options.ConfigureNLog = configuration =>
                {
                    configure?.Invoke(configuration);
                    NLogConfiguration.AddFallbackTarget(configuration, fallback);
                };
            });
            builder.AddClcLogging(logging);
            using var app = builder.Build();
            const string message = "ASAP fallback fixture";
            app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("Asap.Web.Fixture").LogWarning(message);
            logging.Flush();

            if (expectedFallback)
            {
                CollectionAssert.AreEqual(new[] { message }, fallback.Logs.ToArray());
                Assert.IsFalse(Directory.Exists(logDirectory));
            }
            else
            {
                Assert.IsEmpty(fallback.Logs);
                var path = Directory.GetFiles(logDirectory, "*.log").Single();
                using var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                using var reader = new StreamReader(file);
                StringAssert.Contains(reader.ReadToEnd(), message);
            }
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [TestMethod]
    public void HostsWriteIsolatedPlaintextWithCategoryPolicyCorrelationAndSafeIssuerRejection()
    {
        var root = Directory.CreateTempSubdirectory("asap-logging-");
        try
        {
            foreach (var name in new[] { "first", "second" })
            {
                var builder = WebApplication.CreateBuilder();
                builder.Configuration["Logging:LogLevel:Configured"] = "Debug";
                builder.Logging.ClearProviders();
                using var logging = ClcLogging.CreateForDirectory(Path.Combine(root.FullName, name),
                    options => NLogConfiguration.Configure(options, builder.Configuration,
                        new Dictionary<string, string?> { ["Legacy.Category"] = "Trace" }));
                builder.AddClcLogging(logging);
                using (var host = builder.Build())
                {
                    Assert.HasCount(1, host.Services.GetServices<ILoggerProvider>().ToArray());
                    var factory = host.Services.GetRequiredService<ILoggerFactory>();
                    foreach (var category in new[] { "Asap.Web.Feature", "Hangfire.Server", "Microsoft.Hosting.Lifetime" })
                    {
                        Assert.IsTrue(factory.CreateLogger(category).IsEnabled(LogLevel.Information), category);
                    }
                    foreach (var category in new[] { "Other", "Microsoft.EntityFrameworkCore.Database.Command", "System.Net.Http.HttpClient" })
                    {
                        Assert.IsFalse(factory.CreateLogger(category).IsEnabled(LogLevel.Information), category);
                    }
                    Assert.IsTrue(factory.CreateLogger("Configured").IsEnabled(LogLevel.Debug));
                    Assert.IsTrue(factory.CreateLogger("Legacy.Category").IsEnabled(LogLevel.Trace));
                    var logger = factory.CreateLogger("Microsoft.AspNetCore.Authentication.OpenIdConnect.OpenIdConnectHandler");
                    using var scope = logger.BeginScope(new Dictionary<string, object> { ["CorrelationId"] = "correlation-42" });
                    logger.Log(LogLevel.Error, new EventId(17), new SecurityTokenInvalidIssuerException("omit-this"),
                        "Exception occurred while processing message.");
                    logger.Log(LogLevel.Error, new EventId(17), new InvalidOperationException("unrelated-detail"),
                        "Exception occurred while processing message.");
                }
                logging.Dispose();
                var file = Directory.GetFiles(Path.Combine(root.FullName, name, "Logs"), "*.log").Single();
                StringAssert.StartsWith(Path.GetFileName(file), name + "-");
                var output = File.ReadAllText(file);
                StringAssert.Contains(output, "correlation-42 - Exception occurred while processing message.");
                StringAssert.Contains(output, "System.InvalidOperationException: unrelated-detail");
                Assert.IsFalse(output.Contains("omit-this", StringComparison.Ordinal));
            }
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }
}
