// The owner's mail campaign: the designed Linkra email, sent by the bot from its own address to a list
// the owner gives ("קמפיין" and the addresses), slowly, so Gmail does not take it for spam and lock the account.
// Anyone who answers "הסר" is never written to again.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveStore, store } from './web/jobs.js';

const log = (...args) => console.log(new Date().toISOString(), ...args);
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'campaign');
const DEFAULT_PER_DAY = Number(process.env.CAMPAIGN_PER_DAY || 40);
const MAX_PER_DAY = 150;
const GAP_MS = Number(process.env.CAMPAIGN_GAP_SECONDS || 120) * 1000;
const DAY = 24 * 60 * 60 * 1000;

export const SUBJECT = 'פרסומת: תמונה נחסמה לך? שלחי לי את הקישור';
const TEXT = `שלום, אני Linkra - בוט שמביא לך תמונות וסרטונים שנחסמים.

יצרת משהו ב-AI והוא לא נפתח בגלל הסינון? או שמצאת באתר עיצוב תמונה שאת צריכה לעבודה, והיא חסומה?
שלחי לי את הקישור במייל חוזר, ותוך דקה הקובץ אצלך.

10 הורדות ראשונות במתנה, בלי התחייבות.

לא מעוניינת לקבל מאיתנו מיילים? השיבי "הסר" ולא נשלח לך יותר.`;

const norm = (e) => String(e || '').trim().toLowerCase();
const state = () => (store().campaign ||= { queue: [], sent: {}, optout: [] });
/** Emails a day: the owner can change it ("קמפיין קצב 80"). */
const perDay = () => state().perDay || DEFAULT_PER_DAY;
export const campaignPerDay = perDay;
/** Emails sent in the last 24 hours: the campaign and the friend reminders together. */
export function sentToday() {
  const c = state();
  const recent = (o) => Object.values(o || {}).filter((t) => t > Date.now() - DAY).length;
  return recent(c.sent) + recent(c.wb?.sent);
}

/** The email itself: the designed page with its pictures inside. */
export function campaignMessage(to) {
  const pic = (file, cid, type) => ({ filename: file, content: fs.readFileSync(path.join(DIR, file)), contentType: type, cid });
  return {
    to,
    subject: SUBJECT,
    text: TEXT,
    html: fs.readFileSync(path.join(DIR, 'campaign.html'), 'utf8'),
    headers: { 'List-Unsubscribe': '<mailto:' + (process.env.EMAIL_ADDRESS || '') + '?subject=%D7%94%D7%A1%D7%A8>' },
    attachments: [
      pic('hero.jpg', 'hero@linkra', 'image/jpeg'),
      pic('link.png', 'link@linkra', 'image/png'),
      pic('plane.png', 'plane@linkra', 'image/png'),
      pic('gift.png', 'gift@linkra', 'image/png'),
    ],
  };
}

/** Owner command: queues addresses (test: the owner first). Returns the answer for the owner. */
export function campaignCommand(sub, text, owner) {
  const c = state();
  const test = /^(?:ניסיון|test)\s*(\S+@\S+)?$/i.exec(sub);
  if (test) {
    owner = norm(test[1] || owner);
    if (!owner) return 'אין עדיין בעלים לבוט.';
    c.queue = [owner, ...c.queue.filter((e) => e !== owner)];
    c.test = owner;
    saveStore();
    return `✓ מייל ניסיון של הקמפיין יישלח אל ${owner} תוך כמה דקות.`;
  }
  if (/^(?:עצור|stop)$/i.test(sub)) {
    const n = c.queue.length;
    c.queue = [];
    saveStore();
    return `✓ הקמפיין נעצר. ${n} כתובות שעוד לא נשלחו הוסרו מהתור.`;
  }
  if (/^(?:מצב|status)$/i.test(sub)) return status();
  const rate = /^(?:קצב|rate)\s+(\d{1,4})$/i.exec(sub);
  if (rate) {
    c.perDay = Math.max(1, Math.min(MAX_PER_DAY, Number(rate[1])));
    saveStore();
    return `✓ מעכשיו הבוט שולח עד ${c.perDay} מיילים ביום.\n\n${status()}`;
  }
  const found = [...new Set((text.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || []).map(norm))];
  const skipped = { sent: 0, optout: 0, queued: 0 };
  for (const e of found) {
    if (c.sent[e]) skipped.sent++;
    else if (c.optout.includes(e)) skipped.optout++;
    else if (c.queue.includes(e)) skipped.queued++;
    else c.queue.push(e);
  }
  saveStore();
  const added = found.length - skipped.sent - skipped.optout - skipped.queued;
  const notes = [
    skipped.sent && `${skipped.sent} כבר קיבלו את המייל`,
    skipped.optout && `${skipped.optout} ביקשו להסיר אותם`,
    skipped.queued && `${skipped.queued} כבר בתור`,
  ].filter(Boolean);
  return `✓ נוספו לתור ${added} כתובות${notes.length ? ` (דילגתי: ${notes.join(', ')})` : ''}.\nהבוט שולח עד ${perDay()} מיילים ביום, אחד כל ${Math.round(GAP_MS / 60000)} דקות.\n\n${status()}`;
}

function status() {
  const c = state();
  const today = sentToday();
  const days = Math.ceil(c.queue.length / perDay());
  return `קמפיין (עד ${perDay()} ביום): נשלחו ${Object.keys(c.sent).length} · ב-24 השעות האחרונות ${today} · מחכים בתור ${c.queue.length}${c.queue.length ? ` (בערך ${days} ימים)` : ''} · ביקשו הסרה ${c.optout.length}`;
}

/** "הסר" from someone: never write to them again. */
export function optOut(email) {
  const c = state();
  email = norm(email);
  if (!c.optout.includes(email)) c.optout.push(email);
  c.queue = c.queue.filter((e) => e !== email);
  saveStore();
  log(`campaign: ${email} asked to be removed`);
}

export const isCampaignOptOut = (email) => state().optout.includes(norm(email));

/** Sends the queue slowly: one email at a time, at most perDay() a day. */
export function startCampaign(send) {
  let busy = false;
  setInterval(async () => {
    const c = state();
    if (busy || !c.queue.length || c.wb?.queue?.length) return; // the friend reminders go first
    if (Date.now() - (c.lastAt || 0) < GAP_MS) return;
    const today = sentToday();
    const to = c.queue[0];
    if (today >= perDay() && to !== c.test) return;
    busy = true;
    try {
      await send(campaignMessage(to));
      c.queue.shift();
      if (to === c.test) delete c.test; // the owner's test does not count as sent
      else c.sent[to] = Date.now();
      log(`campaign: sent to ${to} (${c.queue.length} left)`);
    } catch (err) {
      log(`campaign: sending to ${to} failed: ${err.message}`);
      c.queue.push(c.queue.shift()); // try the others first
    } finally {
      c.lastAt = Date.now();
      saveStore();
      busy = false;
    }
  }, 30 * 1000);
}
