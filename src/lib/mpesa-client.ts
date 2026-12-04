// Safaricom Daraja STK push client.
//
// The flow is: OAuth token -> STK push request -> the customer approves on
// their phone -> Daraja POSTs the result to MPESA_CALLBACK_URL, which lands in
// /api/webhooks/mpesa and settles the PENDING payment there. Nothing in this
// module marks a payment as paid; only the callback may do that.

const SANDBOX_BASE = 'https://sandbox.safaricom.co.ke';
const PRODUCTION_BASE = 'https://api.safaricom.co.ke';

interface StkPushInput {
  phoneNumber: string;
  amount: number;
  accountReference: string;
  description: string;
  callbackUrl: string;
}

export interface StkPushResult {
  checkoutRequestId: string;
  merchantRequestId?: string;
  responseCode?: string;
  responseDescription?: string;
}

export function isMpesaConfigured(): boolean {
  return Boolean(
    process.env.MPESA_CONSUMER_KEY &&
      process.env.MPESA_CONSUMER_SECRET &&
      process.env.MPESA_SHORTCODE &&
      process.env.MPESA_PASSKEY &&
      process.env.MPESA_CALLBACK_URL
  );
}

function baseUrl(): string {
  return process.env.MPESA_ENV === 'production' ? PRODUCTION_BASE : SANDBOX_BASE;
}

// Daraja expects the 2547XXXXXXXX form, not +254 or a local 07 number.
export function normalizeMpesaPhone(phoneNumber: string): string {
  const digits = phoneNumber.replace(/\D/g, '');
  if (digits.startsWith('254')) return digits;
  if (digits.startsWith('0')) return `254${digits.slice(1)}`;
  if (digits.startsWith('7') || digits.startsWith('1')) return `254${digits}`;
  return digits;
}

// Timestamp must be Nairobi local time in YYYYMMDDHHmmss.
function nairobiTimestamp(now = new Date()): string {
  const nairobi = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');

  return (
    `${nairobi.getUTCFullYear()}${pad(nairobi.getUTCMonth() + 1)}${pad(nairobi.getUTCDate())}` +
    `${pad(nairobi.getUTCHours())}${pad(nairobi.getUTCMinutes())}${pad(nairobi.getUTCSeconds())}`
  );
}

async function accessToken(): Promise<string> {
  const key = process.env.MPESA_CONSUMER_KEY as string;
  const secret = process.env.MPESA_CONSUMER_SECRET as string;
  const credentials = Buffer.from(`${key}:${secret}`).toString('base64');

  const response = await fetch(`${baseUrl()}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { authorization: `Basic ${credentials}` },
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(`M-Pesa authentication failed (${response.status})`);
  }

  const data = (await response.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error('M-Pesa authentication returned no token');
  }

  return data.access_token;
}

export async function initiateStkPush(input: StkPushInput): Promise<StkPushResult> {
  if (!isMpesaConfigured()) {
    throw new Error('M-Pesa is not configured');
  }

  const shortcode = process.env.MPESA_SHORTCODE as string;
  const passkey = process.env.MPESA_PASSKEY as string;
  const timestamp = nairobiTimestamp();
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');
  const token = await accessToken();

  const response = await fetch(`${baseUrl()}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    cache: 'no-store',
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerPayBillOnline',
      // Daraja charges whole shillings. The unlock fee is a USD amount in this
      // app, so the merchant account's own conversion applies; at least one
      // unit must be requested.
      Amount: Math.max(1, Math.round(input.amount)),
      PartyA: normalizeMpesaPhone(input.phoneNumber),
      PartyB: shortcode,
      PhoneNumber: normalizeMpesaPhone(input.phoneNumber),
      CallBackURL: input.callbackUrl,
      AccountReference: input.accountReference.slice(0, 12),
      TransactionDesc: input.description.slice(0, 13),
    }),
  });

  const data = (await response.json().catch(() => null)) as
    | {
        CheckoutRequestID?: string;
        MerchantRequestID?: string;
        ResponseCode?: string;
        ResponseDescription?: string;
      }
    | null;

  if (!response.ok || !data?.CheckoutRequestID) {
    const detail = data?.ResponseDescription ?? `HTTP ${response.status}`;
    throw new Error(`M-Pesa STK push failed: ${detail}`);
  }

  return {
    checkoutRequestId: data.CheckoutRequestID,
    merchantRequestId: data.MerchantRequestID,
    responseCode: data.ResponseCode,
    responseDescription: data.ResponseDescription,
  };
}
