'use strict';
const express     = require('express');
const { getDb }   = require('../db');
const requireAuth = require('../middleware/requireAuth');
const mailer      = require('../lib/mailer');
const { buildEmail, isoWeekKey } = require('../lib/scheduler');
const { esc }     = require('../lib/digest');

const router   = express.Router();
const BASE_URL = process.env.BASE_URL || 'https://arvl.app';
const WEEK_RE  = /^\d{4}-W\d{2}$/;

// Records a listen (once per user/album/week). On the first listen of the week,
// emails the picker (unless they're listening to their own pick).
// Returns { album, count } or null if the album doesn't exist.
async function recordListen(db, userId, spotifyId, weekKey) {
  const album = await db.get('SELECT id, title, artist FROM albums WHERE spotify_id = ?', spotifyId);
  if (!album) return null;

  const existing = await db.get(
    'SELECT id FROM listens WHERE user_id = ? AND album_id = ? AND week_key = ?',
    userId, album.id, weekKey
  );
  if (!existing) {
    await db.run('INSERT INTO listens (user_id, album_id, week_key) VALUES (?, ?, ?)', userId, album.id, weekKey);
  }

  const { n } = await db.get(
    'SELECT COUNT(*) AS n FROM listens WHERE album_id = ? AND week_key = ?',
    album.id, weekKey
  );

  if (!existing && n === 1) {
    const picker = await db.get(
      `SELECT u.email
       FROM   recommendations r
       JOIN   users u ON u.id = r.user_id
       WHERE  r.album_id = ? AND r.week_key = ? AND r.user_id != ?`,
      album.id, weekKey, userId
    );
    if (picker) {
      mailer.sendMail({
        from:    `"ARVL" <${process.env.MAIL_FROM}>`,
        to:      picker.email,
        subject: `A member is listening to your pick`,
        text:    `Someone just put on ${album.title} by ${album.artist}. Your taste is spreading.\n\n→ ${BASE_URL}`,
        html:    buildEmail({
          eyebrow:  'Your pick',
          heading:  `Someone is listening.`,
          body:     `A member just put on <em>${esc(album.title)}</em> by ${esc(album.artist)}. Your taste is spreading.`,
          ctaLabel: 'Go to ARVL',
        }),
      }).catch(err => console.error('[listens] Email error:', err.message));
    }
  }

  return { album, count: n, already: !!existing };
}

// ── POST /listens/:spotifyId — "I'm listening" from the site ──
router.post('/:spotifyId', requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    const r  = await recordListen(db, req.session.userId, req.params.spotifyId, isoWeekKey());
    if (!r) return res.status(404).json({ error: 'Album not found.' });
    if (r.already) return res.json({ ok: true });
    res.json({ listening: true, count: r.count });
  } catch (err) {
    console.error('Listen toggle error:', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── "I'm listening" from the Friday digest email ──────────
// GET shows a tiny page that records the listen via a POST from the browser,
// so email security scanners that pre-fetch links don't create fake listens.
// The member is identified by their private unsubscribe token (no login needed).
const page = (title, inner) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — ARVL</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f0f0f;color:#f5f5f5;
       font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;padding:16px;box-sizing:border-box}
  .card{max-width:420px;width:100%;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:12px;padding:32px;text-align:center}
  h1{font-size:20px;margin:0 0 8px} p{color:#999;font-size:15px;line-height:1.5;margin:0 0 20px}
  a.btn,button{display:inline-block;background:#fff;color:#0f0f0f;border:0;border-radius:8px;padding:12px 22px;font-size:15px;
       font-weight:600;text-decoration:none;cursor:pointer;font-family:inherit;margin:4px}
  a.ghost{background:none;color:#f5f5f5;border:1px solid #2a2a2a}
</style></head><body><div class="card">${inner}</div></body></html>`;

async function findMember(db, token) {
  if (!token || typeof token !== 'string') return null;
  return db.get('SELECT id FROM users WHERE unsubscribe_token = ?', token);
}

router.get('/email/:spotifyId', async (req, res) => {
  const { spotifyId } = req.params;
  const t = typeof req.query.t === 'string' ? req.query.t : '';
  const w = WEEK_RE.test(req.query.w || '') ? req.query.w : '';
  try {
    const db     = await getDb();
    const member = await findMember(db, t);
    const album  = await db.get('SELECT title, artist FROM albums WHERE spotify_id = ?', spotifyId);
    if (!member || !album) {
      return res.status(404).send(page('Link expired', `<h1>That link didn't work</h1><p>It may be out of date.</p><a class="btn" href="${BASE_URL}">Go to ARVL</a>`));
    }
    const spotify = spotifyId.startsWith('dz_')
      ? `https://open.spotify.com/search/${encodeURIComponent(`${album.title} ${album.artist}`)}`
      : `https://open.spotify.com/album/${encodeURIComponent(spotifyId)}`;
    res.set('Cache-Control', 'no-store');
    res.send(page('Listening', `
      <h1 id="h">Marking you as listening…</h1>
      <p><em>${esc(album.title)}</em> by ${esc(album.artist)}</p>
      <form id="f" method="POST" action="${req.baseUrl}/email/${encodeURIComponent(spotifyId)}">
        <input type="hidden" name="t" value="${esc(t)}"><input type="hidden" name="w" value="${esc(w)}">
        <noscript><button type="submit">I'm listening</button></noscript>
      </form>
      <a class="btn" href="${spotify}">▶ Open in Spotify</a>
      <a class="btn ghost" href="${BASE_URL}/album/${encodeURIComponent(spotifyId)}">See it on ARVL</a>
      <script>
        fetch(document.getElementById('f').action, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ t: ${JSON.stringify(t)}, w: ${JSON.stringify(w)} }) })
          .then(r => { document.getElementById('h').textContent = r.ok ? 'Got it. Enjoy the album.' : "That didn't work. Try again later."; })
          .catch(() => { document.getElementById('h').textContent = "That didn't work. Try again later."; });
      </script>`));
  } catch (err) {
    console.error('Email listen page error:', err.message);
    res.status(500).send(page('Error', `<h1>Something went wrong</h1><a class="btn" href="${BASE_URL}">Go to ARVL</a>`));
  }
});

router.post('/email/:spotifyId', express.urlencoded({ extended: false }), async (req, res) => {
  const { t, w } = req.body || {};
  const weekKey  = WEEK_RE.test(w || '') ? w : isoWeekKey();
  try {
    const db     = await getDb();
    const member = await findMember(db, t);
    if (!member) return res.status(404).json({ error: 'Link expired.' });
    const r = await recordListen(db, member.id, req.params.spotifyId, weekKey);
    if (!r) return res.status(404).json({ error: 'Album not found.' });
    if (req.is('application/json')) return res.json({ ok: true });
    res.send(page('Listening', `<h1>Got it. Enjoy the album.</h1><a class="btn" href="${BASE_URL}/album/${encodeURIComponent(req.params.spotifyId)}">See it on ARVL</a>`));
  } catch (err) {
    console.error('Email listen error:', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

module.exports = router;
