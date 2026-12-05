using System.Diagnostics;
using System.Runtime.Versioning;
using Microsoft.IdentityModel.Tokens;
using NLog;
using Clc.Logging;
using LogLevel = Microsoft.Extensions.Logging.LogLevel;
using NLog.Config;
using NLog.Filters;
using NLog.Layouts;
using NLog.Targets;
using NLog.Targets.Wrappers;

namespace Asap.Web.Infrastructure.Logging;

public static class NLogConfiguration
{
    internal const string InvalidConfigurationMessage =
        "ASAP logging configuration is invalid. Check Logging:LogLevel and Logging:File.";
    private const string OpenIdConnectHandlerLogger =
        "Microsoft.AspNetCore.Authentication.OpenIdConnect.OpenIdConnectHandler";
    private const int OpenIdConnectExceptionProcessingEventId = 17;

    public static void Configure(
        ClcLoggingOptions options,
        IConfiguration configuration,
        IReadOnlyDictionary<string, string?>? legacyLevels = null,
        bool useWindowsEventLog = false)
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
        var layout = new SimpleLayout(
            @"${date:universalTime=false:format=yyyy-MM-dd HH\:mm\:ss.fff zzz} [${level:uppercase=true}] ${logger} ${scopeproperty:item=CorrelationId} - ${message}${onexception:inner=${newline}${exception:format=tostring}}");
        options.Layout = layout;
        options.ConfigureNLog = nlog =>
        {
            if (useWindowsEventLog && OperatingSystem.IsWindows())
            {
                AddFallbackTarget(nlog, CreateWindowsEventLogTarget(layout));
            }

            foreach (var rule in nlog.LoggingRules)
            {
                rule.FilterDefaultAction = FilterResult.Log;
                rule.Filters.Add(new WhenMethodFilter(logEvent =>
                    IsExpectedIssuerRejection(logEvent) ? FilterResult.Ignore : FilterResult.Neutral));
            }
        };
    }

    internal static bool IsConfigurationError(Exception error) =>
        error is ArgumentException or InvalidOperationException or FormatException;

    internal static void AddFallbackTarget(LoggingConfiguration configuration, Target fallbackTarget)
    {
        var stderr = configuration.FindTargetByName<ConsoleTarget>("stderr")
            ?? throw new InvalidOperationException("Clc.Logging did not register its stderr target.");
        configuration.AddTarget(fallbackTarget);
        if (configuration.FindTargetByName<FallbackGroupTarget>("file-with-stderr-fallback") is { } fileFallback)
        {
            fileFallback.Targets.Insert(fileFallback.Targets.IndexOf(stderr), fallbackTarget);
            return;
        }

        var fallback = new FallbackGroupTarget("asap-fallback") { ReturnToFirstOnSuccess = true };
        fallback.Targets.Add(fallbackTarget);
        fallback.Targets.Add(stderr);
        configuration.AddTarget(fallback);
        foreach (var rule in configuration.LoggingRules)
        {
            var index = rule.Targets.IndexOf(stderr);
            if (index >= 0)
            {
                rule.Targets[index] = fallback;
            }
        }
    }

    [SupportedOSPlatform("windows")]
    private static MethodCallTarget CreateWindowsEventLogTarget(Layout layout)
    {
        return new MethodCallTarget("asap-windows-event-log", (logEvent, parameters) =>
        {
            const int maximumCharacters = 16 * 1024;
            var message = $"ASAP logging fallback: {parameters[0]}";
            if (message.Length > maximumCharacters)
            {
                message = message[..maximumCharacters] + " (truncated)";
            }
            var type = logEvent.Level >= NLog.LogLevel.Error ? EventLogEntryType.Error :
                logEvent.Level == NLog.LogLevel.Warn ? EventLogEntryType.Warning : EventLogEntryType.Information;
            EventLog.WriteEntry(".NET Runtime", message, type, eventID: 1000);
        })
        {
            Parameters = { new MethodCallParameter(layout) }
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
