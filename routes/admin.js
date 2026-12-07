'use strict';
const express     = require('express');
const router      = express.Router();
const { getDb }   = require('../db');
const scheduler   = require('../lib/scheduler');
const deleteUser  = require('../lib/deleteUser');
const { buildClosingEmail } = require('../lib/closingEmail');

function requireSecret(req, res, next) {
  if (req.query.secret !== process.env.SESSION_SECRET) {
    return res.status(403).send('Forbidden');
  }
  next();
}

function requireAdmin(req, res, next) {
  if (req.session?.isAdmin) return next();
  if (req.query.secret === process.env.SESSION_SECRET) return next();
  return res.status(403).send('Forbidden');
}

router.get('/dashboard', requireAdmin, async (req, res) => {
  const db = await getDb();

  const [users, picks, feedback, emailLogs, communityPosts] = await Promise.all([
    db.all(`
      SELECT id, username, email, verified, is_admin, is_supporter, email_opt_out,
             datetime(created_at, 'unixepoch') AS joined
      FROM   users
      ORDER  BY created_at DESC
    `),
    db.all(`
      SELECT u.username, u.email,
             al.spotify_id AS spotifyId, al.title, al.artist, al.cover_url, al.genre,
             r.id AS rec_id, r.week_key, r.note,
             datetime(r.created_at, 'unixepoch') AS picked_at
      FROM   recommendations r
      JOIN   users  u  ON u.id  = r.user_id
      JOIN   albums al ON al.id = r.album_id
      ORDER  BY r.created_at DESC
    `),
    db.all(`
      SELECT COALESCE(u.username, u.email, 'anonymous') AS user,
             f.category, f.message,
             datetime(f.created_at, 'unixepoch') AS submitted_at
      FROM   feedback f
      LEFT JOIN users u ON u.id = f.user_id
      ORDER  BY f.created_at DESC
    `),
    db.all(`
      SELECT type, recipient, status,
             datetime(sent_at, 'unixepoch') AS sent_at
      FROM   email_logs
      ORDER  BY sent_at DESC
      LIMIT  200
    `),
    db.all(`
      SELECT p.id, p.body, p.category, p.pinned,
             datetime(p.created_at, 'unixepoch') AS posted_at,
             COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS username,
             (SELECT COUNT(*) FROM community_replies r WHERE r.post_id = p.id)    AS reply_count,
             (SELECT COUNT(*) FROM community_post_likes l WHERE l.post_id = p.id) AS like_count
      FROM   community_posts p JOIN users u ON u.id = p.user_id
      ORDER  BY p.pinned DESC, p.created_at DESC
      LIMIT  200
    `),
  ]);

  const picksByWeek = await db.all(`
    SELECT week_key, COUNT(DISTINCT user_id) AS pickers, COUNT(*) AS total_picks
    FROM   recommendations
    GROUP  BY week_key
    ORDER  BY week_key DESC
    LIMIT  20
  `);

  const closingSent = (await db.get(
    `SELECT COUNT(DISTINCT recipient) AS n FROM email_logs WHERE type = 'closing' AND status = 'sent'`
  )).n;
  const closingRecipients = users.filter(u => u.verified).length;

  const secret = req.query.secret;
  const totalUsers      = users.length;
  const verifiedUsers   = users.filter(u => u.verified).length;
  const supporterCount  = users.filter(u => u.is_supporter).length;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>ARVL Admin</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --bg:      #000;
      --surface: #111;
      --border:  #222;
      --text:    #f5f5f5;
      --muted:   #666;
    }
    html.light {
      --bg:      #ffffff;
      --surface: #f5f5f5;
      --border:  #e0e0e0;
      --text:    #111111;
      --muted:   #888888;
    }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 14px;
      line-height: 1.5;
      padding: 2rem 1.5rem 4rem;
    }
    .header {
      display: flex;
      align-items: baseline;
      gap: 1rem;
      margin-bottom: 2.5rem;
      border-bottom: 1px solid var(--border);
      padding-bottom: 1.25rem;
    }
    .header h1 { font-size: 1.25rem; font-weight: 700; letter-spacing: -.03em; }
    .header span { font-size: .8rem; color: var(--muted); }
    .theme-btn {
      margin-left: auto;
      background: none;
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 6px;
      padding: .3rem .7rem;
      font-size: .75rem;
      cursor: pointer;
      font-family: inherit;
      transition: all .15s;
    }
    .theme-btn:hover { background: var(--surface); }
    .stats {
      display: flex;
      gap: 1.5rem;
      margin-bottom: 2.5rem;
    }
    .stat {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem 1.5rem;
    }
    .stat-value { font-size: 2rem; font-weight: 700; letter-spacing: -.04em; }
    .stat-label { font-size: .75rem; color: var(--muted); margin-top: .15rem; }
    section { margin-bottom: 3rem; }
    section h2 {
      font-size: .7rem;
      font-weight: 600;
      letter-spacing: .1em;
      text-transform: uppercase;
      color: var(--muted);
      margin-bottom: 1rem;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th {
      text-align: left;
      font-size: .7rem;
      font-weight: 600;
      letter-spacing: .07em;
      text-transform: uppercase;
      color: var(--muted);
      padding: .5rem .75rem;
      border-bottom: 1px solid var(--border);
    }
    td {
      padding: .65rem .75rem;
      border-bottom: 1px solid var(--border);
      color: var(--text);
      font-size: .85rem;
    }
    tr:last-child td { border-bottom: none; }
    tr:hover td { background: var(--surface); }
    .badge {
      display: inline-block;
      padding: .15rem .5rem;
      border-radius: 999px;
      font-size: .7rem;
      font-weight: 600;
    }
    .badge--verified  { background: #1a3a1a; color: #4caf50; }
    .badge--pending   { background: #2a2010; color: #ff9800; }
    .badge--sent      { background: #1a2a3a; color: #64b5f6; }
    .badge--failed    { background: #3a1a1a; color: #ef5350; }
    html.light .badge--verified { background: #e6f4ea; color: #2e7d32; }
    html.light .badge--pending  { background: #fff3e0; color: #e65100; }
    html.light .badge--sent     { background: #e3f2fd; color: #1565c0; }
    html.light .badge--failed   { background: #fce4ec; color: #c62828; }
    .pick-card {
      display: flex;
      align-items: center;
      gap: .75rem;
    }
    .pick-cover {
      width: 36px;
      height: 36px;
      border-radius: 4px;
      object-fit: cover;
      background: var(--border);
      flex-shrink: 0;
    }
    .pick-title { font-weight: 600; font-size: .85rem; }
    .pick-artist { font-size: .75rem; color: var(--muted); }
    .note { font-size: .8rem; color: var(--muted); font-style: italic; max-width: 300px; }
    .week-tag {
      font-size: .7rem;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: .1rem .4rem;
    }
    .genre-edit-cell { display: flex; align-items: center; gap: .4rem; min-width: 160px; }
    .genre-current { font-size: .8rem; color: var(--muted); }
    .genre-edit-btn { background: none; border: none; color: var(--muted); cursor: pointer; font-size: .9rem; padding: 0 .2rem; opacity: .6; }
    .genre-edit-btn:hover { opacity: 1; color: var(--text); }
    .genre-edit-form { display: flex; align-items: center; gap: .3rem; }
    .genre-edit-input { background: var(--surface); border: 1px solid var(--border); color: var(--text); border-radius: 4px; padding: .2rem .4rem; font-size: .8rem; width: 180px; outline: none; }
    .genre-edit-input:focus { border-color: #555; }
    .genre-save-btn { background: #fff; color: #000; border: none; border-radius: 4px; padding: .2rem .5rem; font-size: .75rem; font-weight: 600; cursor: pointer; }
    .genre-save-btn:hover { background: #ddd; }
    .genre-cancel-btn { background: none; border: none; color: var(--muted); cursor: pointer; font-size: .85rem; }
    .category {
      font-size: .7rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: .05em;
      color: var(--muted);
    }
    .empty { color: var(--muted); font-size: .85rem; padding: 1rem .75rem; }
    .nav-tabs {
      display: flex;
      gap: .5rem;
      margin-bottom: 2rem;
    }
    .tab {
      padding: .4rem .9rem;
      border-radius: 6px;
      font-size: .8rem;
      font-weight: 500;
      cursor: pointer;
      background: none;
      border: 1px solid var(--border);
      color: var(--muted);
      font-family: inherit;
      transition: all .15s;
    }
    .tab.active, .tab:hover {
      background: var(--surface);
      color: var(--text);
      border-color: var(--text);
    }
    .panel { display: none; }
    .panel.active { display: block; }
  </style>
</head>
<body>
  <div class="header">
    <a href="/" style="margin-right:1rem;font-size:.8rem;color:var(--muted);text-decoration:none;border:1px solid var(--border);border-radius:6px;padding:.3rem .7rem;transition:all .15s;white-space:nowrap;" onmouseover="this.style.color='var(--text)'" onmouseout="this.style.color='var(--muted)'">← Back to ARVL</a>
    <h1>ARVL Admin</h1>
    <span>dashboard</span>
    <button class="theme-btn" onclick="toggleTheme()" id="theme-btn" style="margin-left:auto;">Light mode</button>
  </div>

  <section id="closing-panel" style="border:1px solid var(--border);border-radius:10px;padding:1.25rem 1.5rem;margin-bottom:2rem;">
    <h2 style="margin:0 0 .35rem;">Closing announcement</h2>
    <p style="color:var(--muted);font-size:.8125rem;margin-bottom:1rem;">
      "ARVL is closing on December 31". Sent to <strong id="closing-sent">${closingSent}</strong>
      of ${closingRecipients} verified members so far. Nobody gets it twice.
    </p>
    <div style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;">
      <button id="closing-test-btn" style="background:none;border:1px solid var(--border);border-radius:6px;padding:.4rem .8rem;font-size:.8rem;cursor:pointer;color:var(--text);font-family:inherit;">Send test to me</button>
      <button id="closing-all-btn" style="background:none;border:1px solid #ef5350;border-radius:6px;padding:.4rem .8rem;font-size:.8rem;cursor:pointer;color:#ef5350;font-family:inherit;">Send to all members…</button>
      <span id="closing-status" style="font-size:.8rem;color:var(--muted);"></span>
    </div>
  </section>

  <div class="stats">
    <div class="stat">
      <div class="stat-value">${totalUsers}</div>
      <div class="stat-label">Total members</div>
    </div>
    <div class="stat">
      <div class="stat-value">${verifiedUsers}</div>
      <div class="stat-label">Verified</div>
    </div>
    <div class="stat">
      <div class="stat-value">${picks.length}</div>
      <div class="stat-label">Total picks</div>
    </div>
    <div class="stat">
      <div class="stat-value">${supporterCount}</div>
      <div class="stat-label">Supporters</div>
    </div>
    <div class="stat">
      <div class="stat-value">${feedback.length}</div>
      <div class="stat-label">Feedback submissions</div>
    </div>
    <div class="stat">
      <div class="stat-value">${communityPosts.length}</div>
      <div class="stat-label">Community posts</div>
    </div>
  </div>

  <div style="margin:1.5rem 0 2rem">
    <h3 style="font-size:.875rem;font-weight:600;margin-bottom:.75rem;">Picks by week</h3>
    <table style="width:100%;border-collapse:collapse;font-size:.8rem;">
      <thead>
        <tr style="text-align:left;border-bottom:1px solid var(--border,#333)">
          <th style="padding:.4rem .75rem .4rem 0">Week</th>
          <th style="padding:.4rem .75rem">Members picked</th>
          <th style="padding:.4rem 0">Total picks</th>
        </tr>
      </thead>
      <tbody>
        ${picksByWeek.map(w => `
        <tr style="border-bottom:1px solid var(--border,#222)">
          <td style="padding:.4rem .75rem .4rem 0">${w.week_key}</td>
          <td style="padding:.4rem .75rem">${w.pickers}</td>
          <td style="padding:.4rem 0">${w.total_picks}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </div>

  <div class="nav-tabs">
    <button class="tab active" onclick="showTab('members')">Members</button>
    <button class="tab" onclick="showTab('picks')">Picks</button>
    <button class="tab" onclick="showTab('community')">Community</button>
    <button class="tab" onclick="showTab('feedback')">Feedback</button>
    <button class="tab" onclick="showTab('emails')">Emails</button>
  </div>

  <!-- Members -->
  <div class="panel active" id="panel-members">
    <section>
      <h2>Members</h2>
      ${users.length === 0 ? '<p class="empty">No members yet.</p>' : `
      <input
        id="member-search"
        type="search"
        placeholder="Search by username or email…"
        style="width:100%;max-width:320px;padding:.45rem .75rem;margin-bottom:1rem;border:1px solid var(--border);border-radius:6px;background:var(--surface);color:var(--text);font-size:.8125rem;outline:none;box-sizing:border-box;"
        oninput="filterMembers(this.value)"
      />
      <table id="members-table">
        <thead>
          <tr>
            <th>Username</th>
            <th>Email</th>
            <th>Status</th>
            <th>Role</th>
            <th>Supporter</th>
            <th>Emails</th>
            <th>Joined</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${users.map(u => `
          <tr id="user-row-${u.id}" data-search="${esc((u.username || '') + ' ' + u.email).toLowerCase()}">
            <td>${u.username ? `<a href="/u/${esc(u.username)}" style="font-weight:600;text-decoration:none;color:var(--text);" target="_blank">${esc(u.username)}</a>` : '—'}</td>
            <td>${esc(u.email)}</td>
            <td><span class="badge ${u.verified ? 'badge--verified' : 'badge--pending'}">${u.verified ? 'Verified' : 'Pending'}</span></td>
            <td>
              <button
                class="admin-toggle-btn"
                data-user-id="${u.id}"
                data-is-admin="${u.is_admin ? '1' : '0'}"
                style="background:none;border:1px solid var(--border);border-radius:6px;padding:.2rem .6rem;font-size:.75rem;cursor:pointer;color:${u.is_admin ? '#4caf50' : 'var(--muted)'};font-family:inherit;transition:all .15s;"
              >${u.is_admin ? 'Admin' : 'Member'}</button>
            </td>
            <td>
              <button
                class="supporter-toggle-btn"
                data-user-id="${u.id}"
                data-is-supporter="${u.is_supporter ? '1' : '0'}"
                style="background:none;border:1px solid var(--border);border-radius:6px;padding:.2rem .6rem;font-size:.75rem;cursor:pointer;color:${u.is_supporter ? '#c9a84c' : 'var(--muted)'};font-family:inherit;transition:all .15s;"
              >${u.is_supporter ? '★ Yes' : '—'}</button>
            </td>
            <td>
              <button
                class="email-toggle-btn"
                data-user-id="${u.id}"
                data-opted-out="${u.email_opt_out ? '1' : '0'}"
                style="background:none;border:1px solid var(--border);border-radius:6px;padding:.2rem .6rem;font-size:.75rem;cursor:pointer;color:${u.email_opt_out ? '#ef5350' : 'var(--muted)'};font-family:inherit;transition:all .15s;"
              >${u.email_opt_out ? 'Opted out' : 'Subscribed'}</button>
            </td>
            <td>${u.joined}</td>
            <td>
              <button
                class="user-delete-btn"
                data-user-id="${u.id}"
                data-email="${esc(u.email)}"
                style="background:none;border:1px solid var(--border);border-radius:6px;padding:.2rem .6rem;font-size:.75rem;cursor:pointer;color:#ef5350;font-family:inherit;transition:all .15s;"
              >Delete</button>
            </td>
          </tr>`).join('')}
        </tbody>
      </table>`}
    </section>
  </div>

  <!-- Picks -->
  <div class="panel" id="panel-picks">
    <section>
      <h2>Picks</h2>
      ${picks.length === 0 ? '<p class="empty">No picks yet.</p>' : `
      <table>
        <thead>
          <tr>
            <th>Album</th>
            <th>Picked by</th>
            <th>Week</th>
            <th>Genre</th>
            <th>Note</th>
            <th>Date</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${picks.map(p => `
          <tr id="pick-row-${p.rec_id}">
            <td>
              <div class="pick-card">
                ${p.cover_url ? `<img class="pick-cover" src="${esc(p.cover_url)}" alt="">` : '<div class="pick-cover"></div>'}
                <div>
                  <div class="pick-title">${esc(p.title)}</div>
                  <div class="pick-artist">${esc(p.artist)}</div>
                </div>
              </div>
            </td>
            <td>${esc(p.username || p.email)}</td>
            <td><span class="week-tag">${esc(p.week_key)}</span></td>
            <td>
              <div class="genre-edit-cell" data-id="${esc(p.spotifyId)}">
                <span class="genre-current">${p.genre ? esc(p.genre) : '<span style="color:#555">—</span>'}</span>
                <button class="genre-edit-btn" onclick="openGenreEdit(this)" title="Edit genre">✎</button>
                <div class="genre-edit-form" style="display:none">
                  <input class="genre-edit-input" type="text" value="${p.genre ? esc(p.genre) : ''}" placeholder="e.g. Electronic, Downtempo">
                  <button class="genre-save-btn" onclick="saveGenre(this)">Save</button>
                  <button class="genre-cancel-btn" onclick="cancelGenreEdit(this)">✕</button>
                </div>
              </div>
            </td>
            <td><span class="note">${p.note ? esc(p.note) : '—'}</span></td>
            <td>${p.picked_at}</td>
            <td>
              <button
                class="delete-pick-btn"
                data-rec-id="${p.rec_id}"
                data-label="${esc(p.username || p.email)} — ${esc(p.title)}"
                style="background:none;border:1px solid #3a1a1a;border-radius:6px;padding:.2rem .55rem;font-size:.72rem;cursor:pointer;color:#ef5350;font-family:inherit;transition:all .15s;white-space:nowrap;"
              >Delete</button>
            </td>
          </tr>`).join('')}
        </tbody>
      </table>`}
    </section>
  </div>

  <!-- Community -->
  <div class="panel" id="panel-community">
    <section>
      <h2>Community Posts</h2>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-bottom:1rem" id="comm-filters">
        <button class="tab active" onclick="filterCommunity('')">All</button>
        <button class="tab" onclick="filterCommunity('discussion')">Discussion</button>
        <button class="tab" onclick="filterCommunity('feature-request')">Feature Request</button>
        <button class="tab" onclick="filterCommunity('bug')">Bug Report</button>
        <button class="tab" onclick="filterCommunity('question')">Question</button>
        <button class="tab" onclick="filterCommunity('feedback')">Feedback</button>
      </div>
      ${communityPosts.length === 0 ? '<p class="empty">No posts yet.</p>' : `
      <table id="comm-table">
        <thead>
          <tr>
            <th>User</th>
            <th>Category</th>
            <th>Post</th>
            <th>Replies</th>
            <th>Likes</th>
            <th>Pinned</th>
            <th>Date</th>
          </tr>
        </thead>
        <tbody>
          ${communityPosts.map(p => `
          <tr data-cat="${esc(p.category)}">
            <td>${esc(p.username)}</td>
            <td><span class="category">${esc(p.category)}</span></td>
            <td style="max-width:300px;word-break:break-word">
              <a href="/community?post=${p.id}" style="color:inherit;text-decoration:none;" onmouseover="this.style.textDecoration='underline'" onmouseout="this.style.textDecoration='none'">${esc(p.body)}</a>
            </td>
            <td>${p.reply_count}</td>
            <td>${p.like_count}</td>
            <td>${p.pinned ? '<span class="badge badge--verified">Pinned</span>' : '—'}</td>
            <td>${p.posted_at}</td>
          </tr>`).join('')}
        </tbody>
      </table>`}
    </section>
  </div>

  <!-- Feedback -->
  <div class="panel" id="panel-feedback">
    <section>
      <h2>Feedback</h2>
      ${feedback.length === 0 ? '<p class="empty">No feedback yet.</p>' : `
      <table>
        <thead>
          <tr>
            <th>User</th>
            <th>Type</th>
            <th>Message</th>
            <th>Date</th>
          </tr>
        </thead>
        <tbody>
          ${feedback.map(f => `
          <tr>
            <td>${esc(f.user)}</td>
            <td><span class="category">${esc(f.category)}</span></td>
            <td>${esc(f.message)}</td>
            <td>${f.submitted_at}</td>
          </tr>`).join('')}
        </tbody>
      </table>`}
    </section>
  </div>

  <!-- Emails -->
  <div class="panel" id="panel-emails">
    <section>
      <h2>Email Log</h2>
      ${emailLogs.length === 0 ? '<p class="empty">No emails sent yet.</p>' : `
      <table>
        <thead>
          <tr>
            <th>Type</th>
            <th>Recipient</th>
            <th>Status</th>
            <th>Sent at</th>
          </tr>
        </thead>
        <tbody>
          ${emailLogs.map(e => `
          <tr>
            <td><span class="category">${esc(e.type)}</span></td>
            <td>${esc(e.recipient)}</td>
            <td><span class="badge badge--${esc(e.status)}">${esc(e.status)}</span></td>
            <td>${e.sent_at}</td>
          </tr>`).join('')}
        </tbody>
      </table>`}
    </section>
  </div>

  <script>
    // Theme
    const html = document.documentElement;
    const btn  = document.getElementById('theme-btn');
    if (localStorage.getItem('admin-theme') === 'light') {
      html.classList.add('light');
      btn.textContent = 'Dark mode';
    }
    function toggleTheme() {
      const isLight = html.classList.toggle('light');
      btn.textContent = isLight ? 'Dark mode' : 'Light mode';
      localStorage.setItem('admin-theme', isLight ? 'light' : 'dark');
    }

    function filterMembers(q) {
      const term = q.toLowerCase().trim();
      document.querySelectorAll('#members-table tbody tr').forEach(row => {
        row.style.display = !term || row.dataset.search.includes(term) ? '' : 'none';
      });
    }

    function showTab(name) {
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      document.querySelectorAll('.nav-tabs .tab').forEach(t => t.classList.remove('active'));
      document.getElementById('panel-' + name).classList.add('active');
      event.target.classList.add('active');
    }

    function filterCommunity(cat) {
      document.querySelectorAll('#comm-filters .tab').forEach(t => t.classList.remove('active'));
      event.target.classList.add('active');
      const rows = document.querySelectorAll('#comm-table tbody tr');
      rows.forEach(row => {
        row.style.display = (!cat || row.dataset.cat === cat) ? '' : 'none';
      });
    }

    // Closing announcement
    (() => {
      const status = document.getElementById('closing-status');
      const post   = async (url, body) => {
        const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || 'Failed.');
        return d;
      };
      document.getElementById('closing-test-btn').addEventListener('click', async e => {
        const btn = e.currentTarget; btn.disabled = true; status.textContent = 'Sending test…';
        try { const d = await post('/admin/closing-email/test'); status.textContent = 'Test sent to ' + d.to + '.'; }
        catch (err) { status.textContent = err.message; }
        finally { btn.disabled = false; }
      });
      document.getElementById('closing-all-btn').addEventListener('click', async e => {
        const typed = prompt('This emails every verified member that ARVL is closing on December 31. ' +
                             'Members who already got it are skipped.\\n\\nType SEND to confirm:');
        if (typed === null) return;
        if (typed.trim() !== 'SEND') { alert('Nothing was sent.'); return; }
        const btn = e.currentTarget; btn.disabled = true; status.textContent = 'Starting…';
        try {
          const d = await post('/admin/closing-email/send-all', { confirm: 'SEND' });
          status.textContent = 'Sending to ' + d.toSend + ' members in the background (' + d.alreadySent +
                               ' already had it). Reload in a few minutes to see progress, or check the Emails tab.';
        } catch (err) { status.textContent = err.message; btn.disabled = false; }
      });
    })();

    // Admin toggle buttons
    document.querySelectorAll('.admin-toggle-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const userId  = btn.dataset.userId;
        btn.disabled  = true;
        try {
          const r = await fetch('/admin/users/' + userId + '/toggle-admin', { method: 'POST' });
          if (!r.ok) throw new Error();
          const d = await r.json();
          btn.dataset.isAdmin   = d.isAdmin ? '1' : '0';
          btn.textContent       = d.isAdmin ? 'Admin' : 'Member';
          btn.style.color       = d.isAdmin ? '#4caf50' : 'var(--muted)';
        } catch {
          alert('Failed to update role.');
        } finally {
          btn.disabled = false;
        }
      });
    });

    // Supporter toggle buttons
    document.querySelectorAll('.supporter-toggle-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const userId = btn.dataset.userId;
        btn.disabled = true;
        try {
          const r = await fetch('/admin/users/' + userId + '/toggle-supporter', { method: 'POST' });
          if (!r.ok) throw new Error();
          const d = await r.json();
          btn.dataset.isSupporter = d.isSupporter ? '1' : '0';
          btn.textContent         = d.isSupporter ? '★ Yes' : '—';
          btn.style.color         = d.isSupporter ? '#c9a84c' : 'var(--muted)';
        } catch {
          alert('Failed to update supporter status.');
        } finally {
          btn.disabled = false;
        }
      });
    });

    // Permanent account deletion
    document.querySelectorAll('.user-delete-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const userId = btn.dataset.userId;
        const email  = btn.dataset.email;
        const typed  = prompt(
          'Permanently delete this account?\\n\\n' +
          'This removes the member, all their picks, comments, likes, follows and community posts, ' +
          'and they will never receive another email. This cannot be undone.\\n\\n' +
          'Type their email to confirm:\\n' + email
        );
        if (typed === null) return;
        if (typed.trim().toLowerCase() !== email.toLowerCase()) {
          alert('Email did not match. Nothing was deleted.');
          return;
        }
        btn.disabled    = true;
        btn.textContent = '…';
        try {
          const r = await fetch('/admin/users/' + userId, { method: 'DELETE' });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error || 'Failed to delete account.');
          document.getElementById('user-row-' + userId)?.remove();
        } catch (err) {
          alert(err.message);
          btn.disabled    = false;
          btn.textContent = 'Delete';
        }
      });
    });

    function openGenreEdit(btn) {
      const cell = btn.closest('.genre-edit-cell');
      cell.querySelector('.genre-current').style.display = 'none';
      btn.style.display = 'none';
      cell.querySelector('.genre-edit-form').style.display = 'flex';
      cell.querySelector('.genre-edit-input').focus();
    }
    function cancelGenreEdit(btn) {
      const cell = btn.closest('.genre-edit-cell');
      cell.querySelector('.genre-current').style.display = '';
      cell.querySelector('.genre-edit-btn').style.display = '';
      cell.querySelector('.genre-edit-form').style.display = 'none';
    }
    async function saveGenre(btn) {
      const cell    = btn.closest('.genre-edit-cell');
      const id      = cell.dataset.id;
      const input   = cell.querySelector('.genre-edit-input');
      const genre   = input.value.trim();
      btn.disabled  = true;
      btn.textContent = '…';
      try {
        const r = await fetch('/admin/albums/' + encodeURIComponent(id) + '/genre', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ genre }),
        });
        if (!r.ok) throw new Error((await r.json()).error || 'Error');
        cell.querySelector('.genre-current').innerHTML = genre || '<span style="color:#555">—</span>';
        cancelGenreEdit(btn);
      } catch (err) {
        alert('Failed to save genre: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Save';
      }
    }

    document.querySelectorAll('.email-toggle-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const userId = btn.dataset.userId;
        btn.disabled = true;
        try {
          const r = await fetch('/admin/users/' + userId + '/toggle-email', { method: 'POST' });
          if (!r.ok) throw new Error();
          const d = await r.json();
          btn.dataset.optedOut = d.emailOptOut ? '1' : '0';
          btn.textContent      = d.emailOptOut ? 'Opted out' : 'Subscribed';
          btn.style.color      = d.emailOptOut ? '#ef5350' : 'var(--muted)';
        } catch {
          alert('Failed to update email preference.');
        } finally {
          btn.disabled = false;
        }
      });
    });

    document.querySelectorAll('.delete-pick-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const recId = btn.dataset.recId;
        const label = btn.dataset.label;
        if (!confirm('Delete pick: ' + label + '?\\n\\nThis allows the user to submit a new pick this week.')) return;
        btn.disabled = true;
        btn.textContent = '…';
        try {
          const r = await fetch('/admin/picks/' + recId, { method: 'DELETE' });
          if (!r.ok) throw new Error((await r.json()).error || 'Error');
          document.getElementById('pick-row-' + recId).remove();
        } catch (err) {
          alert('Failed to delete pick: ' + err.message);
          btn.disabled = false;
          btn.textContent = 'Delete';
        }
      });
    });
  </script>
</body>
</html>`;

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  res.send(html);
});

// ── POST /admin/users/:id/toggle-admin ────────────────────
router.post('/users/:id/toggle-admin', requireAdmin, async (req, res) => {
  try {
    const db   = await getDb();
    const user = await db.get('SELECT id, is_admin FROM users WHERE id = ?', req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    const newVal = user.is_admin ? 0 : 1;
    await db.run('UPDATE users SET is_admin = ? WHERE id = ?', newVal, user.id);
    res.json({ isAdmin: !!newVal });
  } catch (err) {
    console.error('toggle-admin error:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── POST /admin/users/:id/toggle-supporter ────────────────
router.post('/users/:id/toggle-supporter', requireAdmin, async (req, res) => {
  try {
    const db   = await getDb();
    const user = await db.get('SELECT id, is_supporter FROM users WHERE id = ?', req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    const newVal = user.is_supporter ? 0 : 1;
    await db.run('UPDATE users SET is_supporter = ? WHERE id = ?', newVal, user.id);
    res.json({ isSupporter: !!newVal });
  } catch (err) {
    console.error('toggle-supporter error:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── POST /admin/albums/:spotifyId/genre ───────────────────
// Admin override — sets genre regardless of existing value.
router.post('/albums/:spotifyId/genre', requireAdmin, async (req, res) => {
  try {
    const db    = await getDb();
    const genre = typeof req.body.genre === 'string' ? req.body.genre.trim() : null;
    const result = await db.run(
      'UPDATE albums SET genre = ? WHERE spotify_id = ?',
      genre || null, req.params.spotifyId
    );
    if (result.changes === 0) return res.status(404).json({ error: 'Album not found.' });
    res.json({ ok: true, genre: genre || null });
  } catch (err) {
    console.error('Admin genre update error:', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── POST /admin/users/:id/toggle-email ───────────────────
router.post('/users/:id/toggle-email', requireAdmin, async (req, res) => {
  try {
    const db   = await getDb();
    const user = await db.get('SELECT id, email_opt_out FROM users WHERE id = ?', req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    const newVal = user.email_opt_out ? 0 : 1;
    await db.run('UPDATE users SET email_opt_out = ? WHERE id = ?', newVal, user.id);
    res.json({ emailOptOut: !!newVal });
  } catch (err) {
    console.error('toggle-email error:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── DELETE /admin/users/:id ───────────────────────────────
// Permanently deletes an account (see lib/deleteUser.js for what's removed).
router.delete('/users/:id', requireAdmin, async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id.' });
  if (req.session?.userId === userId) {
    return res.status(400).json({ error: "You can't delete your own account from here." });
  }

  try {
    const deleted = await deleteUser(userId);
    if (!deleted) return res.status(404).json({ error: 'User not found.' });
    console.log(`[admin] Permanently deleted user ${userId}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('Admin delete user error:', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── Closing announcement ──────────────────────────────────
// Test: sends only to the logged-in admin's own email (not logged as 'closing',
// so they still get the real one). Send-all: every verified member who hasn't
// already been sent it; runs in the background, one email every 200ms.
let closingSendRunning = false;

async function sendClosingTo(db, u, type) {
  const name = u.username || u.email.split('@')[0];
  const unsubscribeUrl = u.unsubscribe_token
    ? `${process.env.BASE_URL || 'https://arvl.app'}/auth/unsubscribe?token=${u.unsubscribe_token}`
    : null;
  const { subject, text, html } = buildClosingEmail({ name, unsubscribeUrl });
  const mailer = require('../lib/mailer');
  try {
    await mailer.sendMail({ from: `"ARVL" <${process.env.MAIL_FROM}>`, to: u.email, subject, text, html });
    await db.run(`INSERT INTO email_logs (type, recipient, status) VALUES (?, ?, 'sent')`, type, u.email);
    return true;
  } catch (err) {
    console.error(`[closing-email] Failed for ${u.email}:`, err.message);
    await db.run(`INSERT INTO email_logs (type, recipient, status) VALUES (?, ?, 'failed')`, type, u.email).catch(() => {});
    return false;
  }
}

router.post('/closing-email/test', requireAdmin, async (req, res) => {
  if (!req.session?.userId) return res.status(400).json({ error: 'Log in with your admin account to send a test.' });
  try {
    const db = await getDb();
    const me = await db.get('SELECT username, email, unsubscribe_token FROM users WHERE id = ?', req.session.userId);
    if (!me) return res.status(404).json({ error: 'Account not found.' });
    const ok = await sendClosingTo(db, me, 'closing-test');
    if (!ok) return res.status(500).json({ error: 'Sending failed. Check the server logs.' });
    res.json({ ok: true, to: me.email });
  } catch (err) {
    console.error('closing-email test error:', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

router.post('/closing-email/send-all', requireAdmin, async (req, res) => {
  if (req.body?.confirm !== 'SEND') return res.status(400).json({ error: 'Confirmation missing.' });
  if (closingSendRunning) return res.status(409).json({ error: 'A send is already running.' });
  try {
    const db  = await getDb();
    const all = await db.all('SELECT id, username, email, unsubscribe_token FROM users WHERE verified = 1');
    const sent = new Set((await db.all(
      `SELECT DISTINCT recipient FROM email_logs WHERE type = 'closing' AND status = 'sent'`
    )).map(r => r.recipient));
    const todo = all.filter(u => !sent.has(u.email));

    closingSendRunning = true;
    res.json({ ok: true, toSend: todo.length, alreadySent: all.length - todo.length });

    (async () => {
      let ok = 0;
      try {
        for (const u of todo) {
          // Skip anyone deleted since the list was loaded, or already sent by another run.
          const still = await db.get('SELECT 1 FROM users WHERE id = ?', u.id);
          const done  = await db.get(`SELECT 1 FROM email_logs WHERE type = 'closing' AND status = 'sent' AND recipient = ?`, u.email);
          if (!still || done) continue;
          if (await sendClosingTo(db, u, 'closing')) ok++;
          await new Promise(r => setTimeout(r, 200));
        }
      } finally {
        closingSendRunning = false;
        console.log(`[closing-email] Sent to ${ok} of ${todo.length} members.`);
      }
    })();
  } catch (err) {
    closingSendRunning = false;
    console.error('closing-email send-all error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Server error.' });
  }
});

// ── DELETE /admin/picks/:id ───────────────────────────────
// Removes a pick so the user can re-submit for that week.
router.delete('/picks/:id', requireAdmin, async (req, res) => {
  try {
    const db     = await getDb();
    const result = await db.run('DELETE FROM recommendations WHERE id = ?', req.params.id);
    if (result.changes === 0) return res.status(404).json({ error: 'Pick not found.' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Admin delete pick error:', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── GET /admin/test-email ─────────────────────────────────
// ?secret=...&type=opener|nudge&to=email@example.com
// If `to` is provided, sends directly to that address (test mode).
// Otherwise fires to all eligible recipients.
router.get('/test-email', requireSecret, async (req, res) => {
  const { type, to } = req.query;
  if (!type || !['opener', 'nudge'].includes(type)) {
    return res.status(400).json({ error: 'type must be opener or nudge' });
  }

  if (to) {
    const mailer   = require('../lib/mailer');
    const { buildEmail, isoWeekKey, weekNumber } = scheduler;
    const weekKey  = isoWeekKey();
    const weekNum  = weekNumber(weekKey);
    const BASE_URL = process.env.BASE_URL || 'https://arvl.app';
    const name     = req.query.username || 'there';
    const theme    = req.query.theme || 'dark';

    const subject = type === 'opener' ? 'A new week is open' : "You haven't picked yet";
    const html    = type === 'opener'
      ? buildEmail({
          eyebrow:  'Weekly pick',
          heading:  `Week ${weekNum} is open.`,
          body:     `What are you listening to this week, ${name}? Submit your pick and see what the community is into.`,
          ctaLabel: 'Submit your pick',
          theme,
        })
      : buildEmail({
          eyebrow:  'Reminder',
          heading:  "The week's still open.",
          body:     `Hey ${name}, you haven't submitted your pick for Week ${weekNum} yet. What's been on repeat? And if you need some inspiration, check out what the community is already recommending this week.`,
          ctaLabel: 'Submit your pick',
          theme,
        });

    try {
      await mailer.sendMail({
        from:    `"ARVL" <${process.env.MAIL_FROM}>`,
        to,
        subject,
        text:    subject,
        html,
      });
      return res.json({ ok: true, sent: type, to });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // No `to` — fire to all eligible recipients
  if (type === 'opener') scheduler.sendWeeklyOpener().catch(console.error);
  if (type === 'nudge')  scheduler.sendNudge().catch(console.error);
  res.json({ ok: true, sent: type, to: 'all eligible members' });
});

// ── GET /admin/send-apology ───────────────────────────────
// One-time apology blast. Protected by secret param.
router.get('/send-apology', requireSecret, async (req, res) => {
  const db       = await getDb();
  const mailer   = require('../lib/mailer');
  const { buildEmail } = require('../lib/scheduler');
  const BASE_URL = process.env.BASE_URL || 'https://arvl.app';

  const users = await db.all(
    `SELECT email, username, unsubscribe_token FROM users WHERE verified = 1 AND email_opt_out = 0`
  );

  res.json({ ok: true, sending: users.length });

  for (const u of users) {
    const name = u.username || u.email.split('@')[0];
    const unsubscribeUrl = u.unsubscribe_token
      ? `${BASE_URL}/auth/unsubscribe?token=${u.unsubscribe_token}`
      : null;
    try {
      await mailer.sendMail({
        from: `"ARVL" <${process.env.MAIL_FROM}>`,
        to:   u.email,
        subject: 'We owe you an apology',
        text: `Hey ${name},\n\nThis morning a bug caused some of you to receive the same reminder email two or three times. That was entirely our fault, a server issue, not spam. We've fixed it.\n\nSorry for the noise.\n\nARVL\n\n${unsubscribeUrl ? `Unsubscribe: ${unsubscribeUrl}` : ''}`,
        html: buildEmail({
          eyebrow: 'From the ARVL team',
          heading: 'That was us. Sorry.',
          body: `This morning, a bug caused some of you to receive the same "you haven't picked yet" reminder two or three times in a row.<br><br>That was entirely our fault. A server configuration issue, not spam. We've fixed the underlying bug and it won't happen again.<br><br>Sorry for the noise. Thanks for being here.`,
          ctaLabel: 'Go to ARVL',
          unsubscribeUrl,
        }),
      });
    } catch (err) {
      console.error('Apology send failed for', u.email, err.message);
    }
    await new Promise(r => setTimeout(r, 200));
  }

  console.log(`Apology email sent to ${users.length} users.`);
});

module.exports = router;
