// Urgent emails to the owner when something is wrong that the bot cannot fix by itself
// (PayPal refusing the keys, the server's clock being wrong, Gmail refusing to connect...).
// Each kind of problem is reported at most once every few hours, so a lasting problem does not flood the inbox.

import { sendReply } from './mailer.js';
import { ownerEmail } from './subscriptions.js';

const log = (...args) => console.log(new Date().toISOString(), ...args);
const lastSent = new Map(); // kind -> time

/** Sends the owner "🚨 דחוף: <title>" with what happened and what to do. */
export async function alertOwner(kind, title, text, everyHours = 3) {
  const to = process.env.ALERT_EMAIL || ownerEmail();
  if (!to) return;
  if (Date.now() - (lastSent.get(kind) || 0) < everyHours * 60 * 60 * 1000) return;
  lastSent.set(kind, Date.now());
  try {
    await sendReply({ to, subject: `🚨 דחוף: ${title}`, text: `שלום,\n\n${text}\n\n(הודעה אוטומטית מהבוט)\n`, attachments: [] });
    log(`alert sent to the owner: ${title}`);
  } catch (err) {
    log(`could not send the alert "${title}": ${err.message}`);
  }
}

// ---- the server's clock ----
// A server that was paused (e.g. an unpaid bill) can come back with a clock days behind. Then PayPal and
// secure websites refuse it. The bot cannot set the clock itself, so it tells the owner what to do.
async function checkClock() {
  try {
    const res = await fetch('https://www.google.com/generate_204', { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    const real = Date.parse(res.headers.get('date') || '');
    if (!real) return;
    const offMinutes = Math.round((Date.now() - real) / 60000);
    if (Math.abs(offMinutes) >= 3) {
      log(`the server clock is off by ${offMinutes} minutes`);
      await alertOwner('clock', 'השעון של השרת לא נכון',
        `השעון של השרת ${offMinutes < 0 ? 'מפגר' : 'מקדים'} ב-${fmtOff(Math.abs(offMinutes))}.\n` +
        'בגלל זה PayPal דוחה את הבוט, ולקוחות לא מקבלים קישורי תשלום.\n\n' +
        'מה לעשות: להיכנס ל-Kamatera, ליד השרת ללחוץ Actions ואז Reboot. אחרי 2 דקות הכל חוזר לעבוד.');
    }
  } catch {
    // No internet for a moment: checked again later.
  }
}

const fmtOff = (m) => (m >= 24 * 60 ? `${Math.round(m / 60 / 24)} ימים` : m >= 60 ? `${Math.round(m / 60)} שעות` : `${m} דקות`);

export function startHealthChecks() {
  setTimeout(checkClock, 60 * 1000).unref();
  setInterval(checkClock, 60 * 60 * 1000).unref();
}
