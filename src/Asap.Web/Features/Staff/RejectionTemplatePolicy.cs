using System.Globalization;
using Asap.Web.Features.Email;
using Asap.Web.Infrastructure.Data;

namespace Asap.Web.Features.Staff;

public sealed record RejectionTemplateChoice(string Id, string Name);

internal sealed record ResolvedRejectionTemplate(
    string Name,
    string Subject,
    string Body,
    bool IsHidden = false);

internal static class RejectionTemplatePolicy
{
    internal static ResolvedRejectionTemplate Default(
        IReadOnlyList<EmailTemplate> rows,
        int libraryOrgId)
    {
        var template = EffectiveRejectionTemplate.Default(rows, libraryOrgId);
        return new ResolvedRejectionTemplate(
            "Default rejection email",
            template?.Subject ?? "An update on your suggestion • Request #{{requestId}}",
            template?.Body ?? "Hello {{name}},\n\nThank you for suggesting this item to {{libraryName}}.\n\n{{title}} by {{author}}\nFormat: {{format}}\n\nWe’re unable to add it to the collection at this time. We’ve closed request #{{requestId}}.\n\nWe welcome your suggestions for future purchases.",
            template?.IsHidden == true);
    }

    internal static IReadOnlyList<RejectionTemplateChoice> Choices(
        IReadOnlyList<EmailTemplate> rows,
        int libraryOrgId) => rows
        .Where(row => row.OrganizationId == 1 ||
            row.OrganizationId == libraryOrgId && row.IsCustom)
        .Select(row => (Row: row, Template: Resolve(rows, libraryOrgId, row.Id)))
        .Where(item => item.Template is not null)
        .OrderBy(item => item.Row.SortOrder)
        .ThenBy(item => item.Row.Id)
        .Select(item => new RejectionTemplateChoice(
            item.Row.Id.ToString(CultureInfo.InvariantCulture), item.Template!.Name))
        .ToArray();

    internal static ResolvedRejectionTemplate? Resolve(
        IReadOnlyList<EmailTemplate> rows,
        int libraryOrgId,
        long selectedId)
    {
        var selected = EffectiveRejectionTemplate.Resolve(rows, selectedId, libraryOrgId);
        return selected is { IsUsable: true }
            ? new ResolvedRejectionTemplate(selected.Name, selected.Subject!, selected.Body!)
            : null;
    }
}
