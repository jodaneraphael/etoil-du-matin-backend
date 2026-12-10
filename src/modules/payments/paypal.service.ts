import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { orders, payments, users, type Order } from "../../db/schema.js";
import { sendNewOrderAlert, sendOrderConfirmation } from "../../lib/email.js";
import { AppError, notFound } from "../../lib/errors.js";
import { safeEqual } from "../../lib/ids.js";
import { logger } from "../../lib/logger.js";
import { capturePaypalOrder, createPaypalOrder, refundPaypalCapture } from "../../lib/paypal.js";
import { stripe } from "../../lib/stripe.js";

/**
 * PayPal / Venmo checkout.
 *
 * The order already exists (created by `POST /api/checkout`, exactly as for a
 * card payment), so PayPal is only an alternative way to pay it:
 *
 *   1. `start`   — create a PayPal order for the stored total and remember its id.
 *   2. The buyer approves in PayPal's window (PayPal account, card via PayPal,
 *      or Venmo).
 *   3. `capture` — capture on the server, then verify with PayPal's own answer
 *      that the money captured is this order's exact total, before marking the
 *      order paid. Nothing the browser says about the payment is trusted.
 *
 * Callers must present the email the order was placed with, the same proof of
 * ownership the guest order lookup uses, so an order number alone is not
 * enough to act on an order.
 */

const PAYABLE = ["pending_payment", "failed"] as const;

const loadOwnedOrder = async (orderNumber: string, email: string): Promise<Order & { contactEmail: string }> => {
  const [row] = await db
    .select({ order: orders, userEmail: users.email })
    .from(orders)
    .leftJoin(users, eq(orders.userId, users.id))
    .where(eq(orders.orderNumber, orderNumber))
    .limit(1);
  const contactEmail = row?.order.guestEmail ?? row?.userEmail ?? "";
  // Same 404 for "no such order" and "wrong email", so the endpoint cannot be
  // used to discover which order numbers exist.
  if (!row || !contactEmail || !safeEqual(contactEmail.toLowerCase(), email.trim().toLowerCase())) {
    throw notFound("Order not found.");
  }
  return { ...row.order, contactEmail };
};

export const startPaypalPayment = async (orderNumber: string, email: string): Promise<{ paypalOrderId: string }> => {
  const order = await loadOwnedOrder(orderNumber, email);
  if (!PAYABLE.includes(order.status as (typeof PAYABLE)[number])) {
    throw new AppError(409, "conflict", "This order can no longer be paid.");
  }

  const created = await createPaypalOrder({
    orderId: order.id,
    orderNumber: order.orderNumber,
    totalCents: order.totalCents,
    currency: order.currency,
  });

  await db.update(orders).set({ paypalOrderId: created.id }).where(eq(orders.id, order.id));
  return { paypalOrderId: created.id };
};

export const capturePaypalPayment = async (
  orderNumber: string,
  email: string,
  paypalOrderId: string,
): Promise<{ status: "paid" }> => {
  const order = await loadOwnedOrder(orderNumber, email);

  // The PayPal order must be the one this store created for this order.
  if (!order.paypalOrderId || order.paypalOrderId !== paypalOrderId) {
    throw new AppError(409, "conflict", "This PayPal payment does not belong to this order.");
  }
  // A retry after a successful capture: report success rather than capturing twice.
  if (order.paymentProvider === "paypal" && order.paypalCaptureId) return { status: "paid" };
  if (!PAYABLE.includes(order.status as (typeof PAYABLE)[number])) {
    throw new AppError(409, "conflict", "This order can no longer be paid.");
  }

  const captured = await capturePaypalOrder(paypalOrderId);
  const capture = captured.purchase_units?.[0]?.payments?.captures?.[0];

  if (captured.status !== "COMPLETED" || !capture || capture.status !== "COMPLETED") {
    logger.warn({ orderNumber, paypalStatus: captured.status, captureStatus: capture?.status }, "paypal capture not completed");
    throw new AppError(402, "payment_declined", "PayPal did not complete the payment. Please try again.");
  }

  // Verify against PayPal's own record, never the browser's.
  const capturedCents = Math.round(Number(capture.amount.value) * 100);
  const sameOrder = !capture.custom_id || capture.custom_id === order.id;
  const sameAmount =
    capturedCents === order.totalCents && capture.amount.currency_code.toLowerCase() === order.currency.toLowerCase();
  if (!sameOrder || !sameAmount) {
    // Money moved but does not match: leave the order unpaid and shout, so an
    // operator refunds or reconciles it by hand.
    logger.error(
      { orderNumber, captureId: capture.id, capturedCents, expected: order.totalCents },
      "paypal capture does not match the order",
    );
    throw new AppError(409, "payment_mismatch", "The payment did not match this order. Our team has been notified.");
  }

  await db
    .update(orders)
    .set({
      status: "paid",
      paymentProvider: "paypal",
      paypalCaptureId: capture.id,
      placedAt: order.placedAt ?? new Date(),
    })
    .where(and(eq(orders.id, order.id), inArray(orders.status, [...PAYABLE])));

  // The unused card payment for this order is cancelled so it can never also be
  // charged. Its `payment_intent.canceled` webhook leaves a paid order alone.
  const [cardPayment] = await db.select().from(payments).where(eq(payments.orderId, order.id)).limit(1);
  if (cardPayment) {
    void stripe.paymentIntents
      .cancel(cardPayment.stripePaymentIntentId)
      .catch((error) => logger.warn({ err: error, orderNumber }, "could not cancel the unused card payment"));
  }

  void sendOrderConfirmation(order.contactEmail, order.orderNumber, order.totalCents, order.currency).catch((error) =>
    logger.error({ err: error, orderNumber }, "failed to send order confirmation email"),
  );

  void sendNewOrderAlert(order.orderNumber, order.totalCents, order.currency).catch((error) =>
    logger.error({ err: error, orderNumber }, "failed to send new-order alert"),
  );

  logger.info({ orderNumber, captureId: capture.id }, "order paid with paypal");
  return { status: "paid" };
};

/** Refund (part of) a PayPal-paid order. Called from the admin refund action. */
export const refundPaypalOrder = async (order: Order, amountCents: number, requestKey: string) => {
  if (!order.paypalCaptureId) throw new AppError(409, "conflict", "This order has no PayPal capture to refund.");
  const refund = await refundPaypalCapture(order.paypalCaptureId, amountCents, order.currency, requestKey);

  const newRefunded = order.refundedCents + amountCents;
  const status = newRefunded >= order.totalCents ? "refunded" : "partially_refunded";
  await db
    .update(orders)
    .set({ status, refundedCents: sql`LEAST(${orders.totalCents}, ${orders.refundedCents} + ${amountCents})` })
    .where(and(eq(orders.id, order.id), inArray(orders.status, ["paid", "partially_refunded"])));

  return refund;
};
