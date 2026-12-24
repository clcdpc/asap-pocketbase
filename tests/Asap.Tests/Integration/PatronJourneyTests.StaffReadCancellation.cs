using System.Reflection;
using Asap.Web.Features.Staff;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Data.SqlClient;

namespace Asap.Tests.Integration;

public sealed partial class PatronJourneyTests
{
    [TestMethod]
    [DataRow("/api/asap/staff/research-configuration", false)]
    [DataRow("/api/asap/staff/research-configuration", true)]
    [DataRow("/api/asap/staff/additional-copies", false)]
    [DataRow("/api/asap/staff/additional-copies", true)]
    [DataRow("/api/asap/staff/additional-copies/counts", false)]
    [DataRow("/api/asap/staff/additional-copies/counts", true)]
    public async Task AbortedStaffGetSurfacesSql3980WithoutDriverAttention(string path, bool wrapped)
    {
        var context = new DefaultHttpContext { RequestAborted = new CancellationToken(canceled: true) };
        context.Request.Method = HttpMethods.Get;
        context.Request.Path = path;
        var sql = SqlReadErrors((3980, 16, 1));
        Exception error = wrapped ? new InvalidOperationException("Transient SQL failure", sql) : sql;
        var middleware = new StaffReadCancellationMiddleware(_ => throw error);

        Assert.AreSame(error, await Assert.ThrowsAsync<Exception>(() => middleware.InvokeAsync(context)));
        Assert.AreEqual(StatusCodes.Status200OK, context.Response.StatusCode);
    }

    [TestMethod]
    [DataRow("/api/asap/staff/research-configuration")]
    [DataRow("/api/asap/staff/additional-copies")]
    [DataRow("/api/asap/staff/additional-copies/counts")]
    public async Task StaffReadCancellationRequiresAnAbortedGetAndOnlyCancellationErrors(string path)
    {
        var aborted = new CancellationToken(canceled: true);
        await using var connection = new SqlConnection(databaseConnectionString);
        await connection.OpenAsync(TestContext.CancellationToken);
        await using var command = new SqlCommand("SELECT 1 / 0;", connection);
        var fault = await Assert.ThrowsExactlyAsync<SqlException>(() => command.ExecuteScalarAsync(TestContext.CancellationToken));
        Assert.AreEqual(8134, fault.Number);

        var context = new DefaultHttpContext();
        context.Request.Method = HttpMethods.Get;
        context.Request.Path = path;
        async Task MustSurface(Exception error)
        {
            var middleware = new StaffReadCancellationMiddleware(_ => throw error);
            Assert.AreSame(error, await Assert.ThrowsAsync<Exception>(() => middleware.InvokeAsync(context)));
            Assert.AreEqual(StatusCodes.Status200OK, context.Response.StatusCode);
        }

        var attention = SqlReadErrors((0, 11, 0), (0, 11, 0));
        var transient = SqlReadErrors((3980, 16, 1), (0, 11, 0));
        var wrapped = new InvalidOperationException("Transient SQL failure", transient);
        foreach (var error in new Exception[] { fault, new OperationCanceledException(), attention, wrapped })
        {
            await MustSurface(error);
        }

        context.RequestAborted = aborted;
        await MustSurface(fault);
        await MustSurface(new InvalidOperationException("Unrelated", fault));
        await MustSurface(new InvalidOperationException("Unexpected provider call"));
        await MustSurface(SqlReadErrors((0, 11, 0), (8134, 16, 1)));
        await MustSurface(new InvalidOperationException("Mixed", SqlReadErrors((3980, 16, 1), (8134, 16, 1))));
        await MustSurface(SqlReadErrors((3980, 16, 2)));
        await MustSurface(SqlReadErrors((0, 11, 0), (3980, 16, 2)));
        await MustSurface(SqlReadErrors((0, 16, 0)));

        foreach (var (method, otherPath) in new[]
        {
            ("POST", path), ("DELETE", path), ("HEAD", path), ("GET", path + "/"), ("GET", path + "-other"),
            ("GET", "/api/asap/staff/additional-copies/1"),
            ("POST", "/api/asap/staff/additional-copies/1/close"), ("POST", "/api/asap/staff/title-requests/1/additional-copy")
        })
        {
            context.Request.Method = method;
            context.Request.Path = otherPath;
            await MustSurface(attention);
            await MustSurface(new OperationCanceledException(aborted));
        }

        context.Request.Method = HttpMethods.Get;
        context.Request.Path = path;
        foreach (var error in new Exception[] { new OperationCanceledException(aborted), attention, transient, wrapped })
        {
            var middleware = new StaffReadCancellationMiddleware(_ => throw error);
            context.Features.Set<IHttpResponseFeature>(new HttpResponseFeature());
            await middleware.InvokeAsync(context);
            Assert.AreEqual(StatusCodes.Status499ClientClosedRequest, context.Response.StatusCode);
            context.Features.Set<IHttpResponseFeature>(new StartedReadResponse { StatusCode = StatusCodes.Status206PartialContent });
            await middleware.InvokeAsync(context);
            Assert.AreEqual(StatusCodes.Status206PartialContent, context.Response.StatusCode);
        }
    }

    private sealed class StartedReadResponse : HttpResponseFeature
    {
        public override bool HasStarted => true;
    }

    // SqlClient exposes no public constructor for an exact collection of driver errors.
    // Replay both observed attention shapes without depending on SQL cancellation timing.
    private static SqlException SqlReadErrors(params (int Number, byte Class, byte State)[] rows)
    {
        const BindingFlags instance = BindingFlags.Instance | BindingFlags.NonPublic;
        var errors = (SqlErrorCollection)Activator.CreateInstance(typeof(SqlErrorCollection), nonPublic: true)!;
        foreach (var row in rows)
        {
            var error = Activator.CreateInstance(typeof(SqlError), instance, null,
                [row.Number, row.State, row.Class, "test", "test", "", 0, null], null);
            typeof(SqlErrorCollection).GetMethod("Add", instance)!.Invoke(errors, [error]);
        }
        return (SqlException)typeof(SqlException).GetMethod("CreateException", BindingFlags.Static | BindingFlags.NonPublic,
            [typeof(SqlErrorCollection), typeof(string)])!.Invoke(null, [errors, "16.0"])!;
    }
}
