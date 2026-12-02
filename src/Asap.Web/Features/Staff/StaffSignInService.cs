using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Staff;

public sealed class StaffSignInService(IDbContextFactory<AsapDbContext> contextFactory, TimeProvider timeProvider)
{
    public async Task RecordSuccessfulSignInAsync(
        long staffUserId,
        string normalizedAuthenticationEmail,
        Guid tenantId,
        Guid objectId,
        string? displayName,
        CancellationToken cancellationToken)
    {
        if (tenantId == Guid.Empty || objectId == Guid.Empty ||
            !StaffEmail.TryNormalizeAuthenticationEmail(
                normalizedAuthenticationEmail,
                out _,
                out var normalizedEmail))
        {
            return;
        }

        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var normalizedDisplayName = Clean(displayName);
        var now = timeProvider.GetUtcNow().UtcDateTime;
        await context.StaffUsers
            .Where(item => item.Id == staffUserId && item.IsActive && item.NormalizedUserPrincipalName == normalizedEmail)
            .ExecuteUpdateAsync(update => update
                .SetProperty(item => item.EntraTenantId, tenantId)
                .SetProperty(item => item.EntraObjectId, objectId)
                .SetProperty(item => item.DisplayName, item => normalizedDisplayName ?? item.DisplayName)
                .SetProperty(item => item.LastLoginUtc,
                    item => item.LastLoginUtc > now ? item.LastLoginUtc : now), cancellationToken);
    }

    private static string? Clean(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}
