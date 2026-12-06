// Watchdog for the email bot, running on Google's servers inside the bot's own Gmail account.
// It works even when the bot's server is completely down (an unpaid bill, a crash):
//   - emails that wait more than 15 minutes without an answer mean the bot is not working;
//   - then the owner gets one urgent email (again every 3 hours while it lasts), and
//   - every waiting person gets one short reply: there is a delay, the request is saved, no need to resend.
// The waiting emails stay unread, so the bot answers all of them by itself once it is back.
//
// Setup (once): log in to the BOT's Gmail account, open https://script.google.com, "New project",
// replace everything with this file, save, choose the function "setup" at the top and press Run,
// then allow the permissions it asks for. That's all.

const OWNER = 'm0534198438@gmail.com';
const LATE_MINUTES = 15;
const OWNER_EVERY_HOURS = 3;
const MAX_REPLIES_PER_RUN = 20; // Gmail allows Apps Script about 100 emails a day
const DONE_LABEL = 'watchdog-delay-sent';

const DELAY_TEXT =
  'שלום,\n\n' +
  'יש עיכוב זמני בשירות. הבקשה שלכם נשמרה, ותיענה אוטומטית ברגע שהשירות יחזור לפעול.\n' +
  'אין צורך לשלוח אותה שוב.\n\n' +
  'סליחה על העיכוב.';

/** Run once by hand: checks now and then every 10 minutes. */
function setup() {
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('check').timeBased().everyMinutes(10).create();
  check();
}

function check() {
  const props = PropertiesService.getScriptProperties();
  const label = GmailApp.getUserLabelByName(DONE_LABEL) || GmailApp.createLabel(DONE_LABEL);
  const now = Date.now();
  const late = [];
  for (const thread of GmailApp.search('in:inbox is:unread newer_than:3d -category:promotions -category:social', 0, 100)) {
    for (const m of thread.getMessages()) {
      if (!m.isUnread() || m.isInTrash()) continue;
      if (now - m.getDate().getTime() < LATE_MINUTES * 60 * 1000) continue;
      if (m.getHeader('List-Unsubscribe') || m.getHeader('List-Id')) continue; // newsletters: the bot skips them
      if (/no-?reply|mailer-daemon|postmaster/i.test(m.getFrom())) continue;
      late.push({ thread, m });
    }
  }

  if (!late.length) {
    if (props.getProperty('downSince')) {
      props.deleteProperty('downSince');
      props.deleteProperty('ownerToldAt');
      MailApp.sendEmail(OWNER, '✓ הבוט חזר לעבוד', 'שלום,\n\nהבוט חזר לענות למיילים, ואין יותר מיילים שמחכים לתשובה.\n\n(הודעה אוטומטית)');
    }
    return;
  }

  if (!props.getProperty('downSince')) props.setProperty('downSince', String(now));
  const told = Number(props.getProperty('ownerToldAt') || 0);
  if (now - told > OWNER_EVERY_HOURS * 60 * 60 * 1000) {
    props.setProperty('ownerToldAt', String(now));
    const since = new Date(Number(props.getProperty('downSince')));
    MailApp.sendEmail(OWNER, `🚨 דחוף: הבוט לא עונה (${late.length} מיילים מחכים)`,
      'שלום,\n\n' +
      `יש ${late.length} מיילים שמחכים לתשובה יותר מ-${LATE_MINUTES} דקות, כלומר הבוט לא עובד (שמתי לב לזה ב-${since.toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' })}).\n` +
      'כל מי שמחכה קיבל הודעה שיש עיכוב, והבקשות שלהם יענו אוטומטית כשהבוט יחזור.\n\n' +
      'מה לבדוק, לפי הסדר:\n' +
      '1. Kamatera: שהשרת boti דולק ושיש יתרה בחשבון (Billing). אם הוא כבוי, להדליק.\n' +
      '2. אם הוא דולק: Actions ואז Reboot, ולחכות 3 דקות.\n' +
      '3. אם זה לא עזר: להיכנס ל-Gmail של הבוט ולבדוק שאין הודעה על נעילה.\n' +
      '4. אם עדיין לא עובד: לשלוח את ההודעה הזו ל-Claude.\n\n' +
      'כשהבוט יחזור, תגיע הודעה "הבוט חזר לעבוד".\n\n(הודעה אוטומטית)');
  }

  // One delay notice per waiting conversation, then the email is left unread for the bot.
  let replies = 0;
  for (const { thread, m } of late) {
    if (replies >= MAX_REPLIES_PER_RUN) break;
    if (thread.getLabels().some((l) => l.getName() === DONE_LABEL)) continue;
    m.reply(DELAY_TEXT);
    thread.addLabel(label);
    m.markUnread();
    replies++;
  }
}
