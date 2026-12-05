using Asap.Web.Infrastructure.Data;

namespace Asap.Web.Features.Staff;

public sealed class StaffReadCancellationMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(HttpContext context)
    {
        var request = context.Request;
        if (!request.Path.StartsWithSegments("/api/asap/staff") ||
            !(HttpMethods.IsGet(request.Method) || HttpMethods.IsPost(request.Method) &&
                (request.Path == "/api/asap/staff/title-requests/queue" || request.Path == "/api/asap/staff/search")))
        {
            await next(context);
            return;
        }

        try
        {
            await next(context);
        }
        catch (Exception exception) when (context.RequestAborted.IsCancellationRequested &&
            (exception is OperationCanceledException || SqlReadCancellation.Matches(exception, context.RequestAborted)))
        {
            if (!context.Response.HasStarted)
            {
                context.Response.StatusCode = StatusCodes.Status499ClientClosedRequest;
            }
        }
    }
}
