// Email bot: anyone who emails a link (Leonardo, Freepik, a shared ChatGPT / Gemini chat, any page...)
// gets the images / videos behind it back as attachments.

import { recentLogs } from './logbuffer.js'; // first, so it sees every log line
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { config } from './config.js';
import { findLinks, getMediaFromLink, stripQuotedText } from './extract.js';
import { sendReply, verifySending } from './mailer.js';
import { checkModesty, moderationDescription, warmUpModeration } from './moderation.js';
import {
  activationOf, checkVerification, consume, linkEmail, maskPhone, normalizePhone, PRICING, quotaFor, setActivation, signOut,
  startVerification, VERIFY, whoIsEmail,
} from './web/accounts.js';
import { checkPayments, paymentText, setupPaypal } from './paypal.js';
import { alertOwner, startHealthChecks } from './alerts.js';
import { optOut, startCampaign } from './campaign.js';
import { startWinback, winbackCommand, noteActivity, QUIET_DAYS } from './winback.js';
import { access, hello, paymentSummary, rememberName, adminCommand, recordUse, noteReferral, refCode, ownerEmail, REFERRAL_GIFT } from './subscriptions.js';
import { detectSite, loadStore, recordStats } from './web/jobs.js';
import { startWebServer } from './web/server.js';

const log = (...args) => console.log(new Date().toISOString(), ...args);

// ---- protection against loops and abuse ----

const recentBySender = new Map(); // sender -> [timestamps]

function rateLimited(sender) {
  const hourAgo = Date.now() - 60 * 60 * 1000;
  const times = (recentBySender.get(sender) || []).filter((t) => t > hourAgo);
  times.push(Date.now());
  recentBySender.set(sender, times);
  return times.length > config.maxEmailsPerSenderPerHour;
}

function shouldIgnore(mail, sender) {
  if (!sender) return 'no sender';
  if (sender === config.email.toLowerCase()) return 'from myself';
  if (/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/i.test(sender)) return 'system address';
  const autoSubmitted = String(mail.headers.get('auto-submitted') || 'no').toLowerCase();
  if (autoSubmitted !== 'no') return 'auto-submitted';
  if (/^(bulk|list|junk|auto_reply)$/i.test(String(mail.headers.get('precedence') || ''))) return 'bulk/list';
  if (mail.headers.get('x-autoreply') || mail.headers.get('x-autorespond')) return 'auto-reply';
  // Newsletters and shop promotions (a person writing to the bot never sends these headers).
  if (mail.headers.get('list-unsubscribe') || mail.headers.get('list-id')) return 'newsletter';
  return null;
}

// ---- handling a single email ----

/** sendReply, with sending errors marked (so a network failure while sending can be retried). */
const send = (msg) => sendReply(msg).catch((err) => {
  err.whileSending = true;
  throw err;
});

async function handleMessage(source) {
  const mail = await simpleParser(source);
  const replyTo = mail.replyTo?.value?.[0]?.address || mail.from?.value?.[0]?.address;
  const sender = replyTo?.toLowerCase();

  const ignoreReason = shouldIgnore(mail, sender);
  if (ignoreReason) {
    log(`skipping message from ${sender || '?'}: ${ignoreReason}`);
    return;
  }
  noteActivity(sender, Boolean(process.env.LOGS_KEY && process.env.LOGS_KEY.length >= 8 && `${mail.subject || ''}\n${mail.text || ''}`.includes(process.env.LOGS_KEY)));
  rememberName(sender, (mail.replyTo?.value?.[0]?.address ? mail.replyTo : mail.from)?.value?.[0]?.name || mail.from?.value?.[0]?.name);
  // Bring a friend: an existing user in CC (or To) on a new person's first email.
  noteReferral(sender, [mail.cc, mail.to].flatMap((a) => [a || []].flat()).flatMap((a) => a.value || []).map((v) => v.address), config.email,
    `${mail.subject || ''}\n${String(mail.text || '').slice(0, 2000)}`);
  // Every email from a person gets an answer: the files, or what went wrong.
  try {
    await answerMessage(mail, replyTo, sender);
  } catch (err) {
    // Sending problems (quota, network) are retried by the caller; anything else gets an apology.
    if (err.whileSending) throw err;
    log(`error handling message from ${sender}: ${err.message}`);
    await send(plainReply(mail, replyTo, 'משהו השתבש בטיפול בהודעה שלך. אפשר לנסות לשלוח שוב בעוד כמה דקות.'));
  }
}

// Short notices (no link, not a subscriber, too many emails): at most one per sender every few hours,
// and at most NOTICES_PER_HOUR in all, so a loop with another automatic mailbox can never run away
// (Gmail locks an account that sends or receives too much).
const lastNotice = new Map();
const noticeTimes = [];
const NOTICES_PER_HOUR = 40;
function noticeAllowed(sender, minutes = 6 * 60) {
  const now = Date.now();
  while (noticeTimes.length && noticeTimes[0] < now - 60 * 60 * 1000) noticeTimes.shift();
  if (noticeTimes.length >= NOTICES_PER_HOUR) return false;
  const last = lastNotice.get(sender) || 0;
  if (now - last < minutes * 60 * 1000) return false;
  lastNotice.set(sender, now);
  noticeTimes.push(now);
  return true;
}
// A reply to one of our own notices (a person saying thanks, or an auto-responder): never answered again.
const OUR_NOTICES = ['לא מצאתי קישור בהודעה', 'יש עיכוב זמני בשירות', 'השירות הזה פתוח למנויים בלבד', 'צריך מנוי חודשי', 'נגמרו התמונות של החודש', 'המנוי שלכם הסתיים', 'נשלחו הרבה מאוד הודעות'];
const answersOurNotice = (mail) => OUR_NOTICES.some((t) => String(mail.text || '').includes(t));

const NO_LINK_TEXT =
  'לא מצאתי קישור בהודעה.\n\n' +
  'שלחו את קישור השיתוף של התמונה או הסרטון (למשל מ-Gemini, ChatGPT, Leonardo או Freepik), בגוף ההודעה או בשורת הנושא.\n' +
  'שימו לב: קישור שמופיע רק בהודעה קודמת שמצוטטת בתשובה לא נקלט. צריך להדביק אותו מחדש.';

async function answerMessage(mail, replyTo, sender) {
  // No Leonardo / Freepik / Magnific link: ignore the email completely (no reply).
  // The subject of a reply ("Re: ...") repeats an earlier subject, so only a fresh subject counts.
  // A reply's subject ("Re: ...") repeats an earlier subject, so its links are not new.
  const incomingSubject = String(mail.subject || '').trim();

  // The owner can get the log by email (where the website is filtered): an email containing LOGS_KEY.
  const logsKey = process.env.LOGS_KEY || '';
  const ownText = `${incomingSubject}\n${stripQuotedText(mail.text || '')}`;
  if (logsKey.length >= 8 && ownText.includes(logsKey)) {
    // The owner's commands (subscribers, price...), or just the log.
    const ownCommands = ownText.split(logsKey).join(' ');
    let command = adminCommand(sender, ownCommands);
    // "קישור user@gmail.com": emails that customer the PayPal links (a package, or more images when used up).
    // "תזכורת": the bring-a-friend reminder to everyone whose free downloads ran out.
    const remind = /^[ \t]*(?:תזכורת|remind)[ \t]*([^\n]*)$/im.exec(ownCommands);
    if (remind) {
      const sub = remind[1].trim();
      const recent = sub && !/^(?:שלח|send)$/i.test(sub) ? undefined : await recentSenders(QUIET_DAYS).catch((err) => { log('could not read who wrote lately:', err.message); return null; });
      const text = recent === null
        ? '⚠ לא הצלחתי לבדוק בתיבת המייל מי כתב לאחרונה, אז לא הוספתי אף אחד לתור. נסו שוב בעוד כמה דקות.'
        : winbackCommand(sub, ownerEmail(), recent);
      command = { text: `${text}${command ? `\n\n${command.text}` : ''}`, log: `reminder ${remind[1] || 'start'}`, wantsLog: command?.wantsLog };
    }
    const linkFor = [...ownCommands.matchAll(/^[ \t]*(?:קישור|שלח קישור|link)[ \t]+(\S+@[^\s,]+)/gim)].map((m) => m[1].toLowerCase());
    if (linkFor.length) {
      const out = [];
      for (const email of linkFor) out.push(await sendPaymentLinks(email).catch((err) => `⚠ ${email}: ${err.message}`));
      command = { text: `${out.join('\n')}${command ? `\n\n${command.text}` : ''}`, log: `payment links to ${linkFor.join(', ')}`, wantsLog: command?.wantsLog };
    }
    const logInfo = `היומן של הבוט מצורף (500 השורות האחרונות).\nהשרת פועל ${Math.round(process.uptime() / 60)} דקות.\nלרשימת הפקודות: שלחו את המילה הסודית עם המילה "עזרה".`;
    let replyText = command ? command.text : logInfo;
    if (command?.paypalChanged) {
      replyText += `\n\n${await setupPaypal().catch((err) => `⚠ החיבור ל-PayPal נכשל: ${err.message}`)}`;
    }
    const reply = plainReply(mail, replyTo, replyText);
    if (!command || command.wantsLog) {
      reply.attachments.push({ filename: 'bot-log.txt', content: Buffer.from(recentLogs(), 'utf8'), contentType: 'text/plain; charset=utf-8' });
    }
    await send(reply);
    log(command ? `owner command from ${sender}: ${command.log}` : `sent the log to ${sender}`);
    return;
  }

  if (access(sender).blocked) {
    log(`blocked sender ${sender}: ignored`);
    return;
  }
  // "הסר": no more campaign emails to this address.
  const firstLine = stripQuotedText(mail.text || '').trim().split('\n')[0].trim();
  if (/^(?:הסר|הסירו|הסירו אותי|unsubscribe|remove)[.!]?$/i.test(firstLine) || /^(?:הסר|unsubscribe)$/i.test(incomingSubject)) {
    optOut(sender);
    await send(plainReply(mail, replyTo, 'הוסרת מרשימת התפוצה, ולא נשלח לך יותר מיילי פרסום.\nאם תרצי בכל זאת לקבל תמונה, אפשר תמיד לשלוח לי קישור.'));
    return;
  }
  let links = findLinks(mail.text, mail.html || '', incomingSubject);

  // A sender that was asked to link a phone may be answering with the number or the code.
  if (!whoIsEmail(sender).account && activationOf(sender)) {
    const fresh = `${incomingSubject}\n${stripQuotedText(mail.text || '')}`.replace(/https?:\/\/\S+/g, ' ');
    const answer = await activationStep(sender, fresh);
    if (answer && (answer.done ? !links.length : true)) {
      await send(plainReply(mail, replyTo, answer.text));
      log(`activation for ${sender}: ${answer.log}`);
      return;
    }
  }

  // Someone who has to pay and writes without a link (e.g. "send me a payment link"): the payment links.
  if (links.length === 0 && !access(sender).ok && !rateLimited(sender)) {
    await replyWithPayment(mail, replyTo, sender);
    return;
  }
  if (links.length === 0) {
    if (answersOurNotice(mail) || !noticeAllowed(sender)) {
      log(`no link in message from ${sender} (notice already sent a moment ago)`);
      return;
    }
    log(`no link in message from ${sender}, telling them how to send one`);
    await send(plainReply(mail, replyTo, NO_LINK_TEXT));
    return;
  }
  if (rateLimited(sender)) {
    log(`rate limit reached for ${sender}`);
    if (noticeAllowed(sender, 15)) {
      await send(plainReply(mail, replyTo, 'נשלחו הרבה מאוד הודעות בשעה האחרונה. נסו שוב בעוד כמה דקות.'));
    }
    return;
  }
  // Monthly subscriptions (when the owner turned them on).
  const membership = access(sender);
  if (!membership.ok) {
    await replyWithPayment(mail, replyTo, sender);
    return;
  }
  log(`message from ${sender}: ${links.length} link(s)`);

  // Same daily quota as the website (shared when the address is linked to a phone there).
  const who = whoIsEmail(sender);
  const quota = quotaFor(who.key);
  let overQuota = 0;
  if (quota.on && quota.available < links.length) {
    overQuota = links.length - quota.available;
    links = links.slice(0, quota.available);
  }
  if (!links.length) {
    log(`quota used up for ${sender}`);
    if (!who.account && VERIFY !== 'off') {
      // The free trial of an email address is over: from now on it needs a phone (one per person).
      setActivation(sender, { asked: true });
      await send(plainReply(mail, replyTo, ACTIVATION_TEXT));
      return;
    }
    await send(plainReply(mail, replyTo, quotaText(overQuota, who)));
    return;
  }

  const attachments = [];
  const downloadLinks = []; // files too big to attach
  const failures = [];
  const screenshots = [];
  const attachedFrom = []; // source of each attachment, in case they have to be sent as links
  let totalBytes = 0;

  const results = await Promise.allSettled(links.map((link) => getMediaFromLink(link)));
  // Modesty filter: nothing is sent before it is checked.
  let blocked = 0;
  let tooBig = 0; // too big to download and check (not a modesty problem)
  for (const [i, r] of results.entries()) {
    if (r.status !== 'fulfilled') {
      recordStats({ site: detectSite(links[i]).key });
      continue;
    }
    const blockedBefore = blocked;
    const kept = [];
    for (const file of r.value) {
      if (config.moderation !== 'off' && (file.tooLarge || !file.content)) {
        // Too big to download, so it cannot be checked: not sent.
        tooBig++;
        log(`not sent (too large to check): ${file.sourceUrl}`);
        continue;
      }
      const verdict = await checkModesty(file);
      if (verdict.allowed) kept.push(file);
      else {
        blocked++;
        log(`blocked ${file.filename} from ${links[i]}: ${verdict.reason}`);
      }
    }
    r.value = kept;
    if (kept.length) consume(who.key);
    recordStats({ site: detectSite(links[i]).key, files: kept, blocked: blocked - blockedBefore });
  }
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      failures.push(`${links[i]}\n   ← ${r.reason?.message || r.reason}`);
      log(`link failed: ${links[i]} | ${r.reason?.message || r.reason}${r.reason?.diagnostics ? ` | ${r.reason.diagnostics}` : ''}`);
      // A picture of the page as the bot saw it explains most failures (blocked, login, consent...).
      if (config.debugScreenshots && config.moderation === 'off' && r.reason?.screenshot) {
        screenshots.push({ filename: `what-the-bot-saw-${i + 1}.png`, content: r.reason.screenshot, contentType: 'image/png' });
      }
      return;
    }
    for (const file of r.value) {
      if (file.tooLarge || totalBytes + file.content.length > config.maxTotalBytes) {
        // Files read from inside a page have no address to link to.
        if (/^https?:/.test(file.sourceUrl)) downloadLinks.push(file.sourceUrl);
        else failures.push(`${links[i]}\n   ← קובץ גדול מדי למייל (${file.filename})`);
        continue;
      }
      totalBytes += file.content.length;
      let name = file.filename;
      for (let n = 2; attachments.some((a) => a.filename === name); n++) name = `${n}_${file.filename}`;
      attachments.push({ filename: name, content: file.content, contentType: file.contentType });
      if (/^https?:/.test(file.sourceUrl)) attachedFrom.push(file.sourceUrl);
    }
  });

  let text = `${hello(sender)}\n\n`;
  if (attachments.length === 1) text += 'מצורף הקובץ מהקישור ששלחת.\n';
  if (attachments.length > 1) text += `מצורפים ${attachments.length} קבצים מהקישורים ששלחת.\n`;
  if (downloadLinks.length) {
    text += `\nקבצים שגדולים מדי לצירוף למייל, אפשר להוריד אותם כאן:\n${downloadLinks.map((u) => `• ${u}`).join('\n')}\n`;
  }
  if (blocked) {
    text += `\n${blocked === 1 ? 'קובץ אחד לא נשלח' : `${blocked} קבצים לא נשלחו`} כי לא עבר${blocked === 1 ? '' : 'ו'} את סינון הצניעות.\n`;
  }
  if (tooBig) {
    text += `\n${tooBig === 1 ? 'קובץ אחד גדול מדי' : `${tooBig} קבצים גדולים מדי`} לשליחה, ולכן לא נשלח${tooBig === 1 ? '' : 'ו'}.\n`;
  }
  if (!attachments.length && !downloadLinks.length && !blocked && !tooBig) {
    text += 'לא הצלחתי להוריד תמונה או סרטון מהקישורים ששלחת.\n';
  }
  if (overQuota) text += `\n${quotaText(overQuota, who)}\n`;
  if (failures.length) text += `\nקישורים שלא הצליחו:\n${failures.map((f) => `• ${f}`).join('\n')}\n`;
  if (screenshots.length) text += '\nמצורף צילום מסך של הדף כפי שהבוט ראה אותו.\n';

  if (membership.note && (attachments.length || downloadLinks.length)) {
    // After the last free download, or the last image of the month: the PayPal links right away.
    const links = membership.payNow ? await paymentText(sender, membership.payNow) : null;
    text += `\n${membership.note}\n${membership.payNow ? `\n${links || paymentSummary()}\n` : ''}`;
  }
  const referrer = (attachments.length || downloadLinks.length)
    ? recordUse(sender, membership.why === 'trial' ? 1 : attachments.length + downloadLinks.length)
    : null;
  if (referrer) {
    const friend = mail.from?.value?.[0]?.name || sender;
    send({ to: referrer, subject: `🎁 נוספו לך ${REFERRAL_GIFT} הורדות במתנה`, attachments: [],
      text: `${hello(referrer)}\n\n✓ ${friend} הצטרפה בזכותכם!\nנוספו לכם ${REFERRAL_GIFT} הורדות במתנה. תודה שהבאתם חברה.\n\nרוצים עוד? הזמינו חברה נוספת: שלחו לה את הקוד האישי שלכם: ${refCode(referrer)}` })
      .catch((err) => log('referral notice failed:', err.message));
  }
  text = text.replace(/\n{3,}/g, '\n\n');
  const subject = mail.subject ? (/^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject}`) : 'הקובץ שלך';
  const reply = {
    to: replyTo,
    subject,
    text,
    attachments: [...attachments, ...screenshots],
    inReplyTo: mail.messageId,
    references: [...(mail.references ? [].concat(mail.references) : []), mail.messageId].filter(Boolean),
  };
  const megabytes = (reply.attachments.reduce((n, a) => n + a.content.length, 0) / 1024 / 1024).toFixed(1);
  const started = Date.now();
  try {
    await send(reply);
  } catch (err) {
    log(`sending to ${sender} failed after ${((Date.now() - started) / 1000).toFixed(0)}s (${megabytes}MB): ${err.message}`);
    if (!attachments.length || !attachedFrom.length) throw err;
    // The files made the email too heavy to send: send the reply again with download links instead.
    await send({
      ...reply,
      attachments: [],
      text:
        (text.replace(/^מצורפ.*\n/m, '') +
        `\nהקבצים כבדים מדי לשליחה במייל, אפשר להוריד אותם כאן:\n${attachedFrom.map((u) => `• ${u}`).join('\n')}\n`)
          .replace(/\n{3,}/g, '\n\n'),
    });
    log(`replied to ${sender} with ${attachedFrom.length} download link(s) instead of attachments`);
    return;
  }
  log(
    `replied to ${sender}: ${attachments.length} attached, ${downloadLinks.length} as link, ${failures.length} failed ` +
      `(${megabytes}MB, sent in ${((Date.now() - started) / 1000).toFixed(1)}s)`,
  );
}

function quotaText(skipped, who) {
  const site = process.env.PUBLIC_URL;
  let text = `${skipped === 1 ? 'קישור אחד לא טופל' : `${skipped} קישורים לא טופלו`} כי נגמרו ${PRICING.freePerDay} ההורדות החינמיות של היום. ` +
    `מחר יהיו שוב ${PRICING.freePerDay}.`;
  if (site) {
    text += `\nאפשר להוסיף ${PRICING.packSize} הורדות ב-${PRICING.packPrice} ₪ באתר: ${site}`;
    if (!who.account) text += '\n(באתר מחברים את המייל הזה למספר הטלפון, וההורדות שנקנו עובדות גם כאן.)';
  }
  return text;
}

const ACTIVATION_TEXT =
  `נגמרו ${PRICING.emailTrial} ההורדות לניסיון של כתובת המייל הזו.\n` +
  `כדי להמשיך לקבל ${PRICING.freePerDay} הורדות חינם כל יום, צריך לחבר מספר טלפון (פעם אחת בלבד):\n` +
  'השיבו למייל הזה עם מספר הטלפון שלכם (גם טלפון כשר או קו נייח), ותקבלו שיחה עם קוד של 6 ספרות.';

/** Email-only phone linking. Returns { text, log, done } for a reply, or null when there is nothing to answer. */
async function activationStep(sender, fresh) {
  const state = activationOf(sender);
  const phoneText = /(?:\+?972|0)[\d\s-]{8,13}\d/.exec(fresh)?.[0];
  const phone = phoneText && normalizePhone(phoneText);
  if (phone) {
    const r = await startVerification(phone, 'call', `e:${sender}`).catch((err) => ({ error: err.message }));
    if (r.error) return { text: `לא הצלחתי להתקשר: ${r.error}`, log: r.error };
    setActivation(sender, { phone });
    return { text: `מתקשרים עכשיו ל-${maskPhone(phone)} 📞\nהשיבו למייל הזה עם הקוד (6 ספרות) שיוקרא בשיחה.`, log: 'calling' };
  }
  const code = /(?<!\d)\d{6}(?!\d)/.exec(fresh)?.[0];
  if (state.phone && code) {
    const r = await checkVerification(state.phone, code, `e:${sender}`).catch((err) => ({ error: err.message }));
    if (r.error) return { text: `${r.error}. נסו שוב, או שלחו שוב את מספר הטלפון כדי לקבל שיחה חדשה.`, log: r.error };
    signOut(r.token); // email does not need a website session
    const linked = linkEmail(r.phone, sender);
    if (linked.error) return { text: linked.error, log: linked.error };
    setActivation(sender, null);
    return {
      text: `✓ המייל מחובר למספר ${maskPhone(r.phone)}.\nעכשיו יש ${PRICING.freePerDay} הורדות חינם כל יום. שלחו שוב את הקישור.`,
      log: 'linked',
      done: true,
    };
  }
  return { text: ACTIVATION_TEXT, log: 'asked again' };
}

/** The reply to someone who has to pay: PayPal links made for this address (at most every few minutes). */
async function replyWithPayment(mail, replyTo, sender) {
  const membership = access(sender);
  log(`not a subscriber: ${sender}`);
  // Its own timer: a "no link" notice a moment earlier must not hold back the payment links.
  if (!noticeAllowed(`pay:${sender}`, 10)) return;
  const links = await paymentText(sender, membership.needs);
  await send(plainReply(mail, replyTo, links ? `${membership.head}\n\n${links}` : membership.text));
}

/** The owner's "קישור" command: emails the customer fresh PayPal links. */
async function sendPaymentLinks(email) {
  const membership = access(email);
  if (membership.blocked) return `${email} חסום, לא נשלח.`;
  const needs = membership.needs || 'extra';
  const links = await paymentText(email, needs);
  if (!links) return `⚠ ${email}: PayPal לא מחובר או שיצירת הקישור נכשלה (ראו ביומן).`;
  const head = membership.head || (needs === 'extra'
    ? 'אפשר לקנות עוד תמונות לחודש הזה, בתשלום חד-פעמי ב-PayPal:'
    : 'בחרו חבילה ולחצו על הקישור לתשלום ב-PayPal:');
  await sendReply({ to: email, subject: 'קישורים לתשלום', text: `${hello(email)}\n\n${head}\n\n${links}\n`, attachments: [] });
  log(`payment links sent to ${email} (${needs})`);
  return `✓ נשלחו קישורי תשלום ל-${email} (${needs === 'extra' ? 'תמונות נוספות' : 'מנוי'})`;
}

function plainReply(mail, to, body) {
  return {
    to,
    subject: mail.subject ? (/^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject}`) : 'הקובץ שלך',
    text: `${hello(to)}\n\n${body}\n`,
    attachments: [],
    inReplyTo: mail.messageId,
    references: [...(mail.references ? [].concat(mail.references) : []), mail.messageId].filter(Boolean),
  };
}

// ---- mailbox watching ----

let client;
let checking = false;
let checkAgain = false;

// Gmail allows a limited number of emails a day (about 100 through Apps Script). When that runs out, emails
// stay unread in the inbox and are answered once sending works again, instead of being lost.
const QUOTA_ERROR = /too many times|limit exceeded|quota/i;
// The server could not reach Gmail at all (a network problem): also keep the email and try again soon.
const NETWORK_ERROR = /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|aborted due to timeout/i;
const NETWORK_RETRY_MS = Number(process.env.SEND_NETWORK_RETRY_SECONDS || 300) * 1000;
const QUOTA_RETRY_MS = Number(process.env.SEND_QUOTA_RETRY_MINUTES || 30) * 60 * 1000;
let sendingPausedUntil = 0;

async function putBack(uid, err, waitMs) {
  sendingPausedUntil = Date.now() + waitMs;
  log(`could not send (${err.message}); message ${uid} stays unread, next try at ${new Date(sendingPausedUntil).toISOString()}`);
  await client.messageFlagsRemove({ uid: String(uid) }, ['\\Seen'], { uid: true }).catch((e) => log('could not mark unread:', e.message));
}

/** Everyone who emailed the bot in the last `days` days, from the inbox itself. */
async function recentSenders(days) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const uids = (await client.search({ since }, { uid: true })) || [];
  const out = new Set();
  if (!uids.length) return out;
  for await (const m of client.fetch(uids.join(','), { envelope: true }, { uid: true })) {
    for (const a of [...(m.envelope?.from || []), ...(m.envelope?.replyTo || [])]) if (a.address) out.add(a.address.toLowerCase());
  }
  return out;
}

async function checkInbox() {
  if (Date.now() < sendingPausedUntil) return; // waiting for Gmail's daily limit to reset
  if (checking) {
    checkAgain = true;
    return;
  }
  checking = true;
  try {
    do {
      checkAgain = false;
      const uids = (await client.search({ seen: false }, { uid: true })) || [];
      for (const uid of uids) {
        // Mark as read first so a crash never makes us answer the same email twice.
        await client.messageFlagsAdd({ uid: String(uid) }, ['\\Seen'], { uid: true });
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
        handleMessage(msg.source).catch((err) => {
          if (QUOTA_ERROR.test(err.message)) return putBack(uid, err, QUOTA_RETRY_MS);
          if (err.whileSending && NETWORK_ERROR.test(err.message)) return putBack(uid, err, NETWORK_RETRY_MS);
          log(`error handling message ${uid}: ${err.message}`);
        });
        if (Date.now() < sendingPausedUntil) break;
      }
    } while (checkAgain);
  } catch (err) {
    log('error checking inbox:', err.message);
  } finally {
    checking = false;
  }
}

async function start() {
  client = new ImapFlow({
    ...config.imap,
    auth: { user: config.email, pass: config.password },
    logger: false,
    autoIdleDelay: 1000, // go back to IDLE (instant push of new mail) 1s after each command
  });
  client.on('exists', () => checkInbox()); // fires immediately when a new email arrives (IMAP IDLE)
  client.on('error', (err) => log('IMAP error:', err.message));

  log(`connecting to ${config.imap.host}:${config.imap.port} (IMAP)...`);
  await client.connect();
  await client.mailboxOpen('INBOX');
  log(`listening on ${config.email} (allowed domains: ${config.allowedDomains.join(', ')})`);
  await checkInbox();

  const poll = setInterval(() => checkInbox(), config.pollIntervalMs);
  await new Promise((resolve) => client.once('close', resolve));
  clearInterval(poll);
}

async function main() {
  // The website runs alongside the email bot (Railway passes PORT).
  if (process.env.WEB !== 'off') {
    await startWebServer().catch((err) => log('website failed to start:', err.message));
  } else await loadStore(); // the email quota is kept there too
  // When Gmail refuses (wrong password, or the account is temporarily locked), keep trying, slower and
  // slower, instead of giving up: the bot must come back by itself once Gmail lets it in again.
  let via = null;
  for (let attempt = 0; !via; attempt++) {
    log(`checking that replies can be sent (${config.sendScriptUrl ? 'Apps Script' : 'SMTP'})...`);
    via = await verifySending().catch((err) => {
      console.error('Sending check failed:', err.message);
      return null;
    });
    if (!via) await sleep(backoff(attempt), 'sending check');
  }
  log(`replies will be sent via ${via}`);
  startHealthChecks();
  startCampaign(send);
  startWinback(send);
  // New PayPal payments, renewals and cancellations, every few minutes.
  const confirm = (to, text) =>
    sendReply({ to, subject: 'התשלום התקבל ✓', text: `${hello(to)}\n\n${text}\n`, attachments: [] }).catch((err) => log('confirmation failed:', err.message));
  setInterval(() => checkPayments(confirm).catch((err) => log("PayPal check failed:", err.message)), Number(process.env.PAYPAL_CHECK_SECONDS || 180) * 1000);
  log(`modesty filter: ${moderationDescription()}`);
  await warmUpModeration().then(
    (status) => log(`modesty filter ${status}`),
    // Fails closed: until this is fixed, files that need this check are not sent.
    (err) => {
      log(`MODESTY FILTER PROBLEM - files will not be sent until it is fixed: ${err.message}`);
      alertOwner('modesty', 'סינון הצניעות לא עובד', `סינון הצניעות לא נטען, ולכן הבוט לא שולח קבצים.\nהשגיאה: ${err.message}\n\nמה לעשות: Reboot לשרת ב-Kamatera. אם זה לא עוזר, לשלוח את ההודעה הזו ל-Claude.`);
    },
  );
  // Reconnect when Gmail drops the connection: quickly the first time, then slower and slower while it keeps
  // failing (many logins in a row look like an attack and make Gmail lock the account for longer).
  let failures = 0;
  for (;;) {
    const started = Date.now();
    try {
      await start();
      log('IMAP connection closed');
    } catch (err) {
      // imapflow says only "Command failed"; Gmail's own explanation (wrong password, log in on the web...)
      // is in responseText.
      const detail = [err.responseText, err.serverResponseCode, err.authenticationFailed && 'authentication failed']
        .filter(Boolean)
        .join(' | ');
      log('IMAP connection failed:', err.message, detail ? `(${detail})` : '');
      // Still failing after a while: tell the owner (the email goes out over SMTP, which may still work).
      if (failures >= 4) {
        alertOwner('imap', 'הבוט לא מצליח להתחבר לתיבת המייל',
          `הבוט מנסה להתחבר ל-Gmail ונכשל כבר כמה פעמים ברציפות, ולכן הוא לא רואה מיילים חדשים.\nהשגיאה: ${err.message}${detail ? ` (${detail})` : ''}\n\n` +
          'הבוט ממשיך לנסות לבד. אם זה לא מסתדר תוך שעה:\n' +
          '1. להיכנס ל-Gmail של הבוט ולבדוק שאין הודעה על נעילה או על פעילות חשודה.\n' +
          '2. אם החשבון תקין, ייתכן שסיסמת האפליקציה בוטלה. צריך ליצור סיסמה חדשה ולשלוח אותה ל-Claude.\n\n' +
          'המיילים של הלקוחות לא הולכים לאיבוד: ברגע שהחיבור יחזור, הבוט יענה לכולם.');
      }
    }
    failures = Date.now() - started > 10 * 60 * 1000 ? 0 : failures + 1; // a long, healthy connection resets it
    await sleep(backoff(failures - 1), 'reconnecting');
  }
}

/** 5s, 10s, 20s ... up to 30 minutes. */
const backoff = (attempt) => Math.min(5000 * 2 ** Math.max(0, attempt), 30 * 60 * 1000);

function sleep(ms, what) {
  log(`${what} in ${Math.round(ms / 1000)}s`);
  return new Promise((r) => setTimeout(r, ms));
}

main();
