// Minimal outbound email. Delivery goes through a relay configured with
// EMAIL_WEBHOOK_URL (any HTTP endpoint that accepts { to, subject, text }),
// optionally authenticated with EMAIL_WEBHOOK_TOKEN. With no relay configured
// the message is written to the server log instead of being silently dropped,
// which keeps local password-reset flows working without a provider.

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

export async function sendEmail(message: EmailMessage): Promise<boolean> {
  const endpoint = process.env.EMAIL_WEBHOOK_URL;
  const token = process.env.EMAIL_WEBHOOK_TOKEN;

  if (!endpoint) {
    // Never log message bodies (they carry reset links) in production.
    if (process.env.NODE_ENV !== 'production') {
      console.info(`[email:dev] ${message.subject} -> ${message.to}\n${message.text}`);
    } else {
      console.warn(`Email relay is not configured; "${message.subject}" was not delivered.`);
    }
    return false;
  }

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(message),
      cache: 'no-store',
    });

    if (!response.ok) {
      console.error('Email delivery failed:', response.status);
      return false;
    }

    return true;
  } catch (error) {
    console.error('Email delivery error:', error);
    return false;
  }
}
