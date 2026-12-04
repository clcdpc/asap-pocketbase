using Asap.Web.Infrastructure.Logging;
using Clc.Logging;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Tokens;

namespace Asap.Tests.Unit;

[TestClass]
public sealed class NLogConfigurationTests
{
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
