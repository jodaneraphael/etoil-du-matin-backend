import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { env } from '../env.js';
import { logger, maskEmail } from './logger.js';

/**
 * Outgoing email.
 *
 * Works with any SMTP server; the store uses Gmail (smtp.gmail.com:587 with an
 * App Password, see .env.example). Every message carries a Reply-To of the
 * store's support inbox, so a customer's or supplier's reply lands with the
 * shop owner rather than with a no-reply sender.
 *
 * Every value interpolated into HTML is escaped: shipping names, product names
 * and tracking numbers come from customers, suppliers and operators, and must
 * never be able to inject markup or links into an email.
 */

type MailOptions = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
};

/** The store's public contact details, shown in every email footer. */
export const STORE = {
  name: 'Étoile du Matin',
  email: env.supportEmail,
  phone: '(240) 703-1650',
  address: '39 N Potomac Street, Hagerstown, Maryland 21740',
  site: 'https://etoile-dumatin.com',
};

let transporter: Transporter | null = null;

const createTransporter = (): Transporter | null => {
  if (!env.smtpEnabled) return null;
  return nodemailer.createTransport({
    host: env.smtpHost,
    port: env.smtpPort,
    secure: env.smtpPort === 465,
    auth: { user: env.smtpUser, pass: env.smtpPassword },
    pool: true,
    maxConnections: 1,
  });
};

const getTransporter = (): Transporter | null => {
  if (transporter) return transporter;
  transporter = createTransporter();
  return transporter;
};

export const sendEmail = async (opts: MailOptions): Promise<boolean> => {
  const tx = getTransporter();
  if (!tx) {
    logger.info({ to: maskEmail(opts.to), subject: opts.subject }, 'smtp not configured; skipping email');
    return false;
  }
  try {
    const info = await tx.sendMail({
      from: env.mailFrom,
      to: opts.to,
      replyTo: opts.replyTo ?? STORE.email,
      subject: opts.subject,
      text: opts.text,
      html: opts.html,
    });
    logger.info({ to: maskEmail(opts.to), subject: opts.subject, messageId: info.messageId }, 'email sent');
    return true;
  } catch (error) {
    logger.error({ err: error, to: maskEmail(opts.to), subject: opts.subject }, 'failed to send email');
    return false;
  }
};

const esc = (value: string | number | null | undefined): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const money = (cents: number, currency: string) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(cents / 100);

const textFooter = () =>
  `\n\n— ${STORE.name}\n${STORE.address}\n${STORE.phone} · ${STORE.email}\n${STORE.site}`;

/** A simple, email-client-safe branded wrapper (tables + inline styles). */
const layout = (heading: string, bodyHtml: string): string => `<!doctype html>
<html><body style="margin:0;background:#f5f3ef;font-family:Arial,Helvetica,sans-serif;color:#1a2032">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f3ef;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="background:#1a2032;padding:20px 28px;color:#f4ead6;font-size:20px;font-weight:bold;letter-spacing:.3px">★ ${esc(STORE.name)}</td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 16px;font-size:20px;color:#1a2032">${esc(heading)}</h1>
${bodyHtml}
</td></tr>
<tr><td style="padding:18px 28px;background:#faf8f5;color:#6b6b73;font-size:12px;line-height:1.6">
${esc(STORE.name)} · ${esc(STORE.address)}<br>
${esc(STORE.phone)} · <a href="mailto:${esc(STORE.email)}" style="color:#6b6b73">${esc(STORE.email)}</a>
</td></tr>
</table>
</td></tr></table>
</body></html>`;

const p = (html: string) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">${html}</p>`;

/**
 * Password code email.
 *
 * "reset" (forgot password) also carries a one-click link that opens the reset
 * form with the email and code filled in. They travel in the URL *fragment*
 * (after #), which browsers never send to a server, so the code does not end
 * up in web server or proxy logs. "change" (signed in) is code-only: the
 * customer is already on the account page typing it in.
 */
export const sendPasswordResetCode = async (
  to: string,
  code: string,
  purpose: 'reset' | 'change' = 'reset',
): Promise<boolean> => {
  const isReset = purpose === 'reset';
  const link = `${STORE.site}/auth?mode=reset#email=${encodeURIComponent(to)}&code=${code}`;
  const subject = isReset ? 'Reset your password' : 'Your password change code';
  const text =
    (isReset
      ? `Reset your password with this link:\n${link}\n\nOr enter this code on the reset page: ${code}`
      : `Your code to change your password is: ${code}`) +
    `\n\nIt expires in 15 minutes and can be used once. If you did not request this, you can ignore this email — your password stays the same.${textFooter()}`;
  const html = layout(
    isReset ? 'Reset your password' : 'Confirm your password change',
    (isReset
      ? p('Click the button to choose a new password:') +
        `<p style="margin:0 0 20px"><a href="${esc(link)}" style="display:inline-block;background:#1a2032;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:999px">Reset my password</a></p>` +
        p('Or enter this code on the reset page:')
      : p('Enter this code to confirm your password change:')) +
      `<p style="margin:0 0 16px;font-size:30px;font-weight:bold;letter-spacing:6px">${esc(code)}</p>` +
      p('It expires in 15 minutes and can be used once. If you did not request this, you can ignore this email — your password stays the same.'),
  );
  return sendEmail({ to, subject, text, html });
};

export const sendOrderConfirmation = async (
  to: string,
  orderNumber: string,
  totalCents: number,
  currency: string,
): Promise<boolean> => {
  const subject = `Order ${orderNumber} confirmed`;
  const total = money(totalCents, currency);
  const text = `Thank you for your order!\n\nOrder: ${orderNumber}\nTotal paid: ${total}\n\nWe are preparing it now and will email you the tracking number as soon as it ships.\nQuestions? Just reply to this email.${textFooter()}`;
  const html = layout(
    'Thank you for your order!',
    p(`Your order <strong>${esc(orderNumber)}</strong> is confirmed.`) +
      p(`Total paid: <strong>${esc(total)}</strong>`) +
      p('We are preparing it now and will email you the tracking number as soon as it ships.') +
      p('Questions? Just reply to this email.'),
  );
  return sendEmail({ to, subject, text, html });
};

export const sendShippingUpdate = async (
  to: string,
  orderNumber: string,
  trackingCarrier: string | null,
  trackingNumber: string,
): Promise<boolean> => {
  const carrier = trackingCarrier ?? 'Carrier';
  const subject = `Your order ${orderNumber} has shipped`;
  const text = `Good news — your order ${orderNumber} is on its way.\nCarrier: ${carrier}\nTracking number: ${trackingNumber}${textFooter()}`;
  const html = layout(
    'Your order is on its way',
    p(`Good news — order <strong>${esc(orderNumber)}</strong> has shipped.`) +
      p(`Carrier: <strong>${esc(carrier)}</strong><br>Tracking number: <strong>${esc(trackingNumber)}</strong>`),
  );
  return sendEmail({ to, subject, text, html });
};

export const sendDeliveredUpdate = async (to: string, orderNumber: string): Promise<boolean> => {
  const subject = `Your order ${orderNumber} was delivered`;
  const text = `Your order ${orderNumber} has been marked delivered. We hope you love it!\nIf anything is not right, reply to this email — see our return policy at ${STORE.site}/returns${textFooter()}`;
  const html = layout(
    'Delivered',
    p(`Your order <strong>${esc(orderNumber)}</strong> has been marked delivered. We hope you love it!`) +
      p(`If anything is not right, reply to this email. Our <a href="${esc(STORE.site)}/returns">return policy</a> explains the next steps.`),
  );
  return sendEmail({ to, subject, text, html });
};

/**
 * Purchase order sent to a supplier — the "forward" in dropshipping.
 *
 * Written for a supplier with no API: everything they need to ship is in the
 * email, and they report back by simply replying with the carrier and tracking
 * number (the reply goes to the store's inbox, where the owner enters it in the
 * admin console, which emails the customer). Suppliers that do have an API can
 * still use the callback URL and token included at the bottom.
 */
export interface SupplierPurchaseOrder {
  supplierName: string;
  orderNumber: string;
  reference: string;
  items: { name: string; sku: string | null; option: string | null; quantity: number }[];
  shipTo: string;
  callbackUrl: string;
  token: string;
}

export const sendSupplierPurchaseOrder = async (to: string, po: SupplierPurchaseOrder): Promise<boolean> => {
  const subject = `Purchase order ${po.orderNumber} — please ship (ref ${po.reference})`;
  const lines = po.items
    .map((i) => `  - ${i.quantity} x ${i.name}${i.option ? ` [${i.option}]` : ''}${i.sku ? ` (SKU ${i.sku})` : ''}`)
    .join('\n');
  const text =
    `Hello ${po.supplierName},\n\n` +
    `Please ship the following order directly to our customer.\n\n` +
    `Order: ${po.orderNumber}\nReference: ${po.reference}\n\n` +
    `Items:\n${lines}\n\n` +
    `Ship to:\n${po.shipTo}\n\n` +
    `Please do not include any invoice or price list in the parcel.\n\n` +
    `WHEN IT SHIPS: reply to this email with the carrier and tracking number.\n` +
    `If you cannot fulfil any item, reply as soon as possible so we can inform the customer.\n\n` +
    `(Automated systems may instead POST the status to ${po.callbackUrl} with header X-EDM-Token: ${po.token})` +
    textFooter();

  const rows = po.items
    .map(
      (i) =>
        `<tr><td style="padding:8px;border-bottom:1px solid #eee;font-weight:bold">${esc(i.quantity)}</td>` +
        `<td style="padding:8px;border-bottom:1px solid #eee">${esc(i.name)}${i.option ? `<br><span style="color:#6b6b73;font-size:13px">${esc(i.option)}</span>` : ''}</td>` +
        `<td style="padding:8px;border-bottom:1px solid #eee;color:#6b6b73">${esc(i.sku ?? '')}</td></tr>`,
    )
    .join('');
  const html = layout(
    `Purchase order ${po.orderNumber}`,
    p(`Hello <strong>${esc(po.supplierName)}</strong>,`) +
      p('Please ship the following order directly to our customer.') +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;font-size:14px;border-collapse:collapse">
<thead><tr><th align="left" style="padding:8px;border-bottom:2px solid #1a2032">Qty</th><th align="left" style="padding:8px;border-bottom:2px solid #1a2032">Item</th><th align="left" style="padding:8px;border-bottom:2px solid #1a2032">SKU</th></tr></thead>
<tbody>${rows}</tbody></table>` +
      `<div style="margin:0 0 18px;padding:14px 16px;background:#faf8f5;border-radius:10px;font-size:14px;line-height:1.6"><strong>Ship to</strong><br>${esc(po.shipTo).replace(/\n/g, '<br>')}</div>` +
      p('Please do not include any invoice or price list in the parcel.') +
      `<div style="margin:0 0 18px;padding:14px 16px;border:2px solid #e8b84b;border-radius:10px;font-size:15px;line-height:1.6"><strong>When it ships:</strong> simply <strong>reply to this email</strong> with the carrier and tracking number. If you cannot fulfil an item, reply as soon as possible.</div>` +
      `<p style="margin:0;color:#9a9aa2;font-size:12px">Order ${esc(po.orderNumber)} · Reference ${esc(po.reference)}<br>Automated systems may POST the status to ${esc(po.callbackUrl)} with header X-EDM-Token: ${esc(po.token)}</p>`,
  );

  return sendEmail({ to, subject, text, html });
};

/** Notify the store owner that a new paid order needs to be forwarded/shipped. */
export const sendNewOrderAlert = async (orderNumber: string, totalCents: number, currency: string): Promise<boolean> => {
  const subject = `New paid order ${orderNumber}`;
  const total = money(totalCents, currency);
  const text = `A new order was paid: ${orderNumber} (${total}).\nOpen Admin → Orders to forward it to the supplier or ship it.${textFooter()}`;
  const html = layout(
    'New paid order',
    p(`Order <strong>${esc(orderNumber)}</strong> was just paid (${esc(total)}).`) +
      p('Open <strong>Admin → Orders</strong> to forward it to the supplier, or ship it yourself if it is one of your own products.'),
  );
  return sendEmail({ to: STORE.email, subject, text, html, replyTo: STORE.email });
};
