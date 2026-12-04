namespace Asap.Tests;

[TestClass]
public static class TestHostEnvironment
{
    [AssemblyInitialize]
    public static void Initialize(TestContext context)
    {
        // Each factory supplies its own configuration path. The test process owns only the host environment.
        Environment.SetEnvironmentVariable("DOTNET_ENVIRONMENT", "Testing");
    }
}
