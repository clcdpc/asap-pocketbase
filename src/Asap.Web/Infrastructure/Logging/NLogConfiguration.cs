using Microsoft.IdentityModel.Tokens;
using NLog;
using Clc.Logging;
using LogLevel = Microsoft.Extensions.Logging.LogLevel;
using NLog.Filters;
using NLog.Layouts;

namespace Asap.Web.Infrastructure.Logging;

public static class NLogConfiguration
{
    private const string OpenIdConnectHandlerLogger =
        "Microsoft.AspNetCore.Authentication.OpenIdConnect.OpenIdConnectHandler";
    private const int OpenIdConnectExceptionProcessingEventId = 17;

    public static void Configure(
        ClcLoggingOptions options,
        IConfiguration configuration,
        IReadOnlyDictionary<string, string?>? legacyLevels = null)
    {
        options.LogLevels.TryAdd("Default", LogLevel.Warning);
        options.LogLevels.TryAdd("Microsoft.AspNetCore", LogLevel.Warning);
        options.LogLevels.TryAdd("Microsoft.EntityFrameworkCore", LogLevel.Warning);
        options.LogLevels.TryAdd("System.Net.Http.HttpClient", LogLevel.Warning);
        options.LogLevels.TryAdd("Asap.Web", LogLevel.Information);
        options.LogLevels.TryAdd("Hangfire", LogLevel.Information);
        options.LogLevels.TryAdd("Microsoft.Hosting.Lifetime", LogLevel.Information);
        if (legacyLevels is not null)
        {
            foreach (var (category, level) in legacyLevels)
            {
                if (configuration[$"Logging:LogLevel:{category}"] is null)
                {
                    options.LogLevels[category] = Enum.Parse<LogLevel>(level!, ignoreCase: true);
                }
            }
        }
        if (configuration["Logging:File:MaxFileSizeBytes"] is null)
        {
            options.File.MaxFileSizeBytes = 10 * 1024 * 1024;
        }
        options.Layout = new SimpleLayout(
            @"${date:universalTime=false:format=yyyy-MM-dd HH\:mm\:ss.fff zzz} [${level:uppercase=true}] ${logger} ${scopeproperty:item=CorrelationId} - ${message}${onexception:inner=${newline}${exception:format=tostring}}");
        options.ConfigureNLog = nlog =>
        {
            foreach (var rule in nlog.LoggingRules)
            {
                rule.FilterDefaultAction = FilterResult.Log;
                rule.Filters.Add(new WhenMethodFilter(logEvent =>
                    IsExpectedIssuerRejection(logEvent) ? FilterResult.Ignore : FilterResult.Neutral));
            }
        };
    }

    private static bool IsExpectedIssuerRejection(LogEventInfo logEvent) =>
        string.Equals(logEvent.LoggerName, OpenIdConnectHandlerLogger, StringComparison.Ordinal) &&
        logEvent.Level == NLog.LogLevel.Error &&
        logEvent.Message == "Exception occurred while processing message." &&
        logEvent.Exception is SecurityTokenInvalidIssuerException &&
        logEvent.Properties.TryGetValue("EventId", out var eventId) &&
        eventId is int id && id == OpenIdConnectExceptionProcessingEventId;
}
