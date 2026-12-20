using Asap.Web.Infrastructure.Data;
using Asap.Shared;
using Asap.Web.Features.Staff;
using Asap.Web.Features.Email;
using Asap.Web.Features.Patron;
using Asap.Web.Infrastructure.Jobs;
using Hangfire;

namespace Asap.Web.Features.Administration;

public sealed record AdministrationVersionInput(string? Version);
public sealed record EmailTemplatePreviewInput(string TemplateKey, string Subject, string Body,
    string? OrgId = null, bool CompleteExample = false);
public sealed record EmailTestIntentInput(string? ConfigurationVersion, string? IntendedDeliveryMode);
public sealed record EmailHistorySearch(string? Search);
public sealed record EmailHistoryFilters(string? Scope, int? OrganizationId, string? Status, string? Type,
    DateTimeOffset? FromUtc, DateTimeOffset? BeforeUtc, string? Sort, int? Page, int? PageSize, string? Reference);

public static class AdministrationEndpoints
{
    public static IEndpointRouteBuilder MapAdministrationEndpoints(this IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet("/api/asap/staff/settings/library", GetSettingsAsync)
            .RequireAuthorization();
        endpoints.MapPost("/api/asap/staff/settings/library", SaveSettingsAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapGet("/api/asap/staff/settings", GetSettingsAsync)
            .RequireAuthorization();
        endpoints.MapPost("/api/asap/staff/settings", SaveSettingsAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapPost("/api/asap/staff/settings/reset", ResetSettingsAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapPost("/api/asap/staff/settings/email-preview", PreviewEmailAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapPost("/api/asap/staff/settings/logo", SaveLogoAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapDelete("/api/asap/staff/settings/logo", DeleteLogoAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapDelete("/api/asap/staff/settings/formats/{formatId:long}", DeleteFormatAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();

        endpoints.MapGet("/api/asap/staff/organizations", ListOrganizationsAsync)
            .RequireAuthorization();
        endpoints.MapPost("/api/asap/staff/organizations/sync", SyncOrganizationsAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapPost("/api/asap/staff/organizations/{organizationId:int}/activate", ActivateAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapPost("/api/asap/staff/organizations/{organizationId:int}/deactivate", DeactivateAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapPost("/api/asap/staff/polaris/test", TestPolarisAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapGet("/api/asap/staff/polaris/promotion-toms", async (HttpContext context, string? orgId,
            AdministrationService service, CancellationToken cancellationToken) =>
        {
            var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
            return LibraryScope.TryParse(orgId, AdministrationSettingsBinding.DefaultScope(actor), out var scope)
                ? ToResult(await service.ListPromotionTomsAsync(actor, scope, cancellationToken))
                : Results.BadRequest(new { code = "organization_invalid" });
        }).RequireAuthorization();
        endpoints.MapGet("/api/asap/staff/polaris/patron-codes", ListPatronCodesAsync)
            .RequireAuthorization();
        endpoints.MapGet("/api/asap/staff/audit", ListAuditAsync)
            .RequireAuthorization();
        endpoints.MapPost("/api/asap/staff/workflow/manual-runs", RunWorkflowNowAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapPost("/api/asap/staff/workflow/weekly-summary/run-now", RunWeeklySummaryNowAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapPost("/api/asap/staff/email-operations/test", QueueTestEmailAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapGet("/api/asap/staff/email-operations/test-context", GetEmailTestContextAsync)
            .RequireAuthorization();
        endpoints.MapGet("/api/asap/staff/email-operations/test", GetEmailTestByOperationAsync)
            .RequireAuthorization();
        endpoints.MapGet("/api/asap/staff/email-operations/{id:long}", GetEmailTestAsync)
            .RequireAuthorization();
        endpoints.MapGet("/api/asap/staff/workflow/queues", ListQueueProgressAsync)
            .RequireAuthorization();
        endpoints.MapGet("/api/asap/staff/email-operations", ListEmailOperationsAsync)
            .RequireAuthorization();
        endpoints.MapPost("/api/asap/staff/email-operations/search", SearchEmailOperationsAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        endpoints.MapGet("/api/asap/staff/email-operations/{id:long}/detail", GetEmailOperationDetailAsync)
            .RequireAuthorization();
        endpoints.MapGet("/api/asap/staff/email-readiness", GetEmailReadinessAsync)
            .RequireAuthorization();
        endpoints.MapPost("/api/asap/staff/email-operations/{id:long}/retry", RetryEmailAsync)
            .RequireAuthorization()
            .AddEndpointFilter<StaffAntiforgeryFilter>();
        return endpoints;
    }

    private static async Task<IResult> GetSettingsAsync(
        HttpContext context,
        string? orgId,
        AdministrationService service,
        CancellationToken cancellationToken)
    {
        try
        {
            var result = await service.GetSettingsAsync(
                StaffAuthenticationEndpoints.RequireCurrentStaff(context),
                ParseSettingsScope(context, orgId),
                cancellationToken);
            return result.Code == "ok" ? Results.Json(result.Data) : ToResult(result);
        }
        catch (AdministrationInputException exception)
        {
            return Invalid(exception);
        }
    }

    private static async Task<IResult> GetEmailReadinessAsync(
        HttpContext context,
        int? organizationId,
        EmailOperationsService service,
        CancellationToken cancellationToken)
    {
        var result = await service.GetReadinessAsync(
            StaffAuthenticationEndpoints.RequireCurrentStaff(context), cancellationToken, organizationId);
        return result.Code == "ok" ? Results.Json(result.Data) :
            Results.Json(new { code = result.Code }, statusCode: result.Code == "organization_not_found"
                ? StatusCodes.Status404NotFound : StatusCodes.Status403Forbidden);
    }

    private static async Task<IResult> SaveSettingsAsync(
        HttpContext context,
        System.Text.Json.JsonElement payload,
        AdministrationService service,
        CancellationToken cancellationToken)
    {
        try
        {
            return ToResult(await service.SaveSettingsAsync(
                StaffAuthenticationEndpoints.RequireCurrentStaff(context),
                AdministrationSettingsBinding.Bind(StaffAuthenticationEndpoints.RequireCurrentStaff(context), payload),
                cancellationToken));
        }
        catch (AdministrationInputException exception)
        {
            return Invalid(exception);
        }
    }

    private static async Task<IResult> ResetSettingsAsync(
        HttpContext context,
        int organizationId,
        AdministrationVersionInput input,
        AdministrationService service,
        CancellationToken cancellationToken)
    {
        try
        {
            return ToResult(await service.ResetLibrarySettingsAsync(
                StaffAuthenticationEndpoints.RequireCurrentStaff(context),
                organizationId,
                input.Version,
                cancellationToken));
        }
        catch (AdministrationInputException exception)
        {
            return Invalid(exception);
        }
    }

    private static async Task<IResult> PreviewEmailAsync(HttpContext context, EmailTemplatePreviewInput input,
        AdministrationService service, CancellationToken cancellationToken)
    {
        var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
        if (actor.Role is not (StaffRole.Admin or StaffRole.SuperAdmin))
        {
            return Results.Forbid();
        }
        if (input.TemplateKey is null || input.Subject is null || input.Body is null)
        {
            return Results.BadRequest();
        }

        // Only settings come from storage. Patron and request values are synthetic.
        if (PatronEmailTemplateRenderer.SupportedPlaceholders.ContainsKey(input.TemplateKey))
        {
            var patron = new PatronSnapshot(7, "00000000000000", null, "Alex", "Reader", null, null, 2, 2, "Library Two", null);
            return Results.Json(PatronEmailTemplateRenderer.Render(
                new EffectiveEmailTemplate(input.TemplateKey, input.Subject, input.Body),
                patron, "Example title", null, "Video Game", patron.Barcode,
                new PatronEmailRequestValues(2, "Library Two", true, "https://example.org/staff/",
                    9007199254740993, new DateOnly(2026, 11, 5), PickupLocation: "North Branch",
                    AutoHold: true, PreferredPickupLocation: "South Branch", Identifier: "012345678X", Publication: "Coming soon")));
        }
        var definition = StaffEmailTemplateCatalog.Find(input.TemplateKey);
        if (definition is null)
        {
            return Results.BadRequest();
        }
        const string staffUrl = "https://staff.example.org/staff/";
        const string requestId = "9007199254740993", taskId = "9007199254740994";
        var template = new EffectiveStaffEmailTemplate(input.TemplateKey, input.Subject, input.Body, false);
        if (input.TemplateKey == StaffEmailTemplateCatalog.WeeklySummary)
        {
            return Results.Json(StaffEmailTemplateRenderer.RenderWeekly(template, new StaffEmailWeeklyValues(
                2, staffUrl, "Casey Staff", "Library Two", new DateTime(2026, 11, 5), new DateTime(2026, 11, 12),
                1, [new(requestId, 2, "Example title", null, null, false, RequestStatus.Suggestion)],
                0, [], 1, [new(taskId, 2, "Example copy", null, "123456", true, "additional_copies")],
                new(MyAssignedCount: 1, UnassignedCount: 0, OldestDays: 12),
                new(MyAssignedCount: 0, UnassignedCount: 1, OldestDays: 0))));
        }
        var isTask = input.TemplateKey is StaffEmailTemplateCatalog.AdditionalCopyReminder or StaffEmailTemplateCatalog.AdditionalCopyAssignment;
        var author = input.CompleteExample ? StaffEmailTemplateCatalog.ExampleAuthor : null;
        IReadOnlyList<StaffResearchLink> researchLinks = [];
        if (definition.Placeholders.Any(item => item.Key == "researchLinks"))
        {
            if (!LibraryScope.TryParse(input.OrgId, AdministrationSettingsBinding.DefaultScope(actor), out var scope))
            {
                return Results.BadRequest(new { code = "organization_invalid" });
            }
            var preview = await service.PreviewResearchLinksAsync(actor, scope, author, cancellationToken);
            if (preview.Failure is not null)
            {
                return ToResult(preview.Failure);
            }
            researchLinks = preview.Links;
        }
        var created = new DateOnly(2026, 11, isTask ? 6 : 5);
        var notified = input.CompleteExample ? new DateOnly(2026, 11, 7) : created;
        return Results.Json(StaffEmailTemplateRenderer.RenderRequest(template, new StaffEmailRequestValues(
            2, staffUrl, "Casey Staff", "Morgan Staff", "Casey Staff", "Library Two",
            isTask && !input.CompleteExample ? null : requestId, isTask ? taskId : null,
            input.TemplateKey == StaffEmailTemplateCatalog.PurchaseReminder ? RequestStatus.OutstandingPurchase : RequestStatus.Suggestion,
            isTask || input.CompleteExample ? "123456" : null, StaffEmailTemplateCatalog.ExampleTitle, author, "Print", researchLinks)
        {
            Identifier = StaffEmailTemplateCatalog.ExampleIdentifier,
            ExactPublicationDate = input.CompleteExample ? new DateOnly(2026, 10, 15) : null,
            CreatedDate = created,
            AssignmentDate = notified,
            NotificationDate = notified,
            AutoHold = input.CompleteExample,
            TrustedBibId = input.CompleteExample ? 123456 : null,
            LeapBibUrlPattern = StaffEmailTemplateCatalog.ExampleLeapPattern
        }));
    }

    private static async Task<IResult> SaveLogoAsync(
        HttpContext context,
        string? orgId,
        AdministrationService service,
        CancellationToken cancellationToken)
    {
        try
        {
            var form = await context.Request.ReadFormAsync(cancellationToken);
            var file = form.Files.GetFile("logo");
            var data = file is null ? [] : await ReadFileAsync(file, cancellationToken);
            var clear = string.Equals(form["clearLogo"].FirstOrDefault(), "true", StringComparison.OrdinalIgnoreCase);
            var result = await service.SaveLogoAsync(
                StaffAuthenticationEndpoints.RequireCurrentStaff(context),
                ParseSettingsScope(context, orgId),
                data,
                file?.ContentType ?? "image/*",
                file?.FileName ?? "logo",
                form.ContainsKey("logoAlt") ? form["logoAlt"].FirstOrDefault() : null,
                clear,
                form["version"].FirstOrDefault(),
                cancellationToken);
            return ToResult(result);
        }
        catch (AdministrationInputException exception)
        {
            return Invalid(exception);
        }
    }

    private static async Task<IResult> DeleteLogoAsync(
        HttpContext context,
        string? orgId,
        string? version,
        AdministrationService service,
        CancellationToken cancellationToken)
    {
        try
        {
            return ToResult(await service.SaveLogoAsync(
                StaffAuthenticationEndpoints.RequireCurrentStaff(context),
                ParseSettingsScope(context, orgId),
                [],
                "image/*",
                "logo",
                null,
                true,
                version,
                cancellationToken));
        }
        catch (AdministrationInputException exception)
        {
            return Invalid(exception);
        }
    }

    private static async Task<IResult> DeleteFormatAsync(
        HttpContext context,
        long formatId,
        string? version,
        AdministrationService service,
        CancellationToken cancellationToken)
    {
        try
        {
            return ToResult(await service.DeleteCustomFormatAsync(
                StaffAuthenticationEndpoints.RequireCurrentStaff(context),
                formatId,
                version,
                cancellationToken));
        }
        catch (AdministrationInputException exception)
        {
            return Invalid(exception);
        }
    }

    private static async Task<IResult> ListOrganizationsAsync(
        HttpContext context,
        AdministrationService service,
        CancellationToken cancellationToken) =>
        ToResult(await service.ListOrganizationsAsync(
            StaffAuthenticationEndpoints.RequireCurrentStaff(context),
            cancellationToken));

    private static async Task<IResult> SyncOrganizationsAsync(
        HttpContext context,
        AdministrationService service,
        CancellationToken cancellationToken)
    {
        try
        {
            return ToResult(await service.SyncOrganizationsAsync(
                StaffAuthenticationEndpoints.RequireCurrentStaff(context),
                cancellationToken));
        }
        catch (AdministrationInputException exception)
        {
            return Invalid(exception);
        }
    }

    private static async Task<IResult> ActivateAsync(
        HttpContext context,
        int organizationId,
        AdministrationVersionInput input,
        string? reason,
        AdministrationService service,
        CancellationToken cancellationToken) =>
        ToResult(await service.SetOrganizationActiveAsync(
            StaffAuthenticationEndpoints.RequireCurrentStaff(context),
            organizationId,
            true,
            reason,
            input.Version,
            cancellationToken));

    private static async Task<IResult> DeactivateAsync(
        HttpContext context,
        int organizationId,
        AdministrationVersionInput input,
        string? reason,
        AdministrationService service,
        CancellationToken cancellationToken) =>
        ToResult(await service.SetOrganizationActiveAsync(
            StaffAuthenticationEndpoints.RequireCurrentStaff(context),
            organizationId,
            false,
            reason,
            input.Version,
            cancellationToken));

    private static async Task<IResult> TestPolarisAsync(
        HttpContext context,
        AdministrationService service,
        CancellationToken cancellationToken) =>
        ToResult(await service.TestPolarisAsync(
            StaffAuthenticationEndpoints.RequireCurrentStaff(context),
            cancellationToken));

    private static LibraryScope ParseSettingsScope(HttpContext context, string? value)
    {
        var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
        if (!LibraryScope.TryParse(value, AdministrationSettingsBinding.DefaultScope(actor), out var scope))
        {
            throw new AdministrationInputException("The selected settings scope is invalid.");
        }
        return scope;
    }

    private static async Task<IResult> ListPatronCodesAsync(
        HttpContext context,
        string? orgId,
        AdministrationService service,
        CancellationToken cancellationToken)
    {
        var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
        if (!LibraryScope.TryParse(orgId, AdministrationSettingsBinding.DefaultScope(actor), out var scope))
        {
            return Results.BadRequest(new { code = "organization_invalid" });
        }
        return ToResult(await service.ListPatronCodesAsync(actor, scope, cancellationToken));
    }

    private static async Task<IResult> ListAuditAsync(
        HttpContext context,
        string? scope,
        int? organizationId,
        string? search, string? category, DateTimeOffset? fromUtc, DateTimeOffset? beforeUtc,
        string? actorId, string? sort, int? page, int? pageSize,
        AdministrationService service,
        CancellationToken cancellationToken)
    {
        var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
        var defaultScope = actor.Role == StaffRole.SuperAdmin ? LibraryScope.All : LibraryScope.ForLibrary(actor.OrganizationId);
        if (scope is not null && organizationId.HasValue ||
            !LibraryScope.TryParse(scope ?? organizationId?.ToString(System.Globalization.CultureInfo.InvariantCulture), defaultScope, out var requestedScope))
        {
            return Results.BadRequest(new { code = "audit_query_invalid" });
        }
        return ToResult(await service.ListAuditAsync(actor,
            new AdministrationAuditQuery(requestedScope, search, category, fromUtc, beforeUtc, actorId, sort ?? "newest", page ?? 1, pageSize ?? 25),
            cancellationToken));
    }

    private static async Task<IResult> RunWorkflowNowAsync(
        HttpContext context,
        int? organizationId,
        IBackgroundJobClient jobs,
        ManualWorkflowRuns runs,
        CancellationToken cancellationToken,
        Guid? operationId = null)
    {
        var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
        if (!StaffEligibilityService.RoleMeets(actor.Role, StaffRoleRequirement.Admin) ||
            !StaffEligibilityService.CanAccess(actor, organizationId ?? actor.OrganizationId))
        {
            return Results.Json(new { code = "staff_scope_forbidden" }, statusCode: StatusCodes.Status403Forbidden);
        }
        var receipt = await runs.EnqueueAsync(actor, organizationId ?? actor.OrganizationId, operationId, jobs, cancellationToken);
        return Results.Json(receipt, statusCode: receipt.Code switch
        {
            "queued" => StatusCodes.Status202Accepted,
            "enqueue_unconfirmed" => StatusCodes.Status503ServiceUnavailable,
            "staff_scope_forbidden" => StatusCodes.Status403Forbidden,
            "operation_id_conflict" => StatusCodes.Status409Conflict,
            _ => StatusCodes.Status400BadRequest
        });
    }

    private static async Task<IResult> RunWeeklySummaryNowAsync(
        HttpContext context,
        int? organizationId,
        IBackgroundJobClient jobs,
        StaffEligibilityService staffEligibility,
        CancellationToken cancellationToken,
        bool force = false,
        Guid? operationId = null)
    {
        var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
        if (!StaffEligibilityService.RoleMeets(actor.Role, StaffRoleRequirement.Admin) ||
            !StaffEligibilityService.CanAccess(actor, organizationId ?? actor.OrganizationId))
        {
            return Results.Json(new { code = "staff_scope_forbidden" }, statusCode: StatusCodes.Status403Forbidden);
        }

        var effectiveScope = actor.Role == StaffRole.SuperAdmin ? organizationId : actor.OrganizationId;
        var authorizedScope = effectiveScope ?? LibraryScope.SystemOrganizationId;
        var eligibility = await staffEligibility.EvaluateAsync(
            new StaffIdentityEvidence(actor.Id, actor.AuthenticationEmail, actor.EntraTenantId),
            authorizedScope,
            StaffRoleRequirement.Admin,
            requireParticipation: true,
            cancellationToken);
        if (eligibility.Outcome != StaffEligibilityOutcome.Allowed)
        {
            return Results.Json(new { code = "staff_scope_forbidden" }, statusCode: StatusCodes.Status403Forbidden);
        }

        var evidence = new StaffJobEvidence(actor.Id, actor.AuthenticationEmail, actor.EntraTenantId);
        if (!force)
        {
            var ordinaryJobId = jobs.Enqueue<BackgroundWorkflowJobs>(job =>
                job.SendManualWeeklyStaffSummaryAsync(evidence, effectiveScope, CancellationToken.None));
            return Results.Accepted(value: new
            {
                code = "queued",
                jobId = ordinaryJobId,
                organizationId = authorizedScope
            });
        }

        if (operationId == Guid.Empty)
        {
            return Results.BadRequest(new { code = "operation_id_invalid" });
        }
        // Retries of one forced run share the existing durable per-recipient business keys.
        var manualRunId = operationId ?? Guid.NewGuid();
        var jobId = jobs.Enqueue<BackgroundWorkflowJobs>(job =>
            job.SendForcedWeeklyStaffSummaryAsync(evidence, effectiveScope, manualRunId, CancellationToken.None));
        return Results.Accepted(value: new
        {
            code = "queued",
            jobId,
            manualRunId,
            organizationId = authorizedScope
        });
    }

    private static async Task<IResult> ListQueueProgressAsync(
        HttpContext context,
        int? organizationId,
        QueueProgressService progress,
        CancellationToken cancellationToken)
    {
        var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
        if (actor.Role != StaffRole.SuperAdmin && organizationId.HasValue && organizationId != actor.OrganizationId)
        {
            return Results.Json(new { code = "staff_scope_forbidden" }, statusCode: StatusCodes.Status403Forbidden);
        }
        var scope = organizationId ?? (actor.Role == StaffRole.SuperAdmin ? 1 : actor.OrganizationId);
        var items = new List<object>();
        foreach (var queue in QueueNames.Configured.Append(QueueNames.HoldRecovery))
        {
            var snapshot = await progress.GetSnapshotAsync(queue, scope, cancellationToken);
            if (snapshot is not null)
            {
                items.Add(snapshot);
            }
        }
        return Results.Json(new { scopeOrganizationId = scope, items });
    }

    private static Task<IResult> ListEmailOperationsAsync(HttpContext context, [AsParameters] EmailHistoryFilters filters,
        string? search, EmailOperationsService service, CancellationToken cancellationToken) =>
        ReadEmailOperationsAsync(context, filters, search, service, cancellationToken);

    private static Task<IResult> SearchEmailOperationsAsync(HttpContext context, [AsParameters] EmailHistoryFilters filters,
        EmailHistorySearch input, EmailOperationsService service, CancellationToken cancellationToken) =>
        ReadEmailOperationsAsync(context, filters, input.Search, service, cancellationToken, privateSearch: true);

    private static async Task<IResult> ReadEmailOperationsAsync(HttpContext context, EmailHistoryFilters filters,
        string? search, EmailOperationsService service, CancellationToken cancellationToken, bool privateSearch = false)
    {
        var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
        if (!EmailOperationsService.CanOperate(actor))
        {
            return Results.Json(new { code = "staff_scope_forbidden" }, statusCode: StatusCodes.Status403Forbidden);
        }
        var defaultScope = actor.Role == StaffRole.SuperAdmin ? LibraryScope.All : LibraryScope.ForLibrary(actor.OrganizationId);
        if (filters.Scope is not null && filters.OrganizationId.HasValue ||
            !LibraryScope.TryParse(filters.Scope ?? filters.OrganizationId?.ToString(System.Globalization.CultureInfo.InvariantCulture),
                defaultScope, out var requestedScope))
        {
            return Results.BadRequest(new { code = "email_query_invalid" });
        }
        return HistoryResponse(await service.ListAsync(actor, new EmailOperationsQuery(requestedScope, search,
            filters.Status, filters.Type, filters.FromUtc, filters.BeforeUtc, filters.Sort ?? "newest",
            filters.Page ?? 1, filters.PageSize ?? 25, filters.Reference, privateSearch), cancellationToken));
    }

    private static async Task<IResult> GetEmailOperationDetailAsync(HttpContext context, string id, string? scope,
        EmailOperationsService service, CancellationToken cancellationToken)
    {
        var actor = StaffAuthenticationEndpoints.RequireCurrentStaff(context);
        if (!EmailOperationsService.CanOperate(actor))
        {
            return Results.Json(new { code = "staff_scope_forbidden" }, statusCode: StatusCodes.Status403Forbidden);
        }
        var defaultScope = actor.Role == StaffRole.SuperAdmin ? LibraryScope.All : LibraryScope.ForLibrary(actor.OrganizationId);
        if (!LibraryScope.TryParse(scope, defaultScope, out var requestedScope))
        {
            return Results.BadRequest(new { code = "email_query_invalid" });
        }
        return HistoryResponse(await service.DetailAsync(actor, requestedScope, id, cancellationToken));
    }

    private static IResult HistoryResponse(EmailOperationResult result) =>
        result.Code == "ok" ? Results.Json(result.Data) :
            Results.Json(new { code = result.Code }, statusCode: result.Code switch
            {
                "staff_scope_forbidden" => StatusCodes.Status403Forbidden,
                "staff_session_invalid" => StatusCodes.Status401Unauthorized,
                "organization_not_found" or "not_found" => StatusCodes.Status404NotFound,
                _ => StatusCodes.Status400BadRequest
            });

    private static async Task<IResult> QueueTestEmailAsync(
        HttpContext context,
        int? organizationId,
        EmailOperationsService service,
        CancellationToken cancellationToken,
        Guid? operationId = null,
        EmailTestIntentInput? input = null)
    {
        if (operationId == Guid.Empty)
        {
            return Results.BadRequest(new { code = "operation_id_invalid" });
        }
        if (!operationId.HasValue || !organizationId.HasValue || input?.IntendedDeliveryMode != "postmark" ||
            input.ConfigurationVersion is not { Length: 64 } || !input.ConfigurationVersion.All(Uri.IsHexDigit))
        {
            return Results.BadRequest(new { code = "email_test_context_required" });
        }
        var result = await service.QueueTestAsync(
            StaffAuthenticationEndpoints.RequireCurrentStaff(context), organizationId, cancellationToken, operationId,
            input.ConfigurationVersion, input.IntendedDeliveryMode);
        var status = result.Code switch
        {
            "queued" => StatusCodes.Status202Accepted,
            "suppressed" => StatusCodes.Status200OK,
            "staff_scope_forbidden" => StatusCodes.Status403Forbidden,
            "organization_inactive" => StatusCodes.Status409Conflict,
            "email_transport_unavailable" => StatusCodes.Status503ServiceUnavailable,
            "email_test_configuration_changed" or "live_delivery_disabled" => StatusCodes.Status409Conflict,
            "email_test_cooldown" => StatusCodes.Status429TooManyRequests,
            _ => StatusCodes.Status400BadRequest
        };
        return Results.Json(new { code = result.Code, data = result.Data }, statusCode: status);
    }

    private static async Task<IResult> GetEmailTestContextAsync(
        HttpContext context, int organizationId, EmailOperationsService service, CancellationToken cancellationToken)
    {
        var result = await service.GetTestContextAsync(StaffAuthenticationEndpoints.RequireCurrentStaff(context), organizationId, cancellationToken);
        return EmailTestReadResult(result);
    }

    private static async Task<IResult> GetEmailTestByOperationAsync(
        HttpContext context, int organizationId, Guid operationId, EmailOperationsService service, CancellationToken cancellationToken)
    {
        if (operationId == Guid.Empty)
        {
            return Results.BadRequest(new { code = "operation_id_invalid" });
        }
        return EmailTestReadResult(await service.GetTestAsync(StaffAuthenticationEndpoints.RequireCurrentStaff(context),
            organizationId, null, operationId, cancellationToken));
    }

    private static async Task<IResult> GetEmailTestAsync(
        HttpContext context, long id, int organizationId, EmailOperationsService service, CancellationToken cancellationToken,
        Guid? operationId = null) =>
        EmailTestReadResult(await service.GetTestAsync(StaffAuthenticationEndpoints.RequireCurrentStaff(context),
            organizationId, id, operationId, cancellationToken));

    private static IResult EmailTestReadResult(EmailOperationResult result) => Results.Json(
        new { code = result.Code, data = result.Data }, statusCode: result.Code switch
        {
            "ok" => StatusCodes.Status200OK,
            "staff_scope_forbidden" => StatusCodes.Status403Forbidden,
            "not_found" => StatusCodes.Status404NotFound,
            "email_transport_unavailable" => StatusCodes.Status503ServiceUnavailable,
            _ => StatusCodes.Status409Conflict
        });

    private static async Task<IResult> RetryEmailAsync(
        HttpContext context,
        long id,
        AdministrationVersionInput input,
        EmailOperationsService service,
        CancellationToken cancellationToken)
    {
        var result = await service.RetryAsync(
            StaffAuthenticationEndpoints.RequireCurrentStaff(context), id, input.Version, cancellationToken);
        var status = result.Code switch
        {
            "queued" => StatusCodes.Status202Accepted,
            "not_found" => StatusCodes.Status404NotFound,
            "staff_scope_forbidden" => StatusCodes.Status403Forbidden,
            "stale_version" or "email_not_retryable" => StatusCodes.Status409Conflict,
            _ => StatusCodes.Status400BadRequest
        };
        return Results.Json(new { code = result.Code, data = result.Data }, statusCode: status);
    }

    private static IResult ToResult(AdministrationResult result)
    {
        var statusCode = result.Code switch
        {
            "staff_scope_forbidden" => StatusCodes.Status403Forbidden,
            "organization_not_found" or "format_not_found" => StatusCodes.Status404NotFound,
            "stale_version" or "template_referenced" or "format_referenced" or "system_format_durable" or "format_version_required" or
                "settings_version_required" or "invalid_settings_version" or "organization_version_required" => StatusCodes.Status409Conflict,
            "staff_session_invalid" => StatusCodes.Status401Unauthorized,
            "polaris_unavailable" or "patron_codes_unavailable" => StatusCodes.Status502BadGateway,
            "ok" or "saved" or "reset" or "synced" or "activated" or "deactivated" or
                "polaris_connected" or "branding_saved" or "format_deleted" => StatusCodes.Status200OK,
            _ => StatusCodes.Status400BadRequest
        };
        return Results.Json(new { code = result.Code, message = result.Message, data = result.Data }, statusCode: statusCode);
    }

    private static IResult Invalid(AdministrationInputException exception) =>
        Results.BadRequest(new { code = "settings_invalid", message = exception.Message });

    private static async Task<byte[]> ReadFileAsync(IFormFile file, CancellationToken cancellationToken)
    {
        if (file.Length > LogoImageValidator.MaxBytes)
        {
            throw new AdministrationInputException("The logo must be between 1 byte and 2 MB.");
        }
        await using var input = file.OpenReadStream();
        await using var stream = new MemoryStream(Math.Min((int)Math.Max(file.Length, 0), LogoImageValidator.MaxBytes));
        var buffer = new byte[64 * 1024];
        int read;
        while ((read = await input.ReadAsync(buffer, cancellationToken)) > 0)
        {
            if (stream.Length + read > LogoImageValidator.MaxBytes)
            {
                throw new AdministrationInputException("The logo must be between 1 byte and 2 MB.");
            }
            await stream.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
        }
        if (stream.Length == 0)
        {
            throw new AdministrationInputException("The logo must be between 1 byte and 2 MB.");
        }
        return stream.ToArray();
    }
}
