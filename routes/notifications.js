'use strict';
const express     = require('express');
const router      = express.Router();
const { getDb }   = require('../db');
const requireAuth = require('../middleware/requireAuth');

// Discussion replies that concern me: on my post, answering my reply, or
// mentioning @me anywhere. Returns rows with a `reason`, newest first.
async function discussionActivity(db, userId, myName, since = 0, limit = 50) {
  const rows = await db.all(
    `SELECT COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS fromUsername,
            r.id                  AS replyId,
            r.body,
            SUBSTR(p.body, 1, 60) AS postSnippet,
            p.id                  AS postId,
            r.created_at          AS createdAt,
            (p.user_id = ?)       AS onMyPost,
            (t.user_id = ?)       AS toMe
     FROM   community_replies r
     JOIN   users u             ON u.id = r.user_id
     JOIN   community_posts p   ON p.id = r.post_id
     LEFT   JOIN community_replies t ON t.id = COALESCE(r.in_reply_to, r.parent_reply_id)
     WHERE  r.user_id != ? AND r.created_at > ?
       AND  (p.user_id = ? OR t.user_id = ? OR INSTR(LOWER(r.body), LOWER(?)) > 0)
     ORDER  BY r.created_at DESC LIMIT 200`,
    userId, userId, userId, since, userId, userId, '@' + myName
  );
  const mentionRe = mentionRegex(myName);
  const out = [];
  for (const r of rows) {
    const mentioned = mentionRe.test(r.body);
    const reason = r.toMe ? 'reply' : r.onMyPost ? 'post_reply' : mentioned ? 'mention' : null;
    if (!reason) continue;
    out.push({ fromUsername: r.fromUsername, replyId: r.replyId, body: r.body, postSnippet: r.postSnippet,
               postId: r.postId, createdAt: r.createdAt, reason });
    if (out.length >= limit) break;
  }
  return out;
}

// Album comment activity that concerns me: replies to my comment, replies
// answering my reply, and @mentions in album comments or replies.
async function albumActivity(db, userId, myName, since = 0, limit = 50) {
  const name = `COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1))`;
  const [replies, comments] = await Promise.all([
    db.all(
      `SELECT ${name} AS fromUsername, r.id AS replyId, c.id AS commentId, r.body,
              SUBSTR(c.body, 1, 60) AS postSnippet, r.created_at AS createdAt,
              a.spotify_id AS spotifyId, a.title AS albumTitle, a.cover_url AS coverUrl,
              (c.user_id = ?) AS onMine, (t.user_id = ?) AS toMe
       FROM   comment_replies r
       JOIN   users u    ON u.id = r.user_id
       JOIN   comments c ON c.id = r.comment_id
       JOIN   albums a   ON a.id = c.album_id
       LEFT   JOIN comment_replies t ON t.id = r.in_reply_to
       WHERE  r.user_id != ? AND r.created_at > ?
         AND  (c.user_id = ? OR t.user_id = ? OR INSTR(LOWER(r.body), LOWER(?)) > 0)
       ORDER  BY r.created_at DESC LIMIT 200`,
      userId, userId, userId, since, userId, userId, '@' + myName
    ),
    db.all(
      `SELECT ${name} AS fromUsername, NULL AS replyId, c.id AS commentId, c.body,
              NULL AS postSnippet, c.created_at AS createdAt,
              a.spotify_id AS spotifyId, a.title AS albumTitle, a.cover_url AS coverUrl,
              0 AS onMine, 0 AS toMe
       FROM   comments c
       JOIN   users u  ON u.id = c.user_id
       JOIN   albums a ON a.id = c.album_id
       WHERE  c.user_id != ? AND c.created_at > ? AND INSTR(LOWER(c.body), LOWER(?)) > 0
       ORDER  BY c.created_at DESC LIMIT 200`,
      userId, since, '@' + myName
    ),
  ]);
  const mentionRe = mentionRegex(myName);
  const out = [];
  for (const r of [...replies, ...comments].sort((a, b) => b.createdAt - a.createdAt)) {
    const reason = r.toMe ? 'reply' : r.onMine ? 'comment_reply' : mentionRe.test(r.body) ? 'mention' : null;
    if (!reason) continue;
    out.push({ fromUsername: r.fromUsername, replyId: r.replyId, commentId: r.commentId, body: r.body,
               postSnippet: r.postSnippet, spotifyId: r.spotifyId, albumTitle: r.albumTitle,
               coverUrl: r.coverUrl, createdAt: r.createdAt, reason });
    if (out.length >= limit) break;
  }
  return out;
}

function mentionRegex(myName) {
  const esc = myName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w@])@${esc}(?![\\w])`, 'i');
}

// Discussion and album activity together, newest first
async function replyActivity(db, userId, myName, since = 0, limit = 50) {
  const [a, b] = await Promise.all([
    discussionActivity(db, userId, myName, since, limit),
    albumActivity(db, userId, myName, since, limit),
  ]);
  return [...a, ...b].sort((x, y) => y.createdAt - x.createdAt).slice(0, limit);
}

// ── GET /notifications ────────────────────────────────────
router.get('/', requireAuth, async (req, res) => {
  try {
    const db     = await getDb();
    const userId = req.session.userId;

    const me     = await db.get('SELECT username, email FROM users WHERE id = ?', userId);
    const myName = me.username || me.email.split('@')[0];

    // ── Likes ──────────────────────────────────────────────
    const [commentLikes, recLikes, postLikes, replyLikes] = await Promise.all([
      // Likes on my album comments
      db.all(
        `SELECT 'comment_like' AS type,
                cl.comment_id         AS contentId,
                COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS fromUsername,
                SUBSTR(c.body, 1, 80) AS contentSnippet,
                a.spotify_id          AS spotifyId,
                a.title               AS albumTitle,
                a.cover_url           AS coverUrl,
                cl.created_at         AS createdAt
         FROM   comment_likes cl
         JOIN   users u    ON u.id  = cl.user_id
         JOIN   comments c ON c.id  = cl.comment_id
         JOIN   albums a   ON a.id  = c.album_id
         WHERE  c.user_id = ? AND cl.user_id != ?
         ORDER  BY cl.created_at DESC LIMIT 100`,
        userId, userId
      ),
      // Likes on my pick notes
      db.all(
        `SELECT 'rec_like' AS type,
                rl.recommendation_id  AS contentId,
                COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS fromUsername,
                SUBSTR(r.note, 1, 80) AS contentSnippet,
                a.spotify_id          AS spotifyId,
                a.title               AS albumTitle,
                a.cover_url           AS coverUrl,
                rl.created_at         AS createdAt
         FROM   recommendation_likes rl
         JOIN   users u           ON u.id = rl.user_id
         JOIN   recommendations r ON r.id = rl.recommendation_id
         JOIN   albums a          ON a.id = r.album_id
         WHERE  r.user_id = ? AND rl.user_id != ?
           AND  r.note IS NOT NULL AND trim(r.note) != ''
         ORDER  BY rl.created_at DESC LIMIT 100`,
        userId, userId
      ),
      // Likes on my discussion posts
      db.all(
        `SELECT 'post_like' AS type,
                pl.post_id            AS contentId,
                COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS fromUsername,
                SUBSTR(p.body, 1, 80) AS contentSnippet,
                NULL AS spotifyId,
                NULL AS albumTitle,
                NULL AS coverUrl,
                pl.created_at AS createdAt
         FROM   community_post_likes pl
         JOIN   users u              ON u.id = pl.user_id
         JOIN   community_posts p    ON p.id = pl.post_id
         WHERE  p.user_id = ? AND pl.user_id != ?
         ORDER  BY pl.created_at DESC LIMIT 100`,
        userId, userId
      ),
      // Likes on my discussion replies
      db.all(
        `SELECT 'reply_like' AS type,
                rl.reply_id           AS contentId,
                COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS fromUsername,
                SUBSTR(r.body, 1, 80) AS contentSnippet,
                NULL AS spotifyId,
                NULL AS albumTitle,
                NULL AS coverUrl,
                rl.created_at AS createdAt
         FROM   community_reply_likes rl
         JOIN   users u               ON u.id = rl.user_id
         JOIN   community_replies r   ON r.id = rl.reply_id
         WHERE  r.user_id = ? AND rl.user_id != ?
         ORDER  BY rl.created_at DESC LIMIT 100`,
        userId, userId
      ),
    ]);

    const likes = [...commentLikes, ...recLikes, ...postLikes, ...replyLikes]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 50);

    // ── Replies and mentions in Discussion ────────────────
    const mentions = await replyActivity(db, userId, myName);

    // ── Listens on my picks ────────────────────────────────
    const listens = await db.all(
      `SELECT COALESCE(u.username, SUBSTR(u.email,1,INSTR(u.email,'@')-1)) AS fromUsername,
              a.spotify_id AS spotifyId,
              a.title      AS albumTitle,
              a.cover_url  AS coverUrl,
              l.week_key   AS weekKey,
              l.created_at AS createdAt
       FROM   listens l
       JOIN   recommendations r ON r.album_id = l.album_id AND r.week_key = l.week_key AND r.user_id = ?
       JOIN   albums a          ON a.id = l.album_id
       JOIN   users u           ON u.id = l.user_id
       WHERE  l.user_id != ?
       ORDER  BY l.created_at DESC LIMIT 50`,
      userId, userId
    );

    res.json({ likes, mentions, listens });
  } catch (err) {
    console.error('GET /notifications', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── GET /notifications/count?since=<unix_ts> ─────────────
// Returns count of new likes + mentions since the given timestamp.
router.get('/count', requireAuth, async (req, res) => {
  try {
    const db     = await getDb();
    const userId = req.session.userId;
    const since  = parseInt(req.query.since, 10) || 0;

    const me     = await db.get('SELECT username, email FROM users WHERE id = ?', userId);
    const myName = me.username || me.email.split('@')[0];

    const [likesRow, mentionsRow, listensRow] = await Promise.all([
      db.get(
        `SELECT COUNT(*) AS n FROM (
           SELECT cl.created_at FROM comment_likes cl
           JOIN comments c ON c.id = cl.comment_id
           WHERE c.user_id = ? AND cl.user_id != ? AND cl.created_at > ?
           UNION ALL
           SELECT rl.created_at FROM recommendation_likes rl
           JOIN recommendations r ON r.id = rl.recommendation_id
           WHERE r.user_id = ? AND rl.user_id != ? AND rl.created_at > ?
             AND r.note IS NOT NULL AND trim(r.note) != ''
           UNION ALL
           SELECT pl.created_at FROM community_post_likes pl
           JOIN community_posts p ON p.id = pl.post_id
           WHERE p.user_id = ? AND pl.user_id != ? AND pl.created_at > ?
           UNION ALL
           SELECT rll.created_at FROM community_reply_likes rll
           JOIN community_replies r ON r.id = rll.reply_id
           WHERE r.user_id = ? AND rll.user_id != ? AND rll.created_at > ?
         )`,
        userId, userId, since,
        userId, userId, since,
        userId, userId, since,
        userId, userId, since
      ),
      replyActivity(db, userId, myName, since, 400).then(rows => ({ n: rows.length })),
      db.get(
        `SELECT COUNT(*) AS n FROM listens l
         JOIN recommendations r ON r.album_id = l.album_id AND r.week_key = l.week_key AND r.user_id = ?
         WHERE l.user_id != ? AND l.created_at > ?`,
        userId, userId, since
      ),
    ]);

    res.json({ count: (likesRow?.n ?? 0) + (mentionsRow?.n ?? 0) + (listensRow?.n ?? 0) });
  } catch (err) {
    console.error('GET /notifications/count', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

module.exports = router;
