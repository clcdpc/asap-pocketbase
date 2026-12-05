# Application logging and temporary diagnostics

Clc.Logging writes plaintext to `Logs/<application-directory-name>-yyyy-MM-dd.log` beneath
the directory printed by `dotnet Asap.Web.dll --clc-appdata-directory`. Each event includes
local time and UTC offset, level, category, correlation ID when present, the rendered message
and any exception. Write failures and writer contention on deployed Windows hosts go
to the Windows Application event log with source `.NET Runtime`, event ID `1000`, and
message prefix `ASAP logging fallback:`. The event log provides its own size and
retention limits. The default minimum levels follow this table.

| Category | Minimum level |
| --- | --- |
| `Asap.Web.*` | Information |
| `Microsoft.AspNetCore.*` | Warning |
| `Microsoft.EntityFrameworkCore.*` | Warning |
| `System.Net.Http.HttpClient.*` | Warning |
| `Hangfire.*` | Information |
| `Microsoft.Hosting.Lifetime` | Information |
| Other categories | Warning |

Edit the external `Config/application.json` under the discovered directory and restart
the application. Microsoft category filters run before ASAP’s instance-local filter for
the expected Entra issuer rejection. The staff warning with its stable reason remains
visible at the normal Warning threshold.

For temporary diagnostics, use the native logging settings in the external file.

```json
{
  "Logging": {
    "LogLevel": {
      "Microsoft.EntityFrameworkCore.Database.Command": "Debug",
      "Asap.Web.Features.Staff.StaffAuthentication": "Trace"
    },
    "File": {
      "Enabled": true,
      "MaxFileSizeBytes": 10485760,
      "RetentionDays": 30,
      "MaxArchiveFiles": 300
    }
  }
}
```

The most specific Microsoft category prefix wins. Use a named Microsoft level, including
`None`. The displayed file settings are ASAP’s defaults. A disabled file target also
uses the Windows Application event log on deployed Windows hosts. Local and non-Windows
fallback output goes to stderr. If a Windows event write fails, stderr is the last
fallback. IIS startup failures remain available in the Application event log through
the ASP.NET Core Module.

Existing `LogLevelOverrides` remain supported for category-specific Debug and Trace
diagnostics. To migrate, copy those entries into `Logging.LogLevel`, remove the old
entries and restart. A native setting takes priority for an identical category. Remove
temporary overrides and restart when diagnostics are complete. EF Core sensitive-data
logging stays disabled.
