// Monthly subscriptions: only subscribers (and a few trial downloads for new people) get files back.
// The owner manages everything by email, which works even where websites are filtered: an email that
// contains LOGS_KEY and a command, e.g. "הוסף dana@gmail.com 30". The first address to send a command
// becomes the owner (always served, gets the reports).

import crypto from 'node:crypto';
import { saveStore, store } from './web/jobs.js';
import { campaignCommand } from './campaign.js';

const DAY = 24 * 60 * 60 * 1000;
const log = (...args) => console.log(new Date().toISOString(), ...args);
const fmtDate = (t) => new Date(t).toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });

function subs() {
  const d = store();
  d.subs ||= {
    on: false, // off until the owner turns it on, so nobody is blocked by surprise
    price: '',
    payText: '',
    trial: 10, // free downloads for someone who never subscribed, so they see that it works
    owner: '',
    members: {}, // email -> { until, since }
    trials: {}, // email -> downloads used
  };
  return d.subs;
}

const norm = (email) => String(email || '').trim().toLowerCase().replace(/^mailto:/, '');

/**
 * Can this address get files now? { ok, why, note } — `note` is a line to add to the reply
 * (trial downloads left, subscription about to end); when not ok, `text` is the reply to send instead.
 */
export function access(email) {
  const s = subs();
  email = norm(email);
  // Blocked by the owner (e.g. sent immodest links): no files and no answer at all.
  if ((s.blocked ||= []).includes(email)) return { ok: false, blocked: true, text: '' };
  if (!s.on) return { ok: true, why: 'off' };
  if (email && email === s.owner) return { ok: true, why: 'owner' };
  const member = s.members[email];
  rollPrepaid(member);
  if (member && member.until > Date.now()) {
    const left = imagesLeft(member);
    if (left !== null && left <= 0) {
      const head = `נגמרו התמונות של החודש (חבילה של ${member.plan} תמונות${member.autoRenew ? `, מתחדשת ב-${fmtDate(member.until)}` : ''}).\nאפשר לקנות עוד תמונות לחודש הזה, בתשלום חד-פעמי ב-PayPal:`;
      return { ok: false, needs: 'extra', head, text: `${head}\n\n${payLines(s)}` };
    }
    const daysLeft = Math.ceil((member.until - Date.now()) / DAY);
    const notes = [];
    // The note goes with this reply, after its image is counted.
    const after = left === null ? null : left - 1;
    if (after !== null && after <= 10) {
      notes.push(after <= 0
        ? 'זו הייתה התמונה האחרונה בחבילה של החודש.\nאפשר לקנות עוד תמונות לחודש הזה, בתשלום חד-פעמי ב-PayPal:'
        : after === 1 ? 'נשארה לכם עוד תמונה אחת בחבילה של החודש.' : `נשארו לכם עוד ${after} תמונות בחבילה של החודש.`);
    }
    if (daysLeft <= 3 && !member.autoRenew && !member.prepaid) notes.push(`המנוי שלכם מסתיים ב-${fmtDate(member.until)}. אחרי זה, כשתשלחו קישור, תקבלו קישור לחידוש.`);
    // The last image of the month: the links to buy more go in this same reply (added by the caller).
    return { ok: true, why: 'member', note: notes.join('\n'), payNow: after !== null && after <= 0 ? 'extra' : null };
  }
  const used = s.trials[email] || 0;
  const limit = s.trial + ((s.bonus ||= {})[email] || 0);
  if (!member && used < limit) {
    const left = limit - used - 1;
    // The last free one also carries the payment links (added by the caller, which makes them).
    const note = left > 0
      ? `נשארו לכם עוד ${left === 1 ? 'הורדה אחת' : `${left} הורדות`} בחינם.`
      : `זו הפעם האחרונה בחינם.\n\n${invite(email)}\n\nלמנוי יש לרכוש חבילה דרך אחד הקישורים:`;
    return { ok: true, why: 'trial', note, payNow: left <= 0 ? 'subscribe' : null };
  }
  const head = member
    ? `המנוי שלכם הסתיים ב-${fmtDate(member.until)}.\nכדי לחדש, בחרו חבילה ולחצו על הקישור לתשלום ב-PayPal:`
    : `כדי לקבל תמונות וסרטונים מהבוט צריך מנוי חודשי.\n\n${invite(email)}\n\nאו בחרו חבילה ולחצו על הקישור לתשלום ב-PayPal:`;
  return { ok: false, needs: 'subscribe', head, text: `${head}\n\n${payLines(s)}` };
}

/** Keeps the sender's name (as their email program shows it) for greeting them in replies. */
export function rememberName(email, name) {
  email = norm(email);
  name = String(name || '').replace(/["'<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!email || !name || name.includes('@')) return;
  const names = (subs().names ||= {});
  if (names[email] !== name) {
    names[email] = name;
    saveStore();
  }
}

/** "שלום <name>," — or just "שלום," when the name is not known. */
export const hello = (email) => {
  const name = subs().names?.[norm(email)];
  return name ? `שלום ${name},` : 'שלום,';
};

export const paymentSummary = () => payLines(subs());

function payLines(s) {
  // With PayPal connected, payment is only through PayPal: the written instructions are not shown.
  if (s.paypal?.plans?.[50]) return 'המחיר: 50 תמונות בחודש ב-₪5, 100 ב-₪8 או 200 ב-₪15, בתשלום ב-PayPal.';
  const lines = [];
  if (s.price) lines.push(`מחיר: ${s.price}`);
  lines.push(s.payText || 'לפרטים על המנוי אפשר להשיב למייל הזה.');
  return lines.join('\n');
}

/** Images left this period (plan + extra packs), or null for an unlimited subscription. */
function imagesLeft(member) {
  if (!member.plan) return null;
  return member.plan - (member.used || 0) + (member.extra || 0);
}

/**
 * After files were actually sent: a trial counts one download per link (the caller calls once per email);
 * a package counts every file, first from the month's images, then from extra packs.
 */
// Bring a friend: a new person whose first email to the bot has an existing user in CC brings that user
// REFERRAL_GIFT more downloads, once the friend got a first file. At most REFERRAL_MAX friends each.
export const REFERRAL_GIFT = 10;
const REFERRAL_MAX = 10;
/** Everyone's own friend code (the same every time), e.g. LK7Q3MD. */
export function refCode(email) {
  email = norm(email);
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const h = crypto.createHash('sha256').update(email).digest();
  const code = 'LK' + [...h.subarray(0, 5)].map((b) => abc[b % abc.length]).join('');
  const s = subs();
  if ((s.refCodes ||= {})[code] !== email) { s.refCodes[code] = email; saveStore(); }
  return code;
}
const CODE_RE = /\bLK[A-Z2-9]{5}\b/i;
const invite = (email) => `רוצים עוד ${REFERRAL_GIFT} הורדות במתנה?\nשלחו לחברה את הקוד האישי שלכם: ${refCode(email)}\nכשהיא שולחת לבוט קישור עם הקוד (או שמה אתכם בהעתק, CC) ומקבלת את הקובץ הראשון, יתווספו לכם ${REFERRAL_GIFT} הורדות.`;

/** Remembers who brought a new sender, from the other addresses on their first email. */
export function noteReferral(sender, addresses, botAddress, text = '') {
  const s = subs();
  sender = norm(sender);
  const refs = (s.referrals ||= {});
  if (!sender || refs[sender] || s.members[sender] || s.trials[sender] || sender === s.owner) return;
  const known = (e) => s.trials[e] !== undefined || s.members[e] || s.names?.[e] || e === s.owner;
  const ok = (e) => e && e !== sender && e !== norm(botAddress) && known(e) && !(s.blocked || []).includes(e);
  // A friend code in the subject or the text, else an existing user in CC.
  const code = CODE_RE.exec(text)?.[0]?.toUpperCase();
  const byCode = code && s.refCodes?.[code];
  const by = ok(byCode) ? byCode : addresses.map(norm).find(ok);
  if (!by) return;
  refs[sender] = { by, at: Date.now(), via: ok(byCode) ? 'code' : 'cc' };
  saveStore();
  log(`referral: ${sender} was brought by ${by}`);
}

/** After a friend's first file: the gift for whoever brought them. Returns that person's address, or null. */
function creditReferral(s, email) {
  const ref = s.referrals?.[email];
  if (!ref || ref.credited) return null;
  ref.credited = Date.now();
  const count = Object.values(s.referrals).filter((r) => r.by === ref.by && r.credited && r.gift).length;
  if (count >= REFERRAL_MAX) return null;
  ref.gift = REFERRAL_GIFT;
  const member = s.members[ref.by];
  if (member && member.until > Date.now()) member.extra = (member.extra || 0) + REFERRAL_GIFT;
  else (s.bonus ||= {})[ref.by] = ((s.bonus ||= {})[ref.by] || 0) + REFERRAL_GIFT;
  log(`referral: ${ref.by} got ${REFERRAL_GIFT} downloads for bringing ${email}`);
  return ref.by;
}

/** Counts files sent. Returns the address of whoever brought this sender, if that just earned them a gift. */
export function recordUse(email, files) {
  const s = subs();
  email = norm(email);
  const member = s.members[email];
  rollPrepaid(member);
  if (s.on && member && member.until > Date.now() && member.plan) {
    const fromPlan = Math.min(files, Math.max(0, member.plan - (member.used || 0)));
    member.used = (member.used || 0) + fromPlan;
    member.extra = Math.max(0, (member.extra || 0) - (files - fromPlan));
  } else if (s.on && !member && email !== s.owner) {
    s.trials[email] = (s.trials[email] || 0) + 1;
  }
  const referrer = s.on ? creditReferral(s, email) : null;
  saveStore();
  return referrer;
}

/**
 * Months paid in advance (the owner's "חבילה user 200 4"): when a month ends, the next one starts by itself,
 * with the package's images counted from zero again.
 */
function rollPrepaid(member) {
  if (!member?.prepaid || !member.plan) return;
  let changed = false;
  while (member.prepaid > 0 && member.until <= Date.now()) {
    member.until += 30 * DAY;
    member.used = 0;
    member.prepaid -= 1;
    changed = true;
  }
  if (changed) saveStore();
}

/** A paid month of a package (from the owner's command now, from PayPal later). */
export function grantPlan(email, plan, days = 30, extra = {}) {
  const s = subs();
  email = norm(email);
  const member = (s.members[email] ||= { since: Date.now(), until: Date.now() });
  member.until = Math.max(member.until, Date.now()) + days * DAY;
  member.plan = plan;
  member.used = 0;
  Object.assign(member, extra);
  saveStore();
  return member;
}

/** An extra pack of images on top of the month's package (they last until used). */
export function grantExtra(email, images) {
  const s = subs();
  email = norm(email);
  const member = s.members[email];
  if (!member || member.until <= Date.now()) return null;
  member.extra = (member.extra || 0) + images;
  saveStore();
  return member;
}

export const ownerEmail = () => subs().owner;

// PayPal keys and state live with the subscriptions (server data only, never in the code).
export function paypalSettings() {
  const s = subs();
  s.paypal ||= {};
  s.paypal.pending ||= [];
  return s.paypal;
}
export const savePaypal = () => saveStore();
export const allMembers = () => subs().members;

const HELP = `פקודות (שולחים מייל לבוט עם המילה הסודית ועם הפקודה, כל פקודה בשורה משלה):

חבילה user@gmail.com 50     חבילה של 50 תמונות לחודש (או 100, 200), החל מהיום
חבילה user@gmail.com 200 4   חבילה ששולמה מראש ל-4 חודשים (מתחדשת לבד כל 30 יום)
תוספת user@gmail.com 50     עוד 50 תמונות לחודש הנוכחי (למי שגמר את החבילה)
הוסף user@gmail.com 30      מנוי בלי הגבלת תמונות ל-30 יום (או הארכה)
הסר user@gmail.com           מבטל מנוי
רשימה                         כל המנויים ועד מתי
קמפיין (ואחריו כתובות)          שולח לכתובות את מייל הפרסום, לאט (עד 40 ביום)
קמפיין ניסיון user@gmail.com  מייל ניסיון של הקמפיין
קמפיין מצב                     כמה נשלחו וכמה מחכים
קמפיין קצב 80                  כמה מיילים לשלוח ביום (עד 150)
קמפיין עצור                    מרוקן את התור
תזכורת                        מי תקבל את מייל "חבר מביא חבר" (ששלחה פעם, ולא בשבוע האחרון)
תזכורת שלח                    שולח להן את המייל, לאט
תזכורת ניסיון user@gmail.com  מייל ניסיון של התזכורת
תזכורת מצב                    למי נשלח ומי באמת הביאה חברה
הפניות                        מי הביא חברים (חבר מביא חבר)
הפעל מנויים / כבה מנויים     האם השירות למנויים בלבד
מחיר 20 ש"ח לחודש             המחיר שמופיע במייל למי שאינו מנוי
תשלום: ...                    הוראות התשלום (כל מה שאחרי הנקודתיים, גם כמה שורות)
ניסיון 3                      כמה הורדות חינם מקבל מי שעוד לא נרשם (0 = בלי ניסיון)
פייפאל CLIENT_ID SECRET      חיבור PayPal (תשלום ומנוי אוטומטיים)
חסום user@gmail.com          לא מקבל יותר כלום (גם לא תשובה)
בטל חסימה user@gmail.com
חסומים                        רשימת החסומים
יומן                          היומן של הבוט כקובץ מצורף
קישור user@gmail.com         שולח ללקוח קישורי תשלום חדשים ב-PayPal`;

/**
 * Owner commands. Returns { text, log } for the reply, or null when the email has no command
 * (then the caller sends the log, as before).
 */
export function adminCommand(sender, fresh) {
  const s = subs();
  const out = [];
  let wantsLog = false;
  let paypalChanged = false;
  // "תשלום:" can span several lines: it takes the lines after it until one that is another command.
  const COMMAND = /^\s*(?:הוסף|add|חבילה|plan|תוספת|extra|הסר|מחק|remove|חסום|block|בטל חסימה|unblock|חסומים|blocked|רשימה|מנויים|list|הפניות|referrals|הפעל מנויים|כבה מנויים|subscriptions|מחיר|price|ניסיון|trial|עזרה|help|יומן|log|פייפאל|paypal)(?:\s|$)/i;
  // PayPal keys are long, and mail programs wrap long lines: the two keys may be on lines of their own.
  const keys = /(?:^|\n)[ \t]*(?:פייפאל|paypal)\s+([A-Za-z0-9_-]{20,})\s+([A-Za-z0-9_-]{20,})/i.exec(fresh);
  if (keys) {
    const pp = paypalSettings();
    if (pp.id !== keys[1]) Object.assign(pp, { product: null, plans: {} }); // new account: its own plans
    Object.assign(pp, { id: keys[1], secret: keys[2] });
    paypalChanged = true;
    out.push('מפתחות PayPal נשמרו, בודק את החיבור...');
    fresh = fresh.slice(0, keys.index) + fresh.slice(keys.index + keys[0].length);
  }
  // "קמפיין" takes every address after it (or ניסיון / מצב / עצור).
  const camp = /(?:^|\n)[ \t]*(?:קמפיין|campaign)[ \t]*([^\n]*)([\s\S]*)$/i.exec(fresh);
  if (camp) {
    const sub = camp[1].trim();
    out.push(campaignCommand(/^(?:ניסיון|test|מצב|status|עצור|stop|קצב|rate)(?:\s|$)/i.test(sub) ? sub : '', camp[1] + camp[2], s.owner));
    fresh = fresh.slice(0, camp.index);
  }
  const lines = fresh.split('\n');
  const payAt = lines.findIndex((l) => /^\s*(?:תשלום|pay)\s*:/i.test(l));
  if (payAt >= 0) {
    let end = payAt + 1;
    while (end < lines.length && !COMMAND.test(lines[end])) end++;
    const text = [lines[payAt].replace(/^\s*(?:תשלום|pay)\s*:\s*/i, ''), ...lines.slice(payAt + 1, end)].join('\n');
    s.payText = text.replace(/\n{3,}/g, '\n\n').trim().slice(0, 1500);
    lines.splice(payAt, end - payAt);
    fresh = lines.join('\n');
    out.push('הוראות התשלום עודכנו.');
  }
  for (const raw of fresh.split('\n')) {
    const line = raw.trim();
    let m;
    if ((m = /^(?:הוסף|add)\s+(\S+@\S+?)(?:\s+(\d{1,4}))?\s*$/i.exec(line))) {
      const email = norm(m[1]);
      const days = Number(m[2] || 30);
      const member = (s.members[email] ||= { since: Date.now(), until: Date.now() });
      member.until = Math.max(member.until, Date.now()) + days * DAY;
      out.push(`✓ ${email}: מנוי עד ${fmtDate(member.until)}`);
    } else if ((m = /^(?:חבילה|plan)\s+(\S+@\S+?)\s+(\d{1,5})(?:\s+(\d{1,2}))?\s*$/i.exec(line))) {
      // Optional number of months paid in advance (default 1): each month gets the full package again.
      const months = Math.max(1, Number(m[3] || 1));
      const member = grantPlan(m[1], Number(m[2]));
      member.prepaid = (member.prepaid || 0) + months - 1;
      saveStore();
      const last = member.until + member.prepaid * 30 * DAY;
      out.push(`✓ ${norm(m[1])}: חבילה של ${m[2]} תמונות לחודש` +
        (months > 1 ? `, ${months} חודשים (מתחדשת לבד כל 30 יום), עד ${fmtDate(last)}` : `, עד ${fmtDate(member.until)}`));
      if (member.autoRenew && member.subId) out.push(`  ⚠ ל-${norm(m[1])} יש גם מנוי פעיל ב-PayPal שמחייב כל חודש. אם שילמו מראש, כדאי שיבטלו אותו ב-PayPal כדי שלא יחויבו פעמיים.`);
    } else if ((m = /^(?:תוספת|extra)\s+(\S+@\S+?)\s+(\d{1,5})\s*$/i.exec(line))) {
      const member = grantExtra(m[1], Number(m[2]));
      out.push(member ? `✓ ${norm(m[1])}: עוד ${m[2]} תמונות (יש לו עכשיו ${imagesLeft(member) ?? 'ללא הגבלה'})` : `${norm(m[1])} אינו מנוי פעיל. קודם: חבילה ${norm(m[1])} 50`);
    } else if ((m = /^(?:הסר|מחק|remove)\s+(\S+@\S+?)\s*$/i.exec(line))) {
      const email = norm(m[1]);
      out.push(s.members[email] ? `✓ ${email} הוסר` : `${email} לא היה ברשימה`);
      delete s.members[email];
    } else if ((m = /^(?:חסום|block)\s+(\S+@\S+?)\s*$/i.exec(line))) {
      const email = norm(m[1]);
      s.blocked ||= [];
      if (!s.blocked.includes(email)) s.blocked.push(email);
      out.push(`⛔ ${email} חסום: לא יקבל יותר קבצים ולא תשובות`);
    } else if ((m = /^(?:בטל חסימה|unblock)\s+(\S+@\S+?)\s*$/i.exec(line))) {
      const email = norm(m[1]);
      s.blocked = (s.blocked || []).filter((e) => e !== email);
      out.push(`✓ החסימה של ${email} בוטלה`);
    } else if (/^(?:חסומים|blocked)$/i.test(line)) {
      out.push(s.blocked?.length ? `חסומים (${s.blocked.length}):\n${s.blocked.join('\n')}` : 'אין חסומים.');
    } else if (/^(?:הפניות|referrals)$/i.test(line)) {
      const refs = Object.entries(s.referrals || {});
      const byWho = {};
      for (const [friend, r] of refs) (byWho[r.by] ||= []).push(`${friend}${r.gift ? ' ✓' : r.credited ? ' (מעבר למקסימום)' : ' (עוד לא הוריד)'}`);
      out.push(refs.length
        ? `הפניות (${refs.length}):\n${Object.entries(byWho).map(([by, list]) => `${by} הביא/ה ${list.length}:\n  ${list.join('\n  ')}`).join('\n')}\n(✓ = קיבל/ה ${REFERRAL_GIFT} הורדות במתנה)`
        : 'עוד אין הפניות.');
    } else if (/^(?:רשימה|מנויים|list)$/i.test(line)) {
      const rows = Object.entries(s.members)
        .sort((a, b) => a[1].until - b[1].until)
        .map(([email, mem]) => {
          const pkg = mem.plan ? ` · חבילת ${mem.plan}: נוצלו ${mem.used || 0}${mem.extra ? ` (+${mem.extra} תוספת)` : ''}` : '';
          const ahead = mem.prepaid ? ` · שולם מראש עד ${fmtDate(mem.until + mem.prepaid * 30 * DAY)}` : '';
          return `${mem.until > Date.now() || mem.prepaid ? '✓' : '✗'} ${email} – עד ${fmtDate(mem.until)}${pkg}${ahead}`;
        });
      out.push(rows.length ? `מנויים (${rows.length}):\n${rows.join('\n')}` : 'אין עדיין מנויים.');
    } else if (/^(?:הפעל מנויים|subscriptions on)$/i.test(line)) {
      s.on = true;
      out.push('✓ השירות פתוח עכשיו למנויים בלבד' + (s.payText || s.paypal?.id ? '.' : '. שימי לב: עוד לא הוגדרו הוראות תשלום (תשלום: ...) או PayPal.'));
    } else if (/^(?:כבה מנויים|subscriptions off)$/i.test(line)) {
      s.on = false;
      out.push('✓ השירות פתוח עכשיו לכולם, בלי בדיקת מנוי.');
    } else if ((m = /^(?:מחיר|price)\s+(.+)$/i.exec(line))) {
      s.price = m[1].trim().slice(0, 100);
      out.push(`✓ המחיר: ${s.price}`);
    } else if ((m = /^(?:ניסיון|trial)\s+(\d{1,3})$/i.exec(line))) {
      s.trial = Number(m[1]);
      out.push(`✓ הורדות ניסיון למי שעוד לא נרשם: ${s.trial}`);
    } else if (/^(?:עזרה|help)$/i.test(line)) {
      out.push(HELP);
    } else if (/^(?:יומן|log)$/i.test(line)) {
      wantsLog = true;
    }
  }
  if (!out.length && !wantsLog) return null;
  if (!s.owner) s.owner = norm(sender);
  saveStore();
  const state = `\n\nמצב: ${s.on ? 'למנויים בלבד' : 'פתוח לכולם'} · מנויים פעילים: ${
    Object.values(s.members).filter((m) => m.until > Date.now()).length
  } · ניסיון: ${s.trial}`;
  return { text: out.join('\n\n') + state, wantsLog, paypalChanged, log: out.join(' | ').slice(0, 200) };
}
