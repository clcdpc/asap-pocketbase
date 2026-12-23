using Microsoft.Data.SqlClient;

namespace Asap.Web.Infrastructure.Data;

internal static class SqlReadCancellation
{
    public static bool Matches(Exception exception, CancellationToken cancellationToken)
    {
        // EF can wrap the driver's attention response as a transient SQL failure.
        var sql = exception as SqlException ?? (exception as InvalidOperationException)?.InnerException as SqlException;
        if (!cancellationToken.IsCancellationRequested || sql is null)
        {
            return false;
        }

        // SQL 3980 can also mean a busy session. Require the driver's attention response.
        var hasAttention = false;
        foreach (SqlError error in sql.Errors)
        {
            if (error is { Number: 0, Class: 11, State: 0 })
            {
                hasAttention = true;
            }
            else if (error is not { Number: 3980, Class: 16, State: 1 })
            {
                return false;
            }
        }
        return hasAttention;
    }
}
