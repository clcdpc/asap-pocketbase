namespace Asap.Web.Features.Email;

public interface IEmailSender
{
    Task<EmailTransportReadiness> CheckReadinessAsync(
        int organizationId,
        CancellationToken cancellationToken);

    Task<EmailSendResult> SendAsync(EmailEnvelope envelope, CancellationToken cancellationToken);

    async Task<EmailDeliveryAttempt> PrepareDeliveryAsync(EmailEnvelope envelope, CancellationToken cancellationToken) =>
        new(await CheckReadinessAsync(envelope.OrganizationId, cancellationToken), ct => SendAsync(envelope, ct));
}

public sealed record EmailDeliveryAttempt(
    EmailTransportReadiness Readiness,
    Func<CancellationToken, Task<EmailSendResult>> SendAsync,
    bool TestConfigurationChanged = false);

// Expected transport/configuration failures are normalized at the email adapter boundary.
public sealed class EmailOperationalException(string message, Exception? innerException = null)
    : Exception(message, innerException);

internal sealed class InvalidEmailAddressException(string reason) : FormatException(reason)
{
    public string Reason { get; } = reason;
}

public sealed record EmailTransportReadiness(bool IsConfigured, bool IsLiveDelivery = true)
{
    public string DeliveryMode { get; init; } = IsLiveDelivery ? "postmark" : "non_delivery";
    public static EmailTransportReadiness Configured { get; } = new(true);

    public static EmailTransportReadiness NotConfigured { get; } = new(false);

    public static EmailTransportReadiness LocalCapture { get; } = new(true, false) { DeliveryMode = "file" };

    public static EmailTransportReadiness Sandbox { get; } = new(true, false) { DeliveryMode = "postmark_sandbox" };
}

public sealed record EmailEnvelope(
    long OutboxId,
    int OrganizationId,
    string? BusinessKey,
    string ToAddress,
    string FromAddress,
    string? FromName,
    string Subject,
    string? BodyText,
    string? BodyHtml)
{
    public string? TestConfigurationVersion { get; init; }
    public string? IntendedDeliveryMode { get; init; }
    internal Func<bool>? ProviderStartDeadlineExceeded { get; init; }
}

public enum EmailSendOutcome
{
    Sent,
    NotConfigured,
    ConfigurationChanged,
    PreSendCheckUnavailable,
    StartDeadlineExceeded,
    PreSendCancelled
}

public sealed record EmailSendResult(EmailSendOutcome Outcome, string? ProviderMessageId)
{
    public string? DeliveryMode { get; init; }
    public EmailSendResult(string providerMessageId) : this(EmailSendOutcome.Sent, providerMessageId)
    {
    }

    public static EmailSendResult NotConfigured { get; } =
        new(EmailSendOutcome.NotConfigured, null);

    public static EmailSendResult ConfigurationChanged { get; } =
        new(EmailSendOutcome.ConfigurationChanged, null);
}
