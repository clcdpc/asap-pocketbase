using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Email;

internal sealed record EffectiveRejectionTemplate(
    long ReferenceId, string TemplateKey, bool IsHidden, string? Subject, string? Body)
{
    public bool IsUsable => TemplateKey.StartsWith("rejection:", StringComparison.OrdinalIgnoreCase) &&
        !IsHidden && !string.IsNullOrWhiteSpace(Subject) && !string.IsNullOrWhiteSpace(Body);

    public static async Task<EffectiveRejectionTemplate?> LoadUsableAsync(
        AsapDbContext context, long referenceId, int organizationId, CancellationToken cancellationToken)
    {
        var selected = context.EmailTemplates.Where(item => item.Id == referenceId && item.OrganizationId == organizationId);
        var rows = await context.EmailTemplates.AsNoTracking()
            .Where(item => item.OrganizationId == LibraryScope.SystemOrganizationId || item.OrganizationId == organizationId)
            .Where(item => item.Id == referenceId || item.SourceTemplateId == referenceId ||
                selected.Any(reference => reference.SourceTemplateId == item.Id))
            .ToListAsync(cancellationToken);
        var template = Resolve(rows, referenceId, organizationId);
        return template is { IsUsable: true } ? template : null;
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

        if (requested.IsCustom || requested.SourceTemplateId is null)
        {
            return ToEffectiveTemplate(requested, null, requested.Id);
        }
        var source = rows.SingleOrDefault(item => item.OrganizationId == LibraryScope.SystemOrganizationId && item.Id == requested.SourceTemplateId.Value);
        return source is null ? null : ToEffectiveTemplate(source, requested, requested.Id);
    }

    private static EffectiveRejectionTemplate ToEffectiveTemplate(
        EmailTemplate source,
        EmailTemplate? overrideRow,
        long referenceId) => new(
        referenceId,
        source.TemplateKey,
        source.IsHidden || overrideRow?.IsHidden == true,
        Clean(overrideRow?.SubjectTemplate) ?? Clean(source.SubjectTemplate),
        EmailBodyText.NonBlank(overrideRow?.BodyTemplate) ?? EmailBodyText.NonBlank(source.BodyTemplate));

    private static string? Clean(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}
