using System.Net;
using Asap.Web.Features.Patron;
using Asap.Web.Features.Staff;
using Microsoft.Extensions.Logging;

namespace Asap.Tests.Integration;

public sealed partial class PolarisProtocolTests
{
    [TestMethod]
    public async Task PromotionTomsAcceptAllClcMaterialDefinitions()
    {
        var handler = new StaticResponseHandler(HttpStatusCode.OK, ReadClcTomDefinitions());
        var logger = new CapturingProviderCleanupLogger();
        var provider = await CreatePolarisProviderAsync(handler, cleanupLogger: logger);

        var definitions = await provider.GetPromotionTomsAsync(TestContext.CancellationToken);

        Assert.HasCount(52, definitions);
        Assert.AreEqual(new PolarisTom(54, "4kb", "4K Blu-ray"), definitions.Single(row => row.SearchCode == "4kb"));
        Assert.AreEqual(36, definitions.Single(row => row.SearchCode == "ebk").Id);
        Assert.AreEqual(41, definitions.Single(row => row.SearchCode == "aeb").Id);
        StringAssert.EndsWith(handler.RequestUris.Single().AbsolutePath, "/marctypeofmaterials");
        Assert.IsFalse(logger.Entries.Any(entry => entry.Level >= LogLevel.Warning));
    }

    [TestMethod]
    [DataRow(3, "\"SearchCode\":\"4kb\",", "result count 3 did not match 2 rows")]
    [DataRow(2, "", "invalid or missing search code for material 54")]
    [DataRow(2, "\"SearchCode\":54,", "invalid or missing search code for material 54")]
    [DataRow(2, "\"SearchCode\":\"4-kb\\r\\nlog-marker\",", "invalid or missing search code for material 54")]
    [DataRow(2, "\"SearchCode\":\"4\u212Ab\",", "invalid or missing search code for material 54")]
    [DataRow(2, "\"SearchCode\":\"ebk\",", "duplicate search code ebk for materials 36 and 54")]
    [DataRow(2, "\"SearchCode\":\"EBK\",", "duplicate search code ebk for materials 36 and 54")]
    public async Task InvalidTomReferenceWarnsOnceAndRecoversAfterCacheExpiry(int resultCount, string codeProperty, string diagnostic)
    {
        var invalid = $$"""
            {"PAPIErrorCode":{{resultCount}},"MARCTypeOfMaterialsRows":[
                {"MARCTypeOfMaterialID":36,"SearchCode":"ebk","Description":"Ebook"},
                {"MARCTypeOfMaterialID":54,{{codeProperty}}"Description":"4K Blu-ray"}
            ]}
            """;
        var handler = new SequenceResponseHandler((HttpStatusCode.OK, invalid), (HttpStatusCode.OK, ReadClcTomDefinitions()));
        var logger = new CapturingProviderCleanupLogger();
        var clock = new MaterialReferenceClock();
        var provider = await CreatePolarisProviderAsync(handler, cleanupLogger: logger, timeProvider: clock);
        var cancellationToken = TestContext.CancellationToken;

        var failure = await Assert.ThrowsExactlyAsync<PolarisOperationalException>(() =>
            provider.GetPromotionTomsAsync(cancellationToken));
        Assert.AreEqual("polaris_unavailable", failure.Code);
        clock.UtcNow += TimeSpan.FromSeconds(59);
        await Assert.ThrowsExactlyAsync<PolarisOperationalException>(() => provider.GetPromotionTomsAsync(cancellationToken));
        Assert.AreEqual(1, handler.RequestCount);
        var warning = logger.Entries.SingleOrDefault(entry => entry.Level == LogLevel.Warning);
        Assert.IsNotNull(warning);
        StringAssert.Contains(warning.FormattedMessage, diagnostic);
        Assert.IsFalse(warning.FormattedMessage.Contains("log-marker", StringComparison.Ordinal));
        Assert.IsNull(warning.Exception);

        clock.UtcNow += TimeSpan.FromSeconds(1);
        Assert.HasCount(52, await provider.GetPromotionTomsAsync(cancellationToken));
        clock.UtcNow += TimeSpan.FromHours(23);
        Assert.HasCount(52, await provider.GetPromotionTomsAsync(cancellationToken));
        Assert.AreEqual(2, handler.RequestCount);
        Assert.AreEqual(1, logger.Entries.Count(entry => entry.Level == LogLevel.Warning));
    }

    private sealed class MaterialReferenceClock : TimeProvider
    {
        public DateTimeOffset UtcNow { get; set; } = DateTimeOffset.UnixEpoch;

        public override DateTimeOffset GetUtcNow() => UtcNow;
    }
}
