using Asap.Web.Features.Staff;

namespace Asap.Tests.Unit;

[TestClass]
public sealed class PolarisTomTests
{
    [TestMethod]
    [DataRow("aeb", true)]
    [DataRow("ebk", true)]
    [DataRow("bks", true)]
    [DataRow("4kb", true)]
    [DataRow("1a", true)]
    [DataRow("a1", true)]
    [DataRow("A1", true)]
    [DataRow("123abc", true)]
    [DataRow("a", true)]
    [DataRow("1234567890123456789012345678901a", true)]
    [DataRow("12345678901234567890123456789012a", false)]
    [DataRow(null, false)]
    [DataRow("", false)]
    [DataRow(" \t", false)]
    [DataRow("36", false)]
    [DataRow("123", false)]
    [DataRow("4", false)]
    [DataRow("4-kb", false)]
    [DataRow("4 kb", false)]
    [DataRow(" 4kb", false)]
    [DataRow("4kb ", false)]
    [DataRow("4éb", false)]
    [DataRow("４kb", false)]
    [DataRow("bks OR CN=1", false)]
    [DataRow("bks) OR (CN=1", false)]
    public void SearchCodeRequiresOneAsciiLetterAndAllowsOnlyAsciiAlphanumerics(string? code, bool isValid) =>
        Assert.AreEqual(isValid, PolarisTom.IsValidCode(code));
}
