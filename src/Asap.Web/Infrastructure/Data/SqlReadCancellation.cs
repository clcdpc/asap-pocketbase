using Microsoft.Data.SqlClient;

namespace Asap.Web.Infrastructure.Data;

internal static class SqlReadCancellation
{
    public static bool Matches(Exception exception, CancellationToken cancellationToken)
    {
        // EF can wrap the driver's attention response as a transient SQL failure.
        var sql = exception as SqlException ?? (exception as InvalidOperationException)?.InnerException as SqlException;
        return cancellationToken.IsCancellationRequested && sql is { Errors.Count: > 0 } &&
            sql.Errors.Cast<SqlError>().All(error => error is { Number: 0, Class: 11, State: 0 } or { Number: 3980, Class: 16, State: 1 });
    }
}
