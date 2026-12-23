// Sends the reply email, either over SMTP or, where SMTP ports are blocked (e.g. Railway),
// over HTTPS through a small Google Apps Script running in the bot's Gmail account
// (deploy/gmail-send-relay.gs).

import nodemailer from 'nodemailer';
import { config } from './config.js';
import { dropStash, stashFile } from './stash.js';

// A relay that sends over Gmail SMTP (deploy/vercel-mail-relay): about 500 emails a day instead of 100.
const RELAY_URL = process.env.MAIL_RELAY_URL || '';
const RELAY_SECRET = process.env.MAIL_RELAY_SECRET || '';
// Vercel takes at most 4.5MB per request; bigger attachments go as links the relay downloads.
const RELAY_INLINE_BYTES = 3 * 1024 * 1024;

let transporter;

function smtp() {
  transporter ??= nodemailer.createTransport({
    ...config.smtp,
    auth: { user: config.email, pass: config.password },
    connectionTimeout: 20000,
    greetingTimeout: 20000,
  });
  return transporter;
}

/** Checks at startup that replies can be sent; throws with a readable message if not. */
export async function verifySending() {
  if (RELAY_URL) {
    const res = await callRelay({ action: 'ping' }, 30000);
    if (!res.ok) throw new Error(`mail relay: ${res.error || 'unknown error'}`);
    if (!process.env.PUBLIC_URL) console.warn('PUBLIC_URL is not set: attachments over 3MB cannot go through the mail relay');
    return `mail relay (${res.email || 'ok'})`;
  }
  if (config.sendScriptUrl) {
    const res = await callScript({ action: 'ping' }, 30000);
    if (!res.ok) throw new Error(`Apps Script: ${res.error || 'unknown error'}`);
    return `Apps Script (${res.email || 'ok'})`;
  }
  await smtp().verify();
  return `SMTP ${config.smtp.host}`;
}

const escapeHtml = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const inline = (t) => String(t).split(/(https?:\/\/[^\s<>"]+)/g).map((part, i) => (i % 2
  ? `<a href="${escapeHtml(part)}" dir="ltr" style="unicode-bidi:embed;word-break:break-all;color:#7b2ff7;font-weight:bold">${escapeHtml(part)}</a>`
  : escapeHtml(part))).join('');

/** A link on a line of its own becomes a big button (PayPal links get a payment label). */
function button(url) {
  const label = /paypal\.com/i.test(url) ? 'לתשלום ב-PayPal' : 'לפתיחת הקישור';
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 14px"><tr>
<td align="center" bgcolor="#e0129f" style="border-radius:999px;background:#e0129f;background-image:linear-gradient(180deg,#ff4fc0 0%,#e0129f 55%,#b80a82 100%);border-bottom:5px solid #7a0657">
<a href="${escapeHtml(url)}" style="display:inline-block;padding:13px 30px;font-size:17px;font-weight:800;color:#ffffff;text-decoration:none;border-radius:999px;font-family:Arial,Helvetica,sans-serif">${label}</a></td></tr></table>`;
}

/** The same text as a designed HTML email that reads right to left (Hebrew), in the Linkra style. */
export function rtlHtml(text) {
  const lines = String(text).replace(/\n{3,}/g, '\n\n').trim().split('\n');
  const rows = lines.map((line, i) => {
    const t = line.trim();
    if (!t) return '<div style="height:12px;line-height:12px">&nbsp;</div>';
    if (/^https?:\/\/\S+$/.test(t)) return button(t);
    if (i === 0 && /^שלום/.test(t)) return `<p style="margin:0 0 6px;font-size:20px;font-weight:800;color:#2a1650">${inline(t)}</p>`;
    if (t.startsWith('▸')) return `<p style="margin:10px 0 2px;font-size:18px;font-weight:800;color:#7b2ff7">${inline(t.slice(1).trim())}</p>`;
    if (t.startsWith('✓')) return `<p style="margin:4px 0;padding:10px 14px;background-color:#ecfdf3;border-radius:14px;font-size:16px;font-weight:bold;color:#067647">${inline(t)}</p>`;
    if (t.startsWith('•')) return `<p style="margin:3px 0;font-size:15px;line-height:1.6;color:#4a3d63">${inline(t)}</p>`;
    return `<p style="margin:3px 0;font-size:16px;line-height:1.7;color:#4a3d63">${inline(t)}</p>`;
  }).join('\n');
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3eefc">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3eefc" style="background:#f3eefc"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:600px;background-color:#ffffff;border-radius:24px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;direction:rtl;text-align:right">
<tr><td align="center" bgcolor="#7b2ff7" style="background:#7b2ff7;background-image:linear-gradient(90deg,#7b2ff7 0%,#e0129f 60%,#ff8a3d 100%);padding:18px 20px">
<div style="color:#ffffff;font-size:24px;font-weight:800;letter-spacing:1px">Linkra</div></td></tr>
<tr><td dir="rtl" bgcolor="#ffffff" style="background-color:#ffffff;padding:24px 28px 20px;direction:rtl;text-align:right">
${rows}
</td></tr>
<tr><td align="center" bgcolor="#f7f4fb" style="background-color:#f7f4fb;padding:12px 20px"><p style="margin:0;font-size:12px;color:#9a91ad">Linkra · שלחו קישור למייל הזה, והקובץ יגיע אליכם תוך דקה</p></td></tr>
</table></td></tr></table></body></html>`;
}

/**
 * @param {{to: string, subject: string, text: string, inReplyTo?: string, references?: string[],
 *          attachments: {filename: string, content: Buffer, contentType: string}[]}} msg
 */
export async function sendReply(msg) {
  if (RELAY_URL) return sendThroughRelay(msg);
  if (config.sendScriptUrl) {
    const res = await callScript({
      action: 'send',
      to: msg.to,
      subject: msg.subject,
      text: msg.text,
      inReplyTo: msg.inReplyTo,
      attachments: msg.attachments.map((a) => ({
        filename: a.filename,
        contentType: a.contentType,
        content: a.content.toString('base64'),
      })),
    });
    if (!res.ok) throw new Error(`Apps Script: ${res.error || 'unknown error'}`);
    return;
  }
  await smtp().sendMail({
    from: config.email,
    to: msg.to,
    subject: msg.subject,
    text: msg.text,
    html: msg.html || rtlHtml(msg.text),
    attachments: msg.attachments,
    inReplyTo: msg.inReplyTo,
    references: msg.references,
    headers: msg.headers || { 'Auto-Submitted': 'auto-replied' },
  });
}

// Google stops a script after 6 minutes, so waiting longer than that is pointless.
const SCRIPT_SEND_TIMEOUT_MS = Number(process.env.SEND_SCRIPT_TIMEOUT_SECONDS || 390) * 1000;

async function callScript(payload, timeoutMs = SCRIPT_SEND_TIMEOUT_MS) {
  // Apps Script answers a POST with a redirect to the result, which fetch follows.
  const res = await fetch(config.sendScriptUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, secret: config.sendScriptSecret }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  try {
    return JSON.parse(body);
  } catch {
    // An HTML page here usually means the web app is not deployed with access "Anyone".
    throw new Error(`Apps Script returned HTTP ${res.status} instead of JSON (check the deployment access)`);
  }
}

async function callRelay(payload, timeoutMs = 120000) {
  const res = await fetch(RELAY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, secret: RELAY_SECRET }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`mail relay returned HTTP ${res.status} instead of JSON`);
  }
}

async function sendThroughRelay(msg) {
  const total = msg.attachments.reduce((n, a) => n + a.content.length, 0);
  const tokens = [];
  try {
    const attachments = [];
    for (const a of msg.attachments) {
      const link = total > RELAY_INLINE_BYTES ? await stashFile(a.content, a.filename) : null;
      if (link) tokens.push(link.token);
      attachments.push(
        link
          ? { filename: a.filename, contentType: a.contentType, url: link.url }
          : { filename: a.filename, contentType: a.contentType, content: a.content.toString('base64') },
      );
    }
    const res = await callRelay({
      action: 'send',
      to: msg.to,
      subject: msg.subject,
      text: msg.text,
      inReplyTo: msg.inReplyTo,
      references: msg.references,
      attachments,
    });
    if (!res.ok) throw new Error(`mail relay: ${res.error || 'unknown error'}`);
  } finally {
    for (const t of tokens) await dropStash(t).catch(() => {});
  }
}
