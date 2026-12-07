'use strict';
const express     = require('express');
const { getDb }   = require('../db');
const bcrypt      = require('bcryptjs');
const requireAuth = require('../middleware/requireAuth');
const deleteUser  = require('../lib/deleteUser');

const router = express.Router();

// GET /settings/me — return current user's editable settings
router.get('/me', requireAuth, async (req, res) => {
  try {
    const db   = await getDb();
    const user = await db.get(
      `SELECT email, bio, email_opt_out AS emailOptOut
       FROM   users WHERE id = ?`,
      req.session.userId
    );
    if (!user) return res.status(404).json({ error: 'Not found.' });
    res.json(user);
  } catch (err) {
    console.error('GET /settings/me', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

// POST /settings — save profile settings
router.post('/', requireAuth, async (req, res) => {
  const { bio, emailOptOut } = req.body;
  try {
    const db = await getDb();
    await db.run(
      `UPDATE users
       SET bio           = ?,
           email_opt_out = ?
       WHERE id = ?`,
      (bio ?? '').trim().slice(0, 200) || null,
      emailOptOut ? 1 : 0,
      req.session.userId
    );
    // Bust the session cache so initHeader re-fetches
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /settings', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

// GET /settings/export — download everything the member has created, as JSON.
// Secrets (password hash, Spotify tokens, unsubscribe/reset tokens) are left out.
router.get('/export', requireAuth, async (req, res) => {
  const uid = req.session.userId;
  const ts  = col => `strftime('%Y-%m-%dT%H:%M:%SZ', ${col}, 'unixepoch')`;
  // Deezer-sourced albums (dz_ IDs) get a Spotify search link instead of an album link.
  const albumCols = `al.title AS album, al.artist AS artist,
                     CASE WHEN al.spotify_id LIKE 'dz\\_%' ESCAPE '\\' THEN 'search'
                          ELSE 'https://open.spotify.com/album/' || al.spotify_id END AS spotifyUrl`;
  try {
    const db   = await getDb();
    const user = await db.get(
      `SELECT username, email, bio, lastfm_username AS lastfmUsername,
              is_supporter AS isSupporter, email_opt_out AS emailOptOut,
              ${ts('created_at')} AS joined
       FROM users WHERE id = ?`, uid);
    if (!user) return res.status(404).json({ error: 'Account not found.' });
    user.isSupporter = !!user.isSupporter;
    user.emailOptOut = !!user.emailOptOut;

    const q = (sql) => db.all(sql, uid);
    const [
      picks, ratings, trackRatings, comments, commentReplies,
      communityPosts, communityReplies, crate, listenLater, listens,
      following, followers, likedPicks, likedComments, likedPosts, likedReplies, feedback,
    ] = await Promise.all([
      q(`SELECT r.week_key AS week, ${albumCols}, al.genre, r.note, ${ts('r.created_at')} AS pickedAt
         FROM recommendations r JOIN albums al ON al.id = r.album_id
         WHERE r.user_id = ? ORDER BY r.created_at`),
      q(`SELECT ${albumCols}, ra.rating, ${ts('ra.created_at')} AS ratedAt
         FROM ratings ra JOIN albums al ON al.id = ra.album_id
         WHERE ra.user_id = ? ORDER BY ra.created_at`),
      q(`SELECT CASE WHEN album_spotify_id LIKE 'dz\\_%' ESCAPE '\\' THEN NULL
                     ELSE 'https://open.spotify.com/album/' || album_spotify_id END AS albumSpotifyUrl,
                CASE WHEN track_spotify_id LIKE 'dz\\_%' ESCAPE '\\' THEN NULL
                     ELSE 'https://open.spotify.com/track/' || track_spotify_id END AS trackSpotifyUrl,
                rating, ${ts('created_at')} AS ratedAt
         FROM track_ratings WHERE user_id = ? ORDER BY created_at`),
      q(`SELECT ${albumCols}, c.body, ${ts('c.created_at')} AS postedAt
         FROM comments c JOIN albums al ON al.id = c.album_id
         WHERE c.user_id = ? ORDER BY c.created_at`),
      q(`SELECT ${albumCols}, cr.body, ${ts('cr.created_at')} AS postedAt
         FROM comment_replies cr
         JOIN comments c  ON c.id  = cr.comment_id
         JOIN albums   al ON al.id = c.album_id
         WHERE cr.user_id = ? ORDER BY cr.created_at`),
      q(`SELECT category, body, ${ts('created_at')} AS postedAt
         FROM community_posts WHERE user_id = ? ORDER BY created_at`),
      q(`SELECT SUBSTR(p.body, 1, 80) AS inReplyToPost, r.body, ${ts('r.created_at')} AS postedAt
         FROM community_replies r JOIN community_posts p ON p.id = r.post_id
         WHERE r.user_id = ? ORDER BY r.created_at`),
      q(`SELECT ${albumCols}, ${ts('cr.created_at')} AS addedAt
         FROM crates cr JOIN albums al ON al.id = cr.album_id
         WHERE cr.user_id = ? ORDER BY cr.created_at`),
      q(`SELECT ${albumCols}, ${ts('ll.created_at')} AS addedAt
         FROM listen_later ll JOIN albums al ON al.id = ll.album_id
         WHERE ll.user_id = ? ORDER BY ll.created_at`),
      q(`SELECT l.week_key AS week, ${albumCols}, ${ts('l.created_at')} AS listenedAt
         FROM listens l JOIN albums al ON al.id = l.album_id
         WHERE l.user_id = ? ORDER BY l.created_at`),
      q(`SELECT u.username, ${ts('f.created_at')} AS since
         FROM user_follows f JOIN users u ON u.id = f.following_id
         WHERE f.follower_id = ? ORDER BY f.created_at`),
      q(`SELECT u.username, ${ts('f.created_at')} AS since
         FROM user_follows f JOIN users u ON u.id = f.follower_id
         WHERE f.following_id = ? ORDER BY f.created_at`),
      q(`SELECT u.username AS pickedBy, r.week_key AS week, ${albumCols}, ${ts('l.created_at')} AS likedAt
         FROM recommendation_likes l
         JOIN recommendations r ON r.id  = l.recommendation_id
         JOIN users           u ON u.id  = r.user_id
         JOIN albums         al ON al.id = r.album_id
         WHERE l.user_id = ? ORDER BY l.created_at`),
      q(`SELECT u.username AS author, SUBSTR(c.body, 1, 80) AS comment, ${ts('l.created_at')} AS likedAt
         FROM comment_likes l JOIN comments c ON c.id = l.comment_id JOIN users u ON u.id = c.user_id
         WHERE l.user_id = ? ORDER BY l.created_at`),
      q(`SELECT u.username AS author, SUBSTR(p.body, 1, 80) AS post, ${ts('l.created_at')} AS likedAt
         FROM community_post_likes l JOIN community_posts p ON p.id = l.post_id JOIN users u ON u.id = p.user_id
         WHERE l.user_id = ? ORDER BY l.created_at`),
      q(`SELECT u.username AS author, SUBSTR(r.body, 1, 80) AS reply, ${ts('l.created_at')} AS likedAt
         FROM community_reply_likes l JOIN community_replies r ON r.id = l.reply_id JOIN users u ON u.id = r.user_id
         WHERE l.user_id = ? ORDER BY l.created_at`),
      q(`SELECT category, message, ${ts('created_at')} AS sentAt
         FROM feedback WHERE user_id = ? ORDER BY created_at`),
    ]);

    // Fill in Spotify search links for Deezer-sourced albums.
    for (const rows of [picks, ratings, comments, commentReplies, crate, listenLater, listens, likedPicks]) {
      for (const r of rows) {
        if (r.spotifyUrl === 'search') {
          r.spotifyUrl = `https://open.spotify.com/search/${encodeURIComponent(`${r.album} ${r.artist}`)}`;
        }
      }
    }

    const data = {
      exportedAt: new Date().toISOString(),
      account: user,
      picks, albumRatings: ratings, trackRatings,
      albumComments: comments, albumCommentReplies: commentReplies,
      communityPosts, communityReplies,
      crate, listenLater, listens,
      following, followers,
      likes: { picks: likedPicks, comments: likedComments, communityPosts: likedPosts, communityReplies: likedReplies },
      feedback,
    };

    const safeName = (user.username || 'member').replace(/[^A-Za-z0-9_-]/g, '');
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="arvl-${safeName}-data.json"`);
    res.set('Cache-Control', 'no-store');
    res.send(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('GET /settings/export', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

// POST /settings/delete-account — member permanently deletes their own account.
// Requires their current password.
router.post('/delete-account', requireAuth, async (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'Enter your password to confirm.' });

  try {
    const db   = await getDb();
    const user = await db.get('SELECT id, password_hash FROM users WHERE id = ?', req.session.userId);
    if (!user) return res.status(404).json({ error: 'Account not found.' });

    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) return res.status(401).json({ error: 'Incorrect password.' });

    await deleteUser(user.id);
    console.log(`[settings] User ${user.id} deleted their own account`);

    req.session.destroy(() => {
      res.clearCookie('connect.sid');
      res.json({ ok: true });
    });
  } catch (err) {
    console.error('POST /settings/delete-account', err.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

module.exports = router;
