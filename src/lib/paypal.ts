import { env } from "../env.js";
import { AppError } from "./errors.js";
import { logger } from "./logger.js";

/**
 * Minimal PayPal REST client (Orders v2 + Payments v2).
 *
 * Venmo is not a separate integration: it is a funding source inside PayPal
 * Checkout, offered by PayPal's own buttons to eligible US buyers. Everything
 * here therefore covers both.
 *
 * Plain `fetch` rather than an SDK: three endpoints, no extra dependency.
 */

const BASE = () =>
  env.paypalEnvironment === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";

let cachedToken: { value: string; expiresAt: number } | null = null;

const accessToken = async (): Promise<string> => {
  if (!env.paypalEnabled) throw new AppError(503, "payment_unavailable", "PayPal is not available right now.");
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

  const basic = Buffer.from(`${env.paypalClientId}:${env.paypalClientSecret}`).toString("base64");
  const response = await fetch(`${BASE()}/v1/oauth2/token`, {
    method: "POST",
    headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    logger.error({ status: response.status }, "paypal authentication failed");
    throw new AppError(502, "payment_failed", "PayPal could not be reached. Please try again or pay by card.");
  }
  const body = (await response.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return body.access_token;
};

const call = async <T>(path: string, init: { method: string; body?: unknown; requestId?: string }): Promise<T> => {
  const token = await accessToken();
  const response = await fetch(`${BASE()}${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      // Idempotency: a retried create/capture/refund returns the original result.
      ...(init.requestId ? { "PayPal-Request-Id": init.requestId } : {}),
      prefer: "return=representation",
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  const json = text ? (JSON.parse(text) as unknown) : {};
  if (!response.ok) {
    const issue = (json as { details?: { issue?: string }[]; name?: string }).details?.[0]?.issue
      ?? (json as { name?: string }).name;
    logger.warn({ path, status: response.status, issue }, "paypal request failed");
    // The buyer's funding source was declined: they can pick another in the PayPal window.
    if (issue === "INSTRUMENT_DECLINED") {
      throw new AppError(402, "payment_declined", "That payment method was declined. Please choose another.");
    }
    throw new AppError(502, "payment_failed", "PayPal could not complete the request. Please try again.");
  }
  return json as T;
};

/** Cents → PayPal decimal string ("12.34"). Only 2-decimal currencies are sold here. */
export const paypalAmount = (cents: number, currency: string) => ({
  currency_code: currency.toUpperCase(),
  value: (cents / 100).toFixed(2),
});

export interface PaypalOrder {
  id: string;
  status: string;
}

export interface PaypalCapture {
  id: string;
  status: string;
  amount: { currency_code: string; value: string };
  custom_id?: string;
}

export interface PaypalCapturedOrder {
  id: string;
  status: string;
  purchase_units: { payments?: { captures?: PaypalCapture[] } }[];
}

export const createPaypalOrder = (input: {
  orderId: string;
  orderNumber: string;
  totalCents: number;
  currency: string;
}) =>
  call<PaypalOrder>("/v2/checkout/orders", {
    method: "POST",
    requestId: `${input.orderId}:create`,
    body: {
      intent: "CAPTURE",
      purchase_units: [
        {
          reference_id: input.orderNumber,
          // Echoed back on the capture, and checked there, so a PayPal order
          // can only ever settle the store order it was created for.
          custom_id: input.orderId,
          invoice_id: input.orderNumber,
          description: `Étoile du Matin order ${input.orderNumber}`,
          amount: paypalAmount(input.totalCents, input.currency),
        },
      ],
      payment_source: {
        paypal: {
          experience_context: {
            brand_name: "Étoile du Matin",
            // Shipping address was already collected at checkout.
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
          },
        },
      },
    },
  });

export const capturePaypalOrder = (paypalOrderId: string) =>
  call<PaypalCapturedOrder>(`/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, {
    method: "POST",
    requestId: `${paypalOrderId}:capture`,
    body: {},
  });

export const refundPaypalCapture = (captureId: string, cents: number, currency: string, requestId: string) =>
  call<{ id: string; status: string }>(`/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {
    method: "POST",
    requestId,
    body: { amount: paypalAmount(cents, currency) },
  });
