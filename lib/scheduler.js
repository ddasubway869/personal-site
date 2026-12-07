'use strict';
const cron      = require('node-cron');
const mailer    = require('./mailer');
const { getDb } = require('../db');

// Returns the ISO week key, e.g. "2026-W10"
function isoWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo    = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

// Returns just the week number, e.g. 10
function weekNumber(key) {
  return parseInt(key.split('-W')[1], 10);
}

// Returns Unix timestamp (seconds) for Monday 00:00 UTC of the current ISO week
function weekStartUnix(date = new Date()) {
  const day = date.getUTCDay(); // 0=Sun … 6=Sat
  const daysSinceMonday = (day + 6) % 7;
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - daysSinceMonday));
  return Math.floor(monday.getTime() / 1000);
}

const BASE_URL = process.env.BASE_URL || 'https://arvl.app';

// ── HTML email builder ────────────────────────────────────

function buildEmail({ eyebrow, heading, body, ctaLabel, ctaUrl = BASE_URL, extraHtml = '', theme = 'dark', unsubscribeUrl = null }) {
  const t = theme === 'light'
    ? { bg: '#f5f5f5', card: '#ffffff', border: '#e0e0e0', title: '#111111', muted: '#888888', body: '#555555', btn: '#111111', btnText: '#ffffff', footer: '#aaaaaa' }
    : { bg: '#0f0f0f', card: '#1a1a1a', border: '#2a2a2a', title: '#ffffff', muted: '#666666', body: '#999999', btn: '#ffffff', btnText: '#0f0f0f', footer: '#333333' };

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
</head>
<body style="margin:0;padding:0;background:${t.bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:${t.bg};padding:48px 16px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">

          <tr>
            <td style="padding-bottom:32px;text-align:center;">
              <span style="font-size:22px;font-weight:700;letter-spacing:-.5px;color:${t.title};">ARVL</span>
            </td>
          </tr>

          <tr>
            <td style="background:${t.card};border:1px solid ${t.border};border-radius:12px;padding:40px 36px;">
              <p style="margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:${t.muted};">${eyebrow}</p>
              <h1 style="margin:0 0 16px;font-size:24px;font-weight:700;color:${t.title};line-height:1.3;">${heading}</h1>
              <p style="margin:0 0 32px;font-size:15px;line-height:1.65;color:${t.body};">${body}</p>
              ${extraHtml}

              <table cellpadding="0" cellspacing="0">
                <tr>
                  <td style="background:${t.btn};border-radius:8px;">
                    <a href="${ctaUrl}"
                       style="display:inline-block;padding:14px 28px;font-size:15px;font-weight:600;color:${t.btnText};text-decoration:none;border-radius:8px;">
                      ${ctaLabel}
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td style="padding-top:24px;text-align:center;">
              <p style="margin:0;font-size:12px;color:${t.footer};">© 2026 ARVL</p>
              <p style="margin:4px 0 0;font-size:11px;color:${t.footer};">You're receiving this because you're a member of ARVL${unsubscribeUrl ? ` · <a href="${unsubscribeUrl}" style="color:${t.footer};text-decoration:underline;">Unsubscribe</a>` : ''}</p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ── Email senders ─────────────────────────────────────────

async function sendWeeklyOpener() {
  const db      = await getDb();
  const weekKey = isoWeekKey();
  const weekNum = weekNumber(weekKey);
  const weekStart = weekStartUnix();
  const members = await db.all(
    `SELECT username, email, unsubscribe_token FROM users WHERE verified = 1 AND email_opt_out = 0 AND created_at < ?`,
    weekStart
  );

  console.log(`[scheduler] Sending weekly opener for ${weekKey} to ${members.length} members`);

  for (const member of members) {
    // Skip if already sent this week (guards against multiple instances firing)
    const alreadySent = await db.get(
      `SELECT 1 FROM email_logs WHERE type = 'opener' AND recipient = ? AND sent_at >= ?`,
      member.email, weekStart
    );
    if (alreadySent) { console.log(`[scheduler] Opener already sent to ${member.email}, skipping`); continue; }

    // Atomically claim this send. If another app process already claimed it
    // (e.g. two instances firing at once), skip.
    const claim = await db.run(
      `INSERT OR IGNORE INTO email_claims (type, week_key, recipient) VALUES ('opener', ?, ?)`,
      weekKey, member.email
    );
    if (claim.changes === 0) continue;

    // Re-check right before sending: the account may have been deleted or
    // opted out since the list was loaded.
    const stillEligible = await db.get(
      'SELECT 1 FROM users WHERE email = ? AND email_opt_out = 0', member.email
    );
    if (!stillEligible) continue;

    const name = member.username || member.email.split('@')[0];
    const unsubscribeUrl = member.unsubscribe_token ? `${BASE_URL}/auth/unsubscribe?token=${member.unsubscribe_token}` : null;
    try {
      await mailer.sendMail({
        from:    `"ARVL" <${process.env.MAIL_FROM}>`,
        to:      member.email,
        subject: 'A new week is open.',
        text:    `Hey ${name},\n\nWeek ${weekNum} is here. What are you listening to?\n\nWhat are you listening to this week, ${name}? Submit your pick and see what the community is into.\n\nThank you for being part of this. On behalf of the ARVL team, we appreciate every single one of you who shows up each week.\n\n→ ${BASE_URL}\n${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ''}`,
        html:    buildEmail({
          eyebrow:  'Weekly pick',
          heading:  `Week ${weekNum} is open.`,
          body:     `What are you listening to this week, ${name}? Submit your pick and see what the community is into.<br><br>Thank you for being part of this. On behalf of the ARVL team, we appreciate every single one of you who shows up each week.`,
          ctaLabel: 'Submit your pick',
          unsubscribeUrl,
        }),
      });
      await db.run(`INSERT INTO email_logs (type, recipient, status) VALUES (?, ?, ?)`, ['opener', member.email, 'sent']);
    } catch (err) {
      console.error(`[scheduler] Failed to email ${member.email}:`, err.message);
      await db.run(`INSERT INTO email_logs (type, recipient, status) VALUES (?, ?, ?)`, ['opener', member.email, 'failed']).catch(() => {});
    }
  }

  console.log(`[scheduler] Weekly opener done`);
}

async function sendNudge() {
  const db      = await getDb();
  const weekKey = isoWeekKey();
  const weekNum = weekNumber(weekKey);

  const weekStart = weekStartUnix();
  const members = await db.all(
    `SELECT u.username, u.email, u.unsubscribe_token
     FROM   users u
     WHERE  u.verified = 1
     AND    u.email_opt_out = 0
     AND    u.created_at < ?
     AND    u.id NOT IN (
       SELECT r.user_id FROM recommendations r WHERE r.week_key = ?
     )`,
    weekStart, weekKey
  );

  console.log(`[scheduler] Sending nudge for ${weekKey} to ${members.length} members who haven't picked`);

  for (const member of members) {
    // Skip if already sent this week (guards against multiple instances firing)
    const alreadySent = await db.get(
      `SELECT 1 FROM email_logs WHERE type = 'nudge' AND recipient = ? AND sent_at >= ?`,
      member.email, weekStart
    );
    if (alreadySent) { console.log(`[scheduler] Nudge already sent to ${member.email}, skipping`); continue; }

    // Atomically claim this send. If another app process already claimed it
    // (e.g. two instances firing at once), skip.
    const claim = await db.run(
      `INSERT OR IGNORE INTO email_claims (type, week_key, recipient) VALUES ('nudge', ?, ?)`,
      weekKey, member.email
    );
    if (claim.changes === 0) continue;

    // Re-check right before sending: the account may have been deleted or
    // opted out since the list was loaded.
    const stillEligible = await db.get(
      'SELECT 1 FROM users WHERE email = ? AND email_opt_out = 0', member.email
    );
    if (!stillEligible) continue;

    const name = member.username || member.email.split('@')[0];
    const unsubscribeUrl = member.unsubscribe_token ? `${BASE_URL}/auth/unsubscribe?token=${member.unsubscribe_token}` : null;
    try {
      await mailer.sendMail({
        from:    `"ARVL" <${process.env.MAIL_FROM}>`,
        to:      member.email,
        subject: "You haven't picked yet",
        text:    `Hey ${name},\n\nWeek ${weekNum} is still open. What's been on repeat?\n\n→ ${BASE_URL}\n${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ''}`,
        html:    buildEmail({
          eyebrow:  'Reminder',
          heading:  "The week's still open.",
          body:     `Hey ${name}, you haven't submitted your pick for Week ${weekNum} yet. What's been on repeat? And if you need some inspiration, check out what the community is already recommending this week.`,
          ctaLabel: 'Submit your pick',
          unsubscribeUrl,
        }),
      });
      await db.run(`INSERT INTO email_logs (type, recipient, status) VALUES (?, ?, ?)`, ['nudge', member.email, 'sent']);
    } catch (err) {
      console.error(`[scheduler] Failed to email ${member.email}:`, err.message);
      await db.run(`INSERT INTO email_logs (type, recipient, status) VALUES (?, ?, ?)`, ['nudge', member.email, 'failed']).catch(() => {});
    }
  }

  console.log(`[scheduler] Nudge done`);
}

// ── Friday digest ─────────────────────────────────────────
// Sends this week's picks to every verified, opted-in member. Skipped when the
// week has fewer than DIGEST_MIN_PICKS picks.
const DIGEST_MIN_PICKS = 2;

async function getWeekPicks(db, weekKey) {
  return db.all(
    `SELECT al.title, al.artist, al.cover_url AS coverUrl, al.spotify_id AS spotifyId,
            r.note, COALESCE(u.username, SUBSTR(u.email, 1, INSTR(u.email, '@') - 1)) AS username
     FROM   recommendations r
     JOIN   albums al ON al.id = r.album_id
     JOIN   users  u  ON u.id  = r.user_id
     WHERE  r.week_key = ?
     ORDER  BY r.created_at`,
    weekKey
  );
}

async function sendDigest() {
  const { buildDigestEmail } = require('./digest');
  const db      = await getDb();
  const weekKey = isoWeekKey();
  const picks   = await getWeekPicks(db, weekKey);

  if (picks.length < DIGEST_MIN_PICKS) {
    console.log(`[scheduler] Digest skipped for ${weekKey}: only ${picks.length} pick(s)`);
    return { skipped: true, picks: picks.length };
  }

  const members = await db.all(
    `SELECT username, email, unsubscribe_token FROM users WHERE verified = 1 AND email_opt_out = 0`
  );
  console.log(`[scheduler] Sending digest for ${weekKey} (${picks.length} picks) to ${members.length} members`);

  let sent = 0;
  for (const member of members) {
    // Re-check right before sending: the account may have been deleted or opted out.
    const stillEligible = await db.get('SELECT 1 FROM users WHERE email = ? AND email_opt_out = 0', member.email);
    if (!stillEligible) continue;

    // Atomically claim this send so overlapping app processes can't double-send.
    const claim = await db.run(
      `INSERT OR IGNORE INTO email_claims (type, week_key, recipient) VALUES ('digest', ?, ?)`,
      weekKey, member.email
    );
    if (claim.changes === 0) continue;

    const name = member.username || member.email.split('@')[0];
    const unsubscribeUrl = member.unsubscribe_token ? `${BASE_URL}/auth/unsubscribe?token=${member.unsubscribe_token}` : null;
    const { subject, text, html } = buildDigestEmail({
      name, weekKey, picks, listenToken: member.unsubscribe_token, unsubscribeUrl,
    });
    try {
      await mailer.sendMail({ from: `"ARVL" <${process.env.MAIL_FROM}>`, to: member.email, subject, text, html });
      await db.run(`INSERT INTO email_logs (type, recipient, status) VALUES (?, ?, ?)`, ['digest', member.email, 'sent']);
      sent++;
    } catch (err) {
      console.error(`[scheduler] Failed to email ${member.email}:`, err.message);
      await db.run(`INSERT INTO email_logs (type, recipient, status) VALUES (?, ?, ?)`, ['digest', member.email, 'failed']).catch(() => {});
    }
    await new Promise(r => setTimeout(r, 200));
  }

  console.log(`[scheduler] Digest done (${sent} sent)`);
  return { skipped: false, picks: picks.length, sent };
}

// ── Schedule ──────────────────────────────────────────────
// Monday 00:00 UTC — new week opener (fires exactly when ISO week flips)
// Friday 10:00 US Eastern — digest of this week's picks (replaced the Wednesday nudge)

function start() {
  cron.schedule('0 0 * * 1', () => {
    console.log('[scheduler] Running weekly opener...');
    sendWeeklyOpener().catch(err => console.error('[scheduler] Opener error:', err.message));
  }, { timezone: 'UTC' });

  cron.schedule('0 10 * * 5', () => {
    console.log('[scheduler] Running Friday digest...');
    sendDigest().catch(err => console.error('[scheduler] Digest error:', err.message));
  }, { timezone: 'America/New_York' });

  console.log('[scheduler] Emails scheduled (Monday 00:00 UTC opener, Friday 10:00 America/New_York digest)');
}

module.exports = { start, sendWeeklyOpener, sendNudge, sendDigest, getWeekPicks, buildEmail, weekNumber, isoWeekKey };
