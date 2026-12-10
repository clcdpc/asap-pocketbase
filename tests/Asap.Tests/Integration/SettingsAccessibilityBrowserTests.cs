using System.Diagnostics;

namespace Asap.Tests.Integration;

[TestClass]
[DoNotParallelize]
public sealed class SettingsAccessibilityBrowserTests
{
    public TestContext TestContext { get; set; } = null!;

    [TestMethod]
    [TestCategory(TestCategories.Browser)]
    public async Task SettingsSourceFixturePreservesAccessibilityAtNativeZoom()
    {
        var root = Path.GetDirectoryName(TestArtifactPaths.FindRepositoryFile("Asap.sln"))!;
        var artifacts = Path.Combine(root, ".artifacts", "browser", $"settings-accessibility-{Guid.NewGuid():N}");
        var command = new ProcessStartInfo
        {
            FileName = "node",
            WorkingDirectory = root,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            ArgumentList = { Path.Combine(root, "tests", "browser", "settings-accessibility.cjs"), artifacts }
        };
        command.Environment["TZ"] = "America/New_York";

        var (exitCode, stdout, stderr) = await OwnedTestProcess.RunAsync(
            command, TestContext.CancellationToken, TimeSpan.FromMinutes(8));
        Assert.AreEqual(0, exitCode, $"{artifacts}{Environment.NewLine}{stdout}{Environment.NewLine}{stderr}");
    }
}
