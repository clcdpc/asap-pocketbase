using Asap.Web.Infrastructure.Logging;
using Clc.Configuration;
using Clc.Logging;

namespace Asap.Web.Infrastructure.Configuration;

internal static class DeploymentConfigurationCheck
{
    private const string Command = "--asap-validate-configuration";

    internal static bool IsRequested(string[] args) =>
        args.Any(argument =>
            argument == Command ||
            argument.StartsWith(Command + "=", StringComparison.Ordinal) ||
            argument.StartsWith(Command + ":", StringComparison.Ordinal));

    internal static int Run(string[] args)
    {
        if (args.Length != 2 || args[0] != Command || !Path.IsPathFullyQualified(args[1]))
        {
            Console.Error.WriteLine($"Use {Command} with one absolute application configuration path.");
            return 2;
        }

        IConfiguration snapshot;
        string path;
        try
        {
            path = Path.GetFullPath(args[1]);
            snapshot = ClcConfigurationReader.LoadFromFile(Program.ApplicationDirectoryName, path);
        }
        catch (ClcConfigurationException error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
        catch (Exception error) when (error is ArgumentException or NotSupportedException or PathTooLongException)
        {
            Console.Error.WriteLine("ASAP configuration path is invalid.");
            return 1;
        }

        var result = ExternalConfigurationLoader.BindDeployed(snapshot, path, AppContext.BaseDirectory);
        if (!result.IsValid)
        {
            Console.Error.WriteLine($"ASAP configuration is invalid ({string.Join(", ", result.Errors)}).");
            return 1;
        }

        // Registration validates the shared options. Building the host would activate the log targets.
        var builder = new HostApplicationBuilder(new HostApplicationBuilderSettings { DisableDefaults = true });
        builder.Configuration.AddConfiguration(snapshot);
        try
        {
            builder.AddClcLogging(Program.ApplicationDirectoryName,
                options => NLogConfiguration.Configure(options, builder.Configuration, result.Value!.LogLevelOverrides,
                    useWindowsEventLog: true));
            return 0;
        }
        catch (Exception error) when (NLogConfiguration.IsConfigurationError(error))
        {
            Console.Error.WriteLine(NLogConfiguration.InvalidConfigurationMessage);
            return 1;
        }
    }
}
