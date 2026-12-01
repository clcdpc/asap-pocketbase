using System.Data.Common;
using System.Net;
using System.Net.Mail;
using System.Text;
using System.Text.Json;
using Asap.Web.Infrastructure.Data;
using Asap.Web.Infrastructure.Security;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Asap.Web.Features.Email;

public sealed class PostmarkEmailSender(
    IDbContextFactory<AsapDbContext> contextFactory,
    IntegrationCredentialProtector credentialProtector,
    IHttpClientFactory httpClientFactory,
    ILogger<PostmarkEmailSender> logger) : IEmailSender
{
    private static readonly Uri SendUri = new("https://api.postmarkapp.com/email");
    private static readonly Uri ServerUri = new("https://api.postmarkapp.com/server");

    public async Task<EmailTransportReadiness> CheckReadinessAsync(
        int organizationId,
        CancellationToken cancellationToken) =>
        (await ReadServerAsync(cancellationToken)).Readiness;

    private async Task<(string? Token, EmailTransportReadiness Readiness)> ReadServerAsync(CancellationToken cancellationToken)
    {
        string? token;
        try
        {
            token = await ReadSystemTokenAsync(cancellationToken);
        }
        catch (InvalidOperationException exception) when (exception.InnerException is DbException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            throw new EmailOperationalException("Postmark readiness could not be checked.", exception);
        }
        return (token, token is null ? EmailTransportReadiness.NotConfigured : await CheckProviderReadinessAsync(token, cancellationToken));
    }

    private async Task<EmailTransportReadiness> CheckProviderReadinessAsync(string token, CancellationToken cancellationToken)
    {
        try
        {
            return await ReadProviderModeAsync(token, cancellationToken);
        }
        catch (Exception exception) when (exception is HttpRequestException or IOException or JsonException ||
            exception is OperationCanceledException && !cancellationToken.IsCancellationRequested)
        {
            throw new EmailOperationalException("Postmark readiness could not be checked.", exception);
        }
    }

    private async Task<EmailTransportReadiness> ReadProviderModeAsync(string token, CancellationToken cancellationToken)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(8));
        using var request = new HttpRequestMessage(HttpMethod.Get, ServerUri);
        request.Headers.Accept.ParseAdd("application/json");
        request.Headers.TryAddWithoutValidation("X-Postmark-Server-Token", token);
        using var response = await httpClientFactory.CreateClient("Postmark")
            .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        if (response.StatusCode == HttpStatusCode.Unauthorized)
        {
            return EmailTransportReadiness.NotConfigured;
        }
        if (!response.IsSuccessStatusCode)
        {
            throw new EmailOperationalException("Postmark server readiness could not be checked.");
        }

        await using var content = await response.Content.ReadAsStreamAsync(timeout.Token);
        using var result = await JsonDocument.ParseAsync(content, cancellationToken: timeout.Token);
        if (!HasUniqueObjectProperties(result.RootElement) ||
            !result.RootElement.TryGetProperty("ID", out var id) ||
            id.ValueKind != JsonValueKind.Number || !id.TryGetInt64(out var serverId) || serverId <= 0)
        {
            throw new EmailOperationalException("Postmark server readiness response was invalid.");
        }
        if (!result.RootElement.TryGetProperty("DeliveryType", out var deliveryType) ||
            deliveryType.ValueKind != JsonValueKind.String)
        {
            throw new EmailOperationalException("Postmark server delivery type was unavailable.");
        }
        return deliveryType.GetString() switch
        {
            "Live" => EmailTransportReadiness.Configured,
            "Sandbox" => EmailTransportReadiness.Sandbox,
            _ => throw new EmailOperationalException("Postmark server delivery type was unknown.")
        };
    }

    public async Task<EmailSendResult> SendAsync(EmailEnvelope envelope, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        var attempt = await PrepareDeliveryAsync(envelope, cancellationToken);
        var result = await attempt.SendAsync(cancellationToken);
        if (result.Outcome is EmailSendOutcome.PreSendCheckUnavailable or EmailSendOutcome.PreSendCancelled)
        {
            cancellationToken.ThrowIfCancellationRequested();
        }
        return result;
    }

    public async Task<EmailDeliveryAttempt> PrepareDeliveryAsync(EmailEnvelope envelope, CancellationToken cancellationToken)
    {
        var (token, readiness) = await ReadServerAsync(cancellationToken);
        if (token is null || !readiness.IsConfigured)
        {
            return new(readiness, _ => Task.FromResult(EmailSendResult.NotConfigured));
        }
        if (envelope.TestConfigurationVersion is not null)
        {
            await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
            var saved = await EmailTestConfiguration.ReadAsync(context, envelope.OrganizationId, cancellationToken);
            if (!string.Equals(saved.Version, envelope.TestConfigurationVersion, StringComparison.Ordinal))
            {
                return ConfigurationChanged(readiness);
            }
            if (envelope.IntendedDeliveryMode != "postmark" || !readiness.IsLiveDelivery ||
                await CheckProviderReadinessAsync(token, cancellationToken) is not { IsConfigured: true, IsLiveDelivery: true })
            {
                return ConfigurationChanged(readiness);
            }
        }

        if (!MailAddress.TryCreate(envelope.FromAddress, envelope.FromName, out var from))
        {
            throw new InvalidEmailAddressException("sender_invalid");
        }
        if (!MailAddress.TryCreate(envelope.ToAddress, out var to))
        {
            throw new InvalidEmailAddressException("recipient_invalid");
        }
        var body = JsonSerializer.Serialize(new
        {
            From = string.IsNullOrWhiteSpace(envelope.FromName) ? from.Address : from.ToString(),
            To = to.Address,
            envelope.Subject,
            TextBody = envelope.BodyText,
            HtmlBody = envelope.BodyHtml
        });
        return new(readiness, ct => SendPreparedAsync(envelope, body, token, readiness, ct));
    }

    private static EmailDeliveryAttempt ConfigurationChanged(EmailTransportReadiness readiness) =>
        new(readiness, _ => Task.FromResult(EmailSendResult.ConfigurationChanged), TestConfigurationChanged: true);

    private async Task<EmailSendResult> SendPreparedAsync(EmailEnvelope envelope, string body, string token,
        EmailTransportReadiness readiness, CancellationToken cancellationToken)
    {
        if (cancellationToken.IsCancellationRequested)
        {
            return new(EmailSendOutcome.PreSendCancelled, null);
        }
        if (envelope.TestConfigurationVersion is not null)
        {
            try
            {
                await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
                var current = await EmailTestConfiguration.ReadAsync(context, envelope.OrganizationId, cancellationToken);
                if (current.Version != envelope.TestConfigurationVersion)
                {
                    return EmailSendResult.ConfigurationChanged;
                }
                cancellationToken.ThrowIfCancellationRequested();
            }
            catch (Exception exception) when (exception is DbException or OperationCanceledException
                or InvalidOperationException { InnerException: DbException })
            {
                // Only this local check can attest that submission hasn't started.
                return new(EmailSendOutcome.PreSendCheckUnavailable, null);
            }
        }
        if (envelope.ProviderStartDeadlineExceeded?.Invoke() == true)
        {
            return new(EmailSendOutcome.StartDeadlineExceeded, null);
        }
        using var request = new HttpRequestMessage(HttpMethod.Post, SendUri)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json")
        };
        request.Headers.TryAddWithoutValidation("X-Postmark-Server-Token", token);
        var response = await httpClientFactory.CreateClient("Postmark")
            .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        try
        {
            if (!response.IsSuccessStatusCode)
            {
                throw new InvalidOperationException("Postmark rejected the email request.");
            }

            Stream? content = null;
            try
            {
                content = await response.Content.ReadAsStreamAsync(cancellationToken);
                using var result = await JsonDocument.ParseAsync(content, cancellationToken: cancellationToken);
                var root = result.RootElement;
                if (!HasUniqueObjectProperties(root) ||
                    !root.TryGetProperty("ErrorCode", out var errorCode) ||
                    errorCode.ValueKind != JsonValueKind.Number || !errorCode.TryGetInt32(out var code) || code != 0 ||
                    !root.TryGetProperty("MessageID", out var messageId) ||
                    messageId.ValueKind != JsonValueKind.String ||
                    string.IsNullOrWhiteSpace(messageId.GetString()))
                {
                    throw new InvalidOperationException("Postmark did not confirm email acceptance.");
                }

                return new EmailSendResult(messageId.GetString()!)
                {
                    DeliveryMode = readiness.DeliveryMode
                };
            }
            finally
            {
                if (content is not null)
                {
                    try
                    {
                        await content.DisposeAsync();
                    }
                    catch (Exception cleanupFailure)
                    {
                        LogCleanupFailure(cleanupFailure);
                    }
                }
            }
        }
        finally
        {
            try
            {
                response.Dispose();
            }
            catch (Exception cleanupFailure)
            {
                LogCleanupFailure(cleanupFailure);
            }
        }
    }

    private static bool HasUniqueObjectProperties(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object)
        {
            return false;
        }
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var property in root.EnumerateObject())
        {
            if (!names.Add(property.Name))
            {
                return false;
            }
        }

        return true;
    }

    private void LogCleanupFailure(Exception exception)
    {
        try
        {
            logger.LogWarning(
                "Postmark response cleanup failed ({FailureType}).",
                exception.GetType().Name);
        }
        catch
        {
            // Cleanup diagnostics must not replace the provider result or a primary response failure.
        }
    }

    private async Task<string?> ReadSystemTokenAsync(CancellationToken cancellationToken)
    {
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        var protectedToken = await context.EmailSettings.AsNoTracking()
            .Where(item => item.OrganizationId == 1)
            .Select(item => item.ProtectedServerToken)
            .SingleOrDefaultAsync(cancellationToken);
        return UnprotectToken(protectedToken);
    }

    private string? UnprotectToken(string? protectedToken)
    {
        if (string.IsNullOrWhiteSpace(protectedToken))
        {
            return null;
        }

        try
        {
            var token = credentialProtector.Unprotect(protectedToken).Trim();
            return token.Length == 0 || token == "POSTMARK_API_TEST" ? null : token;
        }
        catch (System.Security.Cryptography.CryptographicException)
        {
            return null;
        }
    }
}
