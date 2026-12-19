using System.Data;
using System.Security.Cryptography;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Data.SqlClient;
using Asap.Web.Infrastructure.Configuration;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Patron;

public sealed record PatronSessionContext(
    long Id,
    string Barcode,
    int NativePatronId,
    int? HomeOrganizationId,
    int? ExperienceOrganizationId,
    int EffectiveOrganizationId,
    DateTime ExpiresUtc);

public sealed record IssuedPatronSession(
    string Token, PatronSessionContext Context, EffectivePatronConfiguration Configuration);

public sealed class PatronSessionService(ExternalConfiguration configuration, PatronConfigurationService configurations)
{
    private readonly string connectionString = configuration.ConnectionStrings.AsapDatabase!;

    public async Task<IssuedPatronSession> IssueAsync(
        PatronSnapshot patron, int? experienceOrganizationId, CancellationToken cancellationToken)
    {
        var barcode = patron.Barcode;
        var nativePatronId = patron.PatronId;
        var homeOrganizationId = patron.HomeLibraryOrganizationId;
        if (string.IsNullOrWhiteSpace(barcode) || barcode.Length > 50 || nativePatronId <= 0)
        {
            throw new ArgumentException("A patron session requires a verified positive native patron ID and current barcode.");
        }

        var tokenBytes = RandomNumberGenerator.GetBytes(32);
        var token = WebEncoders.Base64UrlEncode(tokenBytes);
        var tokenHash = SHA256.HashData(tokenBytes);

        await using var connection = new SqlConnection(connectionString);
        await connection.OpenAsync(cancellationToken);
        await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync(
            IsolationLevel.Serializable,
            cancellationToken);

        await using var context = new AsapDbContext(
            new DbContextOptionsBuilder<AsapDbContext>().UseSqlServer(connection).Options);
        await context.Database.UseTransactionAsync(transaction, cancellationToken);
        // Pickup discovery can take time. Bind issuance to the policy still in force now.
        var effective = await configurations.RequirePublicAdmissionAsync(
            context, patron, experienceOrganizationId, null, cancellationToken);
        var effectiveOrganizationId = effective.OrganizationId;

        long id;
        DateTime expiresUtc;
        await using (var insertCommand = new SqlCommand(
            """
            INSERT INTO [asap].[PatronSession]
                ([TokenHash], [Barcode], [NativePatronId], [HomeOrganizationId], [ExperienceOrganizationId],
                 [EffectiveOrganizationId], [CreatedUtc], [ExpiresUtc])
            OUTPUT inserted.[Id], inserted.[ExpiresUtc]
            VALUES
                (@tokenHash, @barcode, @nativePatronId, @homeOrganizationId, @experienceOrganizationId,
                 @effectiveOrganizationId, SYSUTCDATETIME(), DATEADD(hour, 1, SYSUTCDATETIME()));
            """,
            connection,
            transaction))
        {
            insertCommand.Parameters.Add("@tokenHash", SqlDbType.Binary, 32).Value = tokenHash;
            insertCommand.Parameters.Add("@barcode", SqlDbType.NVarChar, 50).Value = barcode;
            insertCommand.Parameters.Add("@nativePatronId", SqlDbType.Int).Value = nativePatronId;
            insertCommand.Parameters.Add("@homeOrganizationId", SqlDbType.Int).Value = DbValue(homeOrganizationId);
            insertCommand.Parameters.Add("@experienceOrganizationId", SqlDbType.Int).Value = DbValue(experienceOrganizationId);
            insertCommand.Parameters.Add("@effectiveOrganizationId", SqlDbType.Int).Value = effectiveOrganizationId;
            await using var reader = await insertCommand.ExecuteReaderAsync(cancellationToken);
            await reader.ReadAsync(cancellationToken);
            id = reader.GetInt64(0);
            expiresUtc = reader.GetDateTime(1);
        }

        await transaction.CommitAsync(cancellationToken);
        return new IssuedPatronSession(
            token,
            new PatronSessionContext(
                id,
                barcode,
                nativePatronId,
                homeOrganizationId,
                experienceOrganizationId,
                effectiveOrganizationId,
                expiresUtc), effective);
    }

    public async Task<PatronSessionContext?> AuthenticateAsync(
        string token,
        CancellationToken cancellationToken)
    {
        if (!TryHashToken(token, out var tokenHash))
        {
            return null;
        }

        await using var connection = new SqlConnection(connectionString);
        await connection.OpenAsync(cancellationToken);
        await using var command = new SqlCommand(
            """
            SELECT s.[Id], s.[Barcode], s.[NativePatronId], s.[HomeOrganizationId], s.[ExperienceOrganizationId],
                   s.[EffectiveOrganizationId], s.[ExpiresUtc]
            FROM [asap].[PatronSession] AS s
            INNER JOIN [asap].[Organization] AS o ON o.[Id] = s.[EffectiveOrganizationId]
            WHERE s.[TokenHash] = @tokenHash
              AND s.[RevokedUtc] IS NULL
              AND s.[NativePatronId] > 0
              AND s.[ExpiresUtc] > SYSUTCDATETIME()
              AND o.[Id] > 1
              AND o.[OrganizationCodeId] = 2
              AND o.[IsActive] = 1;
            """,
            connection);
        command.Parameters.Add("@tokenHash", SqlDbType.Binary, 32).Value = tokenHash;
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken))
        {
            return null;
        }

        return new PatronSessionContext(
            reader.GetInt64(0),
            reader.GetString(1),
            reader.GetInt32(2),
            reader.IsDBNull(3) ? null : reader.GetInt32(3),
            reader.IsDBNull(4) ? null : reader.GetInt32(4),
            reader.GetInt32(5),
            reader.GetDateTime(6));
    }

    public async Task RevokeAsync(string token, CancellationToken cancellationToken)
    {
        if (!TryHashToken(token, out var tokenHash))
        {
            return;
        }

        await using var connection = new SqlConnection(connectionString);
        await connection.OpenAsync(cancellationToken);
        await using var command = new SqlCommand(
            """
            UPDATE [asap].[PatronSession]
            SET [RevokedUtc] = COALESCE([RevokedUtc], SYSUTCDATETIME())
            WHERE [TokenHash] = @tokenHash;
            """,
            connection);
        command.Parameters.Add("@tokenHash", SqlDbType.Binary, 32).Value = tokenHash;
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    private static bool TryHashToken(string token, out byte[] tokenHash)
    {
        tokenHash = [];
        if (string.IsNullOrWhiteSpace(token))
        {
            return false;
        }

        try
        {
            var bytes = WebEncoders.Base64UrlDecode(token.Trim());
            if (bytes.Length != 32)
            {
                return false;
            }

            tokenHash = SHA256.HashData(bytes);
            return true;
        }
        catch (FormatException)
        {
            return false;
        }
    }

    private static object DbValue(int? value) => value.HasValue ? value.Value : DBNull.Value;
}
