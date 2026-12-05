using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Asap.Tests.Integration;
using Asap.Web.Infrastructure.Configuration;

namespace Asap.Tests.Assets;

[TestClass]
public sealed class DevelopmentConfigurationPublishTests
{
    public required TestContext TestContext { get; set; }

    [TestMethod]
    public async Task ProjectLoadsPrivateDevelopmentConfigurationButExcludesItFromBuildAndPublish()
    {
        var token = TestContext.CancellationToken;
        var root = Path.GetDirectoryName(TestArtifactPaths.FindRepositoryFile("Asap.sln"))!;
        var scratch = Directory.CreateTempSubdirectory("asap-private-config-");
        try
        {
            // Copy tracked build inputs only. The developer's ignored file stays in their checkout.
            var listFiles = new ProcessStartInfo("git")
            {
                WorkingDirectory = root,
                ArgumentList = { "ls-files", "-z", "--", "src", "database", "scripts/hangfire", "*.props", "global.json" }
            };
            var (exitCode, files, error) = await OwnedTestProcess.RunAsync(listFiles, token);
            Assert.AreEqual(0, exitCode, error);
            foreach (var relative in files.Split('\0', StringSplitOptions.RemoveEmptyEntries))
            {
                token.ThrowIfCancellationRequested();
                var destination = Path.Combine(scratch.FullName, relative);
                Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
                File.Copy(Path.Combine(root, relative), destination);
            }

            var web = Path.Combine(scratch.FullName, "src", "Asap.Web");
            const string privateFile = "Development.local.json";
            await File.WriteAllTextAsync(Path.Combine(web, privateFile), JsonSerializer.Serialize(TestConfigurationFactory.Create()), token);
            var capture = Directory.CreateDirectory(Path.Combine(web, ".artifacts", "dev-email"));
            const string capturedMessage = "fixture-message.html";
            await File.WriteAllTextAsync(Path.Combine(capture.FullName, capturedMessage), "private fixture", token);
            var publish = Path.Combine(scratch.FullName, "publish");
            await FrontendPublishTests.RunAsync(web, token, "dotnet", "build", "Asap.Web.csproj", "-c", "Release");
            await FrontendPublishTests.RunAsync(web, token, "dotnet", "publish", "Asap.Web.csproj", "-c", "Release", "--no-build", "-o", publish);
            foreach (var output in new[] { Path.Combine(web, "bin", "Release", "net10.0"), publish })
            {
                Assert.IsTrue(File.Exists(Path.Combine(output, "Development.local.example.json")), output);
                Assert.IsEmpty(Directory.GetFiles(output, privateFile, SearchOption.AllDirectories), output);
                Assert.IsEmpty(Directory.GetFiles(output, capturedMessage, SearchOption.AllDirectories), output);
            }

            var process = new ProcessStartInfo("dotnet") { WorkingDirectory = scratch.FullName };
            process.ArgumentList.Add(Path.Combine(publish, "Asap.Web.dll"));
            process.ArgumentList.Add("--clc-appdata-directory");
            var common = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
            var discovery = await OwnedTestProcess.RunAsync(process, token);
            Assert.AreEqual(0, discovery.ExitCode);
            Assert.AreEqual(Path.Combine(common, "clc-asap"), discovery.Stdout.Trim());
            var name = "asap-fixture-" + Guid.NewGuid().ToString("N");
            var expected = Path.Combine(common, name);
            await File.WriteAllTextAsync(Path.Combine(publish, "appsettings.json"),
                JsonSerializer.Serialize(new { ClcConfiguration = new { ApplicationDirectoryName = name } }), token);
            discovery = await OwnedTestProcess.RunAsync(process, token);
            Assert.AreEqual(0, discovery.ExitCode);
            Assert.AreEqual(expected, discovery.Stdout.Trim());
            process.ArgumentList.Remove("--clc-appdata-directory");
            process.ArgumentList.Add("--environment=Testing");
            process.Environment["DOTNET_ENVIRONMENT"] = "Production";
            process.Environment["ASPNETCORE_ENVIRONMENT"] = "Production";
            process.Environment["Asap__ConfigFile"] = Path.Combine(web, privateFile);
            var failure = await OwnedTestProcess.RunAsync(process, token);
            Assert.AreEqual(1, failure.ExitCode);
            StringAssert.Contains(failure.Stderr, expected);
            Assert.IsFalse(Directory.Exists(expected));
            Assert.IsFalse(Directory.Exists(Path.Combine(publish, "Logs")));

            var configDirectory = Directory.CreateDirectory(Path.Combine(scratch.FullName, "Config"));
            var deployedPath = Path.Combine(configDirectory.FullName, "application.json");
            var deployed = TestConfigurationFactory.Create();
            deployed.EmailSafety.DeliveryMode = "postmark";
            deployed.Application.LogPath = Path.Combine(scratch.FullName, "Logs");
            var document = JsonSerializer.SerializeToNode(deployed)!.AsObject();
            const string validationCommand = "--asap-validate-configuration";
            process.ArgumentList.Remove("--environment=Testing");
            process.ArgumentList.Add(validationCommand);
            process.ArgumentList.Add(deployedPath);
            await File.WriteAllTextAsync(deployedPath, document.ToJsonString(), token);
            var validation = await OwnedTestProcess.RunAsync(process, token);
            Assert.AreEqual(0, validation.ExitCode, validation.Stderr);

            document["Logging"] = new JsonObject { ["File"] = new JsonObject { ["RetentionDays"] = 0 } };
            await File.WriteAllTextAsync(deployedPath, document.ToJsonString(), token);
            validation = await OwnedTestProcess.RunAsync(process, token);
            Assert.AreEqual(1, validation.ExitCode);
            StringAssert.Contains(validation.Stderr, "ASAP logging configuration is invalid.");

            process.ArgumentList.Remove(deployedPath);
            foreach (var separator in new[] { '=', ':' })
            {
                process.ArgumentList[1] = $"{validationCommand}{separator}{deployedPath}";
                validation = await OwnedTestProcess.RunAsync(process, token);
                Assert.AreEqual(2, validation.ExitCode, validation.Stderr);
                StringAssert.Contains(validation.Stderr, $"Use {validationCommand} with one absolute application configuration path.");
            }

            Assert.IsFalse(Directory.Exists(deployed.Application.LogPath));
            Assert.IsFalse(Directory.Exists(expected));

            var loaded = ExternalConfigurationLoader.LoadLocal(privateFile, web, allowFileWithinContentRoot: true);
            Assert.IsTrue(loaded.IsValid, string.Join(", ", loaded.Errors));
            Assert.AreEqual(Path.Combine(web, privateFile), loaded.SourcePath);
        }
        finally
        {
            scratch.Delete(recursive: true);
        }
    }
}
