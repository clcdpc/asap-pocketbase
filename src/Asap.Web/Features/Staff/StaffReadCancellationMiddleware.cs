using Asap.Web.Infrastructure.Data;

namespace Asap.Web.Features.Staff;

public sealed class StaffReadCancellationMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(HttpContext context)
    {
        var request = context.Request;
        var path = request.Path;
        // Queue navigation can abandon these reads when the selected projection changes.
        var queueRead = HttpMethods.IsGet(request.Method) &&
            (path.StartsWithSegments("/api/asap/staff/title-requests") || path == "/api/asap/staff/session" ||
             path == "/api/asap/staff/organizations" || path == "/api/asap/staff/email-readiness" ||
             path == "/api/asap/staff/research-configuration" || path == "/api/asap/staff/additional-copies" ||
             path == "/api/asap/staff/additional-copies/counts") ||
            HttpMethods.IsPost(request.Method) &&
            (path == "/api/asap/staff/title-requests/queue" || path == "/api/asap/staff/search" ||
             path == "/api/asap/staff/bib-lookup");
        // Editing can retire a preview during authentication or its settings read.
        var previewRead = request.Method == HttpMethods.Post && path.Value == "/api/asap/staff/settings/email-preview" &&
            !request.QueryString.HasValue;
        var historyRead = HttpMethods.IsGet(request.Method) && path == "/api/asap/staff/email-operations" ||
            HttpMethods.IsPost(request.Method) && path == "/api/asap/staff/email-operations/search";
        if (!queueRead && !previewRead && !historyRead)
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
