'use strict';
const express             = require('express');
const router              = express.Router();
const { getDb }           = require('../db');
const requireAuth         = require('../middleware/requireAuth');
const { checkContent }    = require('../middleware/contentFilter');

const uname = u => u.username || u.email.split('@')[0];

const VALID_CATEGORIES = new Set(['discussion', 'feature-request', 'bug', 'question', 'feedback']);

// ── GET /community/posts ──────────────────────────────────────
router.get('/posts', requireAuth, async (req, res) => {
  try {
    const db          = await getDb();
    const userId      = req.session?.userId ?? null;
    const catFilter   = req.query.category && VALID_CATEGORIES.has(req.query.category)
      ? req.query.category : null;
    const adminFilter = req.query.adminReplied === '1';

    const conditions = [];
    const queryParams = [];
    if (catFilter)   { conditions.push('p.category = ?'); queryParams.push(catFilter); }
    if (adminFilter) { conditions.push(
      'EXISTS (SELECT 1 FROM community_replies ar JOIN users au ON au.id = ar.user_id WHERE ar.post_id = p.id AND au.is_admin = 1)'
    ); }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    // For actionable categories, surface most-liked posts first
    const LIKES_FIRST = new Set(['feedback', 'feature-request', 'bug']);
    const orderClause = (catFilter && LIKES_FIRST.has(catFilter))
      ? 'ORDER BY p.pinned DESC, likeCount DESC, p.created_at DESC'
      : 'ORDER BY p.pinned DESC, p.created_at DESC';

    const posts  = await db.all(
      `SELECT p.id, p.body, p.category, p.pinned, p.status, p.created_at AS createdAt,
              p.edited_at AS editedAt, (p.user_id = ?) AS isMine,
              COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS username,
              u.is_supporter AS isSupporter,
              (SELECT COUNT(*) FROM community_replies r    WHERE r.post_id = p.id) AS replyCount,
              (SELECT COUNT(*) FROM community_post_likes l WHERE l.post_id = p.id) AS likeCount,
              EXISTS (SELECT 1 FROM community_replies ar JOIN users au ON au.id = ar.user_id
                      WHERE ar.post_id = p.id AND au.is_admin = 1) AS hasAdminReply
       FROM community_posts p JOIN users u ON u.id = p.user_id
       ${whereClause}
       ${orderClause} LIMIT 100`,
      userId, ...queryParams
    );
    if (userId && posts.length) {
      const ids     = posts.map(p => p.id);
      const liked   = await db.all(
        `SELECT post_id FROM community_post_likes WHERE user_id = ? AND post_id IN (${ids.map(() => '?').join(',')})`,
        userId, ...ids
      );
      const likedSet = new Set(liked.map(l => l.post_id));
      posts.forEach(p => { p.isLiked = likedSet.has(p.id); });
    } else {
      posts.forEach(p => { p.isLiked = false; });
    }
    res.json({ posts });
  } catch (err) {
    console.error('GET /community/posts', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── GET /community/posts/:id/replies ─────────────────────────
router.get('/posts/:id/replies', requireAuth, async (req, res) => {
  try {
    const db     = await getDb();
    const userId = req.session?.userId ?? null;
    const replies = await db.all(
      `SELECT r.id, r.body, r.created_at AS createdAt, r.parent_reply_id AS parentReplyId,
              r.edited_at AS editedAt, (r.user_id = ?) AS isMine,
              COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS username,
              -- "replying to @x" only when answering a reply inside a thread
              CASE WHEN t.parent_reply_id IS NOT NULL
                   THEN COALESCE(tu.username, SUBSTR(tu.email,1,INSTR(tu.email,'@')-1)) END AS replyToUsername,
              (SELECT COUNT(*) FROM community_reply_likes l WHERE l.reply_id = r.id) AS likeCount,
              (SELECT COUNT(*) FROM community_reply_likes l WHERE l.reply_id = r.id AND l.user_id = ?) AS isLiked
       FROM community_replies r JOIN users u ON u.id = r.user_id
       LEFT JOIN community_replies t ON t.id = r.in_reply_to
       LEFT JOIN users tu ON tu.id = t.user_id
       WHERE r.post_id = ? ORDER BY r.created_at ASC`,
      userId, userId, req.params.id
    );
    res.json({ replies });
  } catch (err) {
    console.error('GET /community/posts/:id/replies', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── POST /community/posts ─────────────────────────────────────
router.post('/posts', requireAuth, async (req, res) => {
  try {
    const body     = (req.body.body || '').trim();
    const category = VALID_CATEGORIES.has(req.body.category) ? req.body.category : 'discussion';
    if (!body)              return res.status(400).json({ error: 'Post body is required.' });
    if (body.length > 1000) return res.status(400).json({ error: 'Max 1000 characters.' });
    const _check1 = checkContent(body);
    if (_check1.flagged) return res.status(400).json({ error: _check1.message });

    const db   = await getDb();
    const r    = await db.run(
      'INSERT INTO community_posts (user_id, body, category) VALUES (?, ?, ?)',
      req.session.userId, body, category
    );
    const user = await db.get('SELECT username, email FROM users WHERE id = ?', req.session.userId);
    res.json({
      post: {
        id:         r.lastID,
        body,
        category,
        createdAt:  Math.floor(Date.now() / 1000),
        username:   uname(user),
        replyCount: 0,
        likeCount:  0,
        isLiked:    false,
      },
    });
  } catch (err) {
    console.error('POST /community/posts', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── POST /community/posts/:id/reply ──────────────────────────
router.post('/posts/:id/reply', requireAuth, async (req, res) => {
  try {
    const body = (req.body.body || '').trim();
    if (!body)              return res.status(400).json({ error: 'Reply body is required.' });
    if (body.length > 1000) return res.status(400).json({ error: 'Max 1000 characters.' });
    const _check2 = checkContent(body);
    if (_check2.flagged) return res.status(400).json({ error: _check2.message });

    const db   = await getDb();
    const post = await db.get('SELECT id FROM community_posts WHERE id = ?', req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found.' });

    // inReplyTo: the reply being answered (top-level or inside a thread).
    // The new reply always joins that reply's thread (one level of nesting).
    const targetId = parseInt(req.body.inReplyTo || req.body.parentReplyId, 10) || null;
    let target = null;
    if (targetId) {
      target = await db.get(
        `SELECT r.id, r.parent_reply_id AS parentReplyId,
                COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS username
         FROM community_replies r JOIN users u ON u.id = r.user_id
         WHERE r.id = ? AND r.post_id = ?`,
        targetId, post.id
      );
      if (!target) return res.status(400).json({ error: 'That reply no longer exists.' });
    }
    const parentReplyId = target ? (target.parentReplyId || target.id) : null;
    const r    = await db.run(
      'INSERT INTO community_replies (user_id, post_id, body, parent_reply_id, in_reply_to) VALUES (?, ?, ?, ?, ?)',
      req.session.userId, post.id, body, parentReplyId, target ? target.id : null
    );
    const user = await db.get('SELECT username, email FROM users WHERE id = ?', req.session.userId);
    res.json({
      reply: {
        id:              r.lastID,
        body,
        createdAt:       Math.floor(Date.now() / 1000),
        username:        uname(user),
        parentReplyId,
        replyToUsername: target && target.parentReplyId ? target.username : null,
        isMine:          1,
        likeCount:       0,
        isLiked:         false,
      },
    });
  } catch (err) {
    console.error('POST /community/posts/:id/reply', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── POST /community/posts/:id/pin ────────────────────────── (admin only)
router.post('/posts/:id/pin', requireAuth, async (req, res) => {
  if (!req.session.isAdmin) return res.status(403).json({ error: 'Forbidden.' });
  try {
    const db   = await getDb();
    const post = await db.get('SELECT id, pinned FROM community_posts WHERE id = ?', req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found.' });
    const newPinned = post.pinned ? 0 : 1;
    await db.run('UPDATE community_posts SET pinned = ? WHERE id = ?', newPinned, post.id);
    res.json({ pinned: newPinned });
  } catch (err) {
    console.error('POST /community/posts/:id/pin', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── GET /community/feed ───────────────────────────────────
router.get('/feed', requireAuth, async (req, res) => {
  try {
    const db    = await getDb();
    const userId = req.session.userId;
    // scope=all: everyone's picks and album comments. Collection adds stay
    // limited to people you follow, so the feed doesn't flood.
    const all = req.query.scope === 'all' ? 1 : 0;
    const items = await db.all(
      `SELECT 'pick'  AS type,
              COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS username,
              u.is_supporter AS isSupporter,
              a.spotify_id   AS spotifyId,
              a.title,
              a.artist,
              a.cover_url    AS coverUrl,
              a.release_year AS releaseYear,
              r.note,
              r.week_key     AS weekKey,
              r.created_at   AS createdAt,
              r.id           AS sourceId,
              (SELECT COUNT(*) FROM recommendation_likes rl WHERE rl.recommendation_id = r.id)                    AS likeCount,
              (SELECT COUNT(*) FROM recommendation_likes rl WHERE rl.recommendation_id = r.id AND rl.user_id = ?) AS isLiked
       FROM   recommendations r
       JOIN   users u        ON u.id = r.user_id
       JOIN   albums a       ON a.id = r.album_id
       LEFT   JOIN user_follows f ON f.following_id = r.user_id AND f.follower_id = ?
       WHERE  (? = 1 OR f.id IS NOT NULL OR r.user_id = ?)

       UNION ALL

       SELECT 'collect' AS type,
              COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS username,
              u.is_supporter AS isSupporter,
              a.spotify_id   AS spotifyId,
              a.title,
              a.artist,
              a.cover_url    AS coverUrl,
              a.release_year AS releaseYear,
              NULL AS note,
              NULL AS weekKey,
              c.created_at   AS createdAt,
              NULL AS sourceId,
              0    AS likeCount,
              0    AS isLiked
       FROM   crates c
       JOIN   users u        ON u.id = c.user_id
       JOIN   albums a       ON a.id = c.album_id
       LEFT   JOIN user_follows f ON f.following_id = c.user_id AND f.follower_id = ?
       WHERE  (f.id IS NOT NULL OR c.user_id = ?)

       UNION ALL

       SELECT 'comment' AS type,
              COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS username,
              u.is_supporter AS isSupporter,
              a.spotify_id   AS spotifyId,
              a.title,
              a.artist,
              a.cover_url    AS coverUrl,
              a.release_year AS releaseYear,
              cm.body        AS note,
              NULL           AS weekKey,
              cm.created_at  AS createdAt,
              cm.id          AS sourceId,
              (SELECT COUNT(*) FROM comment_likes cl WHERE cl.comment_id = cm.id)                    AS likeCount,
              (SELECT COUNT(*) FROM comment_likes cl WHERE cl.comment_id = cm.id AND cl.user_id = ?) AS isLiked
       FROM   comments cm
       JOIN   users u        ON u.id = cm.user_id
       JOIN   albums a       ON a.id = cm.album_id
       LEFT   JOIN user_follows f ON f.following_id = cm.user_id AND f.follower_id = ?
       WHERE  (? = 1 OR f.id IS NOT NULL OR cm.user_id = ?)

       ORDER  BY createdAt DESC LIMIT 100`,
      userId, userId, all, userId,
      userId, userId,
      userId, userId, all, userId
    );
    res.json({ items });
  } catch (err) {
    console.error('GET /community/feed', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── DELETE /community/posts/:id ───────────────────────────── (admin only)
router.delete('/posts/:id', requireAuth, async (req, res) => {
  try {
    const db   = await getDb();
    const post = await db.get('SELECT id, user_id FROM community_posts WHERE id = ?', req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found.' });
    if (post.user_id !== req.session.userId && !req.session.isAdmin) return res.status(403).json({ error: 'Forbidden.' });
    await db.run('DELETE FROM community_posts WHERE id = ?', post.id);
    res.json({ deleted: true });
  } catch (err) {
    console.error('DELETE /community/posts/:id', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── Edit / delete your own posts and replies ─────────────────
async function editBody(req, res, table) {
  try {
    const body = (req.body.body || '').trim();
    if (!body)              return res.status(400).json({ error: 'Text is required.' });
    if (body.length > 1000) return res.status(400).json({ error: 'Max 1000 characters.' });
    const check = checkContent(body);
    if (check.flagged) return res.status(400).json({ error: check.message });
    const db  = await getDb();
    const row = await db.get(`SELECT id, user_id FROM ${table} WHERE id = ?`, req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found.' });
    if (row.user_id !== req.session.userId) return res.status(403).json({ error: 'You can only edit your own.' });
    const editedAt = Math.floor(Date.now() / 1000);
    await db.run(`UPDATE ${table} SET body = ?, edited_at = ? WHERE id = ?`, body, editedAt, row.id);
    res.json({ body, editedAt });
  } catch (err) {
    console.error(`PATCH ${table}`, err);
    res.status(500).json({ error: 'Server error.' });
  }
}
router.patch('/posts/:id',   requireAuth, (req, res) => editBody(req, res, 'community_posts'));
router.patch('/replies/:id', requireAuth, (req, res) => editBody(req, res, 'community_replies'));

// Deleting a top-level reply also removes the replies in its thread (FK cascade)
router.delete('/replies/:id', requireAuth, async (req, res) => {
  try {
    const db  = await getDb();
    const row = await db.get('SELECT id, user_id FROM community_replies WHERE id = ?', req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found.' });
    if (row.user_id !== req.session.userId && !req.session.isAdmin) return res.status(403).json({ error: 'Forbidden.' });
    await db.run('DELETE FROM community_replies WHERE id = ?', row.id);
    res.json({ deleted: true });
  } catch (err) {
    console.error('DELETE /community/replies/:id', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── PATCH /community/posts/:id/status ────────────────────── (admin only)
const VALID_STATUSES = new Set(['planned', 'resolved', 'declined']);
router.patch('/posts/:id/status', requireAuth, async (req, res) => {
  if (!req.session.isAdmin) return res.status(403).json({ error: 'Forbidden.' });
  const status = req.body.status || null;
  if (status !== null && !VALID_STATUSES.has(status))
    return res.status(400).json({ error: 'Invalid status.' });
  try {
    const db   = await getDb();
    const post = await db.get('SELECT id FROM community_posts WHERE id = ?', req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found.' });
    await db.run('UPDATE community_posts SET status = ? WHERE id = ?', status, post.id);
    res.json({ status });
  } catch (err) {
    console.error('PATCH /community/posts/:id/status', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

module.exports = router;
