using Clc.Configuration;

namespace Asap.Web.Infrastructure.Configuration;

public static class ExternalConfigurationLoader
{
    public static ConfigurationLoadResult LoadLocal(
        string? configuredPath,
        string contentRootPath,
        bool allowFileWithinContentRoot,
        bool allowSqlAuthenticationForTesting = false,
        Microsoft.Extensions.Configuration.ConfigurationManager? hostConfiguration = null)
    {
        if (string.IsNullOrWhiteSpace(configuredPath))
        {
            return ConfigurationLoadResult.Invalid("config_file_not_configured");
        }

        string fullPath;
        try
        {
            fullPath = Path.GetFullPath(
                Path.IsPathRooted(configuredPath)
                    ? configuredPath
                    : Path.Combine(contentRootPath, configuredPath));
        }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return ConfigurationLoadResult.Invalid("config_file_path_invalid");
        }

        try
        {
            var snapshot = ClcConfigurationReader.LoadFromFile(Program.ApplicationDirectoryName, fullPath);
            hostConfiguration?.AddConfiguration(snapshot);
            return Bind(snapshot, fullPath, contentRootPath, allowFileWithinContentRoot, allowSqlAuthenticationForTesting);
        }
        catch (ClcConfigurationException error)
        {
            var code = error.Reason switch
            {
                ClcConfigurationErrorReason.MissingFile => "config_file_not_found",
                ClcConfigurationErrorReason.UnreadableFile => "config_file_unavailable",
                _ => "config_file_json_invalid"
            };
            return new ConfigurationLoadResult(null, fullPath, [code]);
        }
    }

    internal static ConfigurationLoadResult BindDeployed(IConfiguration snapshot, string fullPath, string webRoot)
    {
        var result = Bind(snapshot, fullPath, webRoot, allowFileWithinContentRoot: false);
        if (result.Value?.Application.LogPath is not { } logPath)
        {
            return result;
        }

        var expected = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(fullPath)!, "..", "Logs"));
        try
        {
            if (Path.TrimEndingDirectorySeparator(Path.GetFullPath(logPath)).Equals(expected,
                OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
            {
                return result;
            }
        }
        catch (Exception error) when (error is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return ConfigurationLoadResult.Invalid("log_path_invalid");
        }

        return ConfigurationLoadResult.Invalid("log_path_must_match_application_logs");
    }

    private static ConfigurationLoadResult Bind(
        IConfiguration externalRoot,
        string fullPath,
        string contentRootPath,
        bool allowFileWithinContentRoot,
        bool allowSqlAuthenticationForTesting = false)
    {
        if (!allowFileWithinContentRoot && IsWithin(fullPath, contentRootPath))
        {
            return new ConfigurationLoadResult(
                null,
                fullPath,
                ["config_file_must_be_external"]);
        }

        try
        {
            var value = new ExternalConfiguration();
            externalRoot.Bind(value);
            var errors = ExternalConfigurationValidator.Validate(
                value,
                allowSqlAuthenticationForTesting);

            if (errors.Count == 0 && value.EmailSafety.DeliveryMode == "capture")
            {
                var path = value.EmailSafety.CapturePath;
                if (path is null && allowFileWithinContentRoot)
                {
                    value.EmailSafety.CapturePath = Path.Combine(contentRootPath, ".artifacts", "dev-email");
                }
                else if (path is null || !Directory.Exists(path) ||
                    IsWithin(path, contentRootPath) || IsWithin(contentRootPath, path) ||
                    HasDirectoryLink(path) || HasDirectoryLink(contentRootPath))
                {
                    errors = ["email_capture_path_invalid"];
                }
            }

            return new ConfigurationLoadResult(
                errors.Count == 0 ? value : null,
                fullPath,
                errors);
        }
        catch (UnauthorizedAccessException)
        {
            return new ConfigurationLoadResult(null, fullPath, ["config_file_unavailable"]);
        }
        catch (IOException)
        {
            return new ConfigurationLoadResult(null, fullPath, ["config_file_unavailable"]);
        }
        catch (InvalidOperationException)
        {
            return new ConfigurationLoadResult(null, fullPath, ["config_file_values_invalid"]);
        }
    }

    private static bool IsWithin(string candidatePath, string directoryPath)
    {
        var candidate = Path.TrimEndingDirectorySeparator(Path.GetFullPath(candidatePath));
        var directory = Path.GetFullPath(directoryPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return candidate.Equals(directory, StringComparison.OrdinalIgnoreCase) ||
            candidate.StartsWith(directory + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private static bool HasDirectoryLink(string path)
    {
        for (var directory = new DirectoryInfo(path); directory is not null; directory = directory.Parent)
        {
            if (directory.Attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                return true;
            }
        }
        return false;
    }
}
