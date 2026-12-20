using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Email;

internal sealed record EffectiveRejectionTemplate(
    long ReferenceId, string TemplateKey, string Name, bool IsHidden, string? Subject, string? Body)
{
    public bool IsUsable => TemplateKey.StartsWith("rejection:", StringComparison.OrdinalIgnoreCase) &&
        !IsHidden && !string.IsNullOrWhiteSpace(Subject) && !string.IsNullOrWhiteSpace(Body);

    public static async Task<(EffectiveRejectionTemplate? Selected, EffectiveRejectionTemplate? Fallback)> LoadForTimeoutAsync(
        AsapDbContext context, long? referenceId, int organizationId, CancellationToken cancellationToken)
    {
        var scoped = context.EmailTemplates.AsNoTracking().Where(item =>
            item.OrganizationId == LibraryScope.SystemOrganizationId || item.OrganizationId == organizationId);
        var candidates = scoped.Where(item => item.Id == referenceId ||
            item.OrganizationId == LibraryScope.SystemOrganizationId && item.TemplateKey == "rejected");
        var rows = await scoped.Where(row => candidates.Any(item =>
                item.Id == row.Id || item.Id == row.SourceTemplateId || item.SourceTemplateId == row.Id))
            .ToListAsync(cancellationToken);
        var selected = referenceId.HasValue ? Resolve(rows, referenceId.Value, organizationId) : null;
        return (selected is { IsUsable: true } ? selected : null, Default(rows, organizationId));
    }

    public static EffectiveRejectionTemplate? Default(IReadOnlyList<EmailTemplate> rows, int organizationId)
    {
        var source = rows.SingleOrDefault(row =>
            row.OrganizationId == LibraryScope.SystemOrganizationId && row.TemplateKey == "rejected");
        return source is null ? null : Resolve(rows, source.Id, organizationId);
    }

    public static EffectiveRejectionTemplate? Resolve(
        IReadOnlyList<EmailTemplate> rows,
        long requestedId,
        int organizationId)
    {
        var requested = rows.SingleOrDefault(item => item.Id == requestedId);
        if (requested is null)
        {
            return null;
        }

        if (requested.OrganizationId == LibraryScope.SystemOrganizationId)
        {
            var overrideRow = organizationId == LibraryScope.SystemOrganizationId
                ? null
                : rows.SingleOrDefault(item => item.OrganizationId == organizationId &&
                    !item.IsCustom && item.SourceTemplateId == requested.Id);
            return ToEffectiveTemplate(requested, overrideRow, requested.Id);
        }
        if (requested.OrganizationId != organizationId)
        {
            return null;
        }

        if (requested.IsCustom)
        {
            return ToEffectiveTemplate(requested, null, requested.Id);
        }
        var source = rows.SingleOrDefault(item => item.OrganizationId == LibraryScope.SystemOrganizationId && item.Id == requested.SourceTemplateId);
        return source is null ? null : ToEffectiveTemplate(source, requested, requested.Id);
    }

    private static EffectiveRejectionTemplate ToEffectiveTemplate(
        EmailTemplate source,
        EmailTemplate? overrideRow,
        long referenceId) => new(
        referenceId,
        source.TemplateKey,
        Clean(overrideRow?.DisplayName) ?? Clean(source.DisplayName) ?? source.TemplateKey,
        source.IsHidden || overrideRow?.IsHidden == true,
        Clean(overrideRow?.SubjectTemplate) ?? Clean(source.SubjectTemplate),
        EmailBodyText.NonBlank(overrideRow?.BodyTemplate) ?? EmailBodyText.NonBlank(source.BodyTemplate));

    internal static string? Clean(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}
