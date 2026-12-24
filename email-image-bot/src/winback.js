// "Bring a friend" reminder: to everyone who wrote to the bot at least once but not in the last week, a designed
// email with their own friend code. The owner starts it with "תזכורת"; it goes out slowly, with the campaign's
// daily limit, and "תזכורת מצב" shows who got it and who then actually brought a friend.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveStore, store } from './web/jobs.js';
import { refCode, REFERRAL_GIFT } from './subscriptions.js';
import { isCampaignOptOut, sentToday, campaignPerDay } from './campaign.js';

const log = (...args) => console.log(new Date().toISOString(), ...args);
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'campaign');
const GAP_MS = Number(process.env.CAMPAIGN_GAP_SECONDS || 120) * 1000;
const norm = (e) => String(e || '').trim().toLowerCase();
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const SUBJECT = 'מזמן לא שמעתי ממך 💜 יש לך 10 הורדות במתנה';
export const QUIET_DAYS = 7;
const wb = () => ((store().campaign ||= { queue: [], sent: {}, optout: [] }).wb ||= { queue: [], sent: {} });

/** Remembers when each person last wrote (and who sends owner commands, who never gets the reminder). */
export function noteActivity(email, staff = false) {
  const s = (store().subs ||= {});
  email = norm(email);
  if (!email) return;
  (s.lastSeen ||= {})[email] = Date.now();
  if (staff && !(s.staff ||= []).includes(email)) s.staff.push(email);
  saveStore();
}

/** Who should get it: wrote to the bot at least once, but not in the last QUIET_DAYS days (recent: who did). */
function candidates(recent = new Set()) {
  const s = store().subs || {};
  const since = Date.now() - QUIET_DAYS * 24 * 60 * 60 * 1000;
  // Only people who really used the bot (got at least one file, or have a subscription): not ads or notices.
  const everyone = new Set([...Object.keys(s.trials || {}).filter((e) => s.trials[e] > 0), ...Object.keys(s.members || {})].map(norm));
  const automatic = /(?:^|[.@-])(?:no-?reply|do-?not-?reply|noreply|mailer-daemon|postmaster|notifications?|news(?:letter)?|webmaster|info|support)(?:[.@-]|$)|@(?:[\w-]+\.)*(?:aliexpress|google|facebook|booking|paypal)\.com$/i;
  return [...everyone].filter((e) => e && e.includes('@') && !automatic.test(e) && e !== s.owner && !(s.staff || []).includes(e)
    && !recent.has(e) && !(s.lastSeen?.[e] > since)
    && !(s.blocked || []).includes(e) && !isCampaignOptOut(e));
}

export function winbackMessage(to) {
  const s = store().subs || {};
  const name = (s.names?.[norm(to)] || '').split(/\s+/)[0];
  const code = refCode(to);
  const bot = process.env.EMAIL_ADDRESS || '';
  const friendBody = `היי!\nמצאתי שירות שמביא תמונות וסרטונים שנחסמים בסינון (גם מ-Gemini ומ-ChatGPT).\nשולחים את הקישור במייל ל-${bot} ותוך דקה הקובץ מגיע.\n\nתכתבי בנושא המייל את הקוד ${code}, ככה הוא יודע שאני שלחתי אותך 🙂\n10 ההורדות הראשונות בחינם.`;
  const share = `mailto:?subject=${encodeURIComponent('מצאתי משהו שיעזור לך 🎁')}&body=${encodeURIComponent(friendBody)}`;
  const hi = name ? `היי ${name},` : 'היי,';
  const text = `${hi}

מזמן לא קיבלתי ממך קישור...
רציתי להזכיר שאני כאן, ויש לי בשבילך הפתעה 🎁

מכירה חברה שנתקעת עם תמונות שנחסמות לה? שלחי לה את השירות, ותקבלי עוד ${REFERRAL_GIFT} הורדות במתנה.

הקוד האישי שלך: ${code}

איך זה עובד:
1. שולחים לחברה את הכתובת ${bot} ואת הקוד שלך.
2. החברה שולחת לי קישור, וכותבת את הקוד בנושא המייל.
3. ברגע שהיא מקבלת את הקובץ הראשון, נוספות לך ${REFERRAL_GIFT} הורדות, ואני שולח לך אישור.

מחכה לקישור הבא שלך 💜
Linkra

לא מעוניינת לקבל מאיתנו מיילים? השיבי "הסר".`;
  const html = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3eefc;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3eefc" style="background:#f3eefc;"><tr><td align="center" bgcolor="#f3eefc" style="background-color:#f3eefc;padding:28px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:600px;background-color:#ffffff;border-radius:28px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;direction:rtl;text-align:right;">
<tr><td bgcolor="#ffffff" style="background-color:#ffffff;padding:0;line-height:0;"><img src="cid:winhero@linkra" width="600" alt="קופסת מתנה פתוחה, ממנה עפות תמונות" style="display:block;width:100%;max-width:600px;height:auto;border:0;"></td></tr>
<tr><td align="center" bgcolor="#7b2ff7" style="background:#7b2ff7;background-image:linear-gradient(90deg,#7b2ff7 0%,#e0129f 60%,#ff8a3d 100%);padding:26px 24px 28px;">
  <h1 style="margin:0;color:#ffffff;font-size:34px;line-height:1.2;font-weight:800;text-shadow:0 3px 0 rgba(60,0,90,0.35);">${esc(hi.replace(/,$/, ''))}, התגעגעתי!</h1>
  <p style="margin:10px 0 0;color:#fff3fb;font-size:19px;line-height:1.5;">מחכות לך ${REFERRAL_GIFT} הורדות במתנה</p>
</td></tr>
<tr><td bgcolor="#ffffff" style="background-color:#ffffff;padding:30px 34px 6px;">
  <p style="margin:0 0 12px;font-size:18px;line-height:1.7;color:#4a3d63;">מזמן לא קיבלתי ממך קישור, אז רציתי להזכיר שאני כאן.</p>
  <p style="margin:0;font-size:18px;line-height:1.7;color:#4a3d63;">מכירה חברה שנתקעת עם תמונות שנחסמות לה? שלחי לה את השירות, <b style="color:#2a1650;">ותקבלי עוד ${REFERRAL_GIFT} הורדות במתנה.</b></p>
</td></tr>
<tr><td bgcolor="#ffffff" style="background-color:#ffffff;padding:22px 22px 6px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td width="33%" align="center" valign="top" bgcolor="#ffffff" style="background-color:#ffffff;padding:6px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#ffedf7" style="background-color:#ffedf7;border-radius:22px;padding:14px 8px 18px;border-bottom:5px solid #ffc3e5;">
<img src="cid:plane@linkra" width="90" height="90" alt="" style="display:block;margin:0 auto;border:0;">
<div style="font-size:16px;font-weight:800;color:#e0129f;margin-top:4px;">1. שולחים</div>
<div style="font-size:13px;color:#6b5f80;margin-top:4px;line-height:1.4;">לחברה את הקוד שלך</div></td></tr></table></td><td width="33%" align="center" valign="top" bgcolor="#ffffff" style="background-color:#ffffff;padding:6px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#f4ecff" style="background-color:#f4ecff;border-radius:22px;padding:14px 8px 18px;border-bottom:5px solid #d9c4ff;">
<img src="cid:link@linkra" width="90" height="90" alt="" style="display:block;margin:0 auto;border:0;">
<div style="font-size:16px;font-weight:800;color:#7b2ff7;margin-top:4px;">2. היא שולחת</div>
<div style="font-size:13px;color:#6b5f80;margin-top:4px;line-height:1.4;">קישור עם הקוד</div></td></tr></table></td><td width="33%" align="center" valign="top" bgcolor="#ffffff" style="background-color:#ffffff;padding:6px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#fff3e6" style="background-color:#fff3e6;border-radius:22px;padding:14px 8px 18px;border-bottom:5px solid #ffd3a8;">
<img src="cid:gift@linkra" width="90" height="90" alt="" style="display:block;margin:0 auto;border:0;">
<div style="font-size:16px;font-weight:800;color:#e8780f;margin-top:4px;">3. מקבלים</div>
<div style="font-size:13px;color:#6b5f80;margin-top:4px;line-height:1.4;">${REFERRAL_GIFT} הורדות במתנה</div></td></tr></table></td>
</tr></table></td></tr>
<tr><td bgcolor="#ffffff" style="background-color:#ffffff;padding:22px 30px 4px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#2a1650" style="background:#2a1650;background-image:linear-gradient(135deg,#2a1650 0%,#5b1a8a 100%);border-radius:22px;padding:22px 18px;border-bottom:6px solid #160a2e;">
  <div style="font-size:16px;color:#d9c9f5;">הקוד האישי שלך</div>
  <div style="direction:ltr;font-size:38px;font-weight:900;letter-spacing:5px;color:#ffd23d;margin-top:6px;">${code}</div>
</td></tr></table></td></tr>
<tr><td align="center" bgcolor="#ffffff" style="background-color:#ffffff;padding:30px 30px 8px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#e0129f" style="background:#e0129f;background-image:linear-gradient(180deg,#ff3fb0 0%,#e0129f 100%);border-radius:999px;border-bottom:6px solid #9c0b6b;">
  <a href="${esc(share)}" style="display:inline-block;padding:20px 48px;font-size:22px;font-weight:800;color:#ffffff;text-decoration:none;border-radius:999px;font-family:Arial,Helvetica,sans-serif;text-shadow:0 2px 0 rgba(90,0,60,0.4);">שלחי לחברה</a>
</td></tr></table>
<p style="margin:14px 0 0;font-size:13px;color:#8a7fa0;">הכפתור פותח מייל מוכן עם הקוד שלך, רק להוסיף את הכתובת של החברה</p>
</td></tr>
<tr><td align="center" bgcolor="#ffffff" style="background-color:#ffffff;padding:22px 32px 30px;">
  <p style="margin:0;font-size:16px;color:#4a3d63;">מחכה לקישור הבא שלך</p>
  <p style="margin:6px 0 0;font-size:20px;font-weight:800;color:#7b2ff7;">Linkra</p>
</td></tr>
<tr><td align="center" bgcolor="#f7f4fb" style="background-color:#f7f4fb;padding:16px 24px;"><p style="margin:0;font-size:12px;color:#9a91ad;line-height:1.6;">לא מעוניינת לקבל מאיתנו מיילים? השיבי <b>"הסר"</b> ולא נשלח לך יותר.</p></td></tr>
</table></td></tr></table></body></html>`;
  return {
    to,
    subject: SUBJECT,
    text,
    html,
    headers: { 'List-Unsubscribe': `<mailto:${bot}?subject=%D7%94%D7%A1%D7%A8>` },
    attachments: [
      ['winback-hero.jpg', 'winhero', 'image/jpeg'], ['plane.png', 'plane', 'image/png'], ['link.png', 'link', 'image/png'], ['gift.png', 'gift', 'image/png'],
    ].map(([file, cid, type]) => ({ filename: file, content: fs.readFileSync(path.join(DIR, file)), contentType: type, cid: `${cid}@linkra` })),
  };
}

/** Owner command "תזכורת" (ניסיון x@y / מצב / עצור). Returns the answer for the owner. */
export function winbackCommand(sub, owner, recent) {
  const w = wb();
  sub = sub.trim();
  const test = /^(?:ניסיון|test)\s*(\S+@\S+)?$/i.exec(sub);
  if (test) {
    const to = norm(test[1] || owner);
    w.queue = [to, ...w.queue.filter((e) => e !== to)];
    w.test = to;
    saveStore();
    return `✓ מייל ניסיון של התזכורת יישלח אל ${to} תוך כמה דקות.`;
  }
  if (/^(?:עצור|stop)$/i.test(sub)) {
    const n = w.queue.length;
    w.queue = [];
    saveStore();
    return `✓ התזכורת נעצרה. ${n} כתובות הוסרו מהתור.`;
  }
  if (!sub || /^(?:שלח|send)$/i.test(sub)) {
    const add = candidates(recent).filter((e) => !w.sent[e] && !w.queue.includes(e));
    if (!sub) return `מי שתקבל את התזכורת (${add.length}): מי ששלחה לבוט לפחות פעם אחת, אבל לא ב-${QUIET_DAYS} הימים האחרונים.${add.length ? `\n${add.join('\n')}` : ''}\n\nעוד לא נשלח כלום. כדי לשלוח להן, שלחו: תזכורת שלח`;
    w.queue.push(...add);
    saveStore();
    return `✓ נוספו לתור התזכורת ${add.length} כתובות (מי ששלחה לבוט לפחות פעם אחת, אבל לא ב-${QUIET_DAYS} הימים האחרונים).${add.length ? `\n${add.join('\n')}` : ''}\nהמיילים יוצאים לאט, יחד עם הקמפיין, עד ${campaignPerDay()} ביום.\n\n${winbackStatus()}`;
  }
  return winbackStatus();
}

/** Who got the reminder, and who then really brought a friend. */
export function winbackStatus() {
  const w = wb();
  const refs = Object.entries(store().subs?.referrals || {});
  const lines = [];
  let brought = 0;
  let gifts = 0;
  for (const [e, at] of Object.entries(w.sent)) {
    const mine = refs.filter(([, r]) => r.by === e && r.at > at);
    if (!mine.length) continue;
    brought++;
    gifts += mine.filter(([, r]) => r.gift).length;
    lines.push(`  ${e}: הביאה ${mine.map(([f, r]) => `${f}${r.gift ? ' ✓' : ' (עוד לא הורידה)'}`).join(', ')}`);
  }
  return `תזכורת: נשלחו ${Object.keys(w.sent).length} · מחכים בתור ${w.queue.length} · הביאו חברה ${brought} · מתנות שניתנו ${gifts}${lines.length ? `\n${lines.join('\n')}` : ''}\n(✓ = החברה קיבלה קובץ, ונוספו ${REFERRAL_GIFT} הורדות)`;
}

/** Sends the reminder queue: one at a time, in the campaign's daily limit (the reminders go first). */
export function startWinback(send) {
  let busy = false;
  setInterval(async () => {
    const w = wb();
    const c = store().campaign;
    if (busy || !w.queue.length) return;
    if (Date.now() - (c.lastAt || 0) < GAP_MS) return;
    const to = w.queue[0];
    if (sentToday() >= campaignPerDay() && to !== w.test) return;
    busy = true;
    c.lastAt = Date.now();
    try {
      await send(winbackMessage(to));
      w.queue.shift();
      if (to === w.test) delete w.test;
      else w.sent[to] = Date.now();
      log(`winback: sent to ${to} (${w.queue.length} left)`);
    } catch (err) {
      log(`winback: sending to ${to} failed: ${err.message}`);
      w.queue.push(w.queue.shift());
    } finally {
      saveStore();
      busy = false;
    }
  }, 20 * 1000);
}
