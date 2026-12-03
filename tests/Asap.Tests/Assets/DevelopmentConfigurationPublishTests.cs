using System.Diagnostics;
using System.Text.Json;
using Asap.Tests.Integration;
using Asap.Web.Infrastructure.Configuration;
using Microsoft.Extensions.Configuration;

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

            var bootstrap = new ConfigurationBuilder().SetBasePath(web)
                .AddJsonFile("appsettings.json").AddJsonFile("appsettings.Development.json").Build();
            var loaded = ExternalConfigurationLoader.Load(bootstrap, web, allowFileWithinContentRoot: true);
            Assert.IsTrue(loaded.IsValid, string.Join(", ", loaded.Errors));
            Assert.AreEqual(Path.Combine(web, privateFile), loaded.SourcePath);
        }
        finally
        {
            scratch.Delete(recursive: true);
        }
    }
}
