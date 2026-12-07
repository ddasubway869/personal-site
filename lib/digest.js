'use strict';
const { buildEmail, weekNumber } = require('./scheduler');

const BASE_URL = process.env.BASE_URL || 'https://arvl.app';

const esc = s => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// picks: [{ title, artist, coverUrl, spotifyId, note, username }]
// listenToken: the member's private token (their unsubscribe token), used for the
// one-tap "I'm listening" link. Null → link goes to the site instead.
function buildDigestEmail({ name, weekKey, picks, listenToken = null, unsubscribeUrl = null }) {
  const weekNum = weekNumber(weekKey);
  const subject = `This week's picks on ARVL`;

  const listenUrl = p => listenToken
    ? `${BASE_URL}/listens/email/${encodeURIComponent(p.spotifyId)}?w=${encodeURIComponent(weekKey)}&t=${encodeURIComponent(listenToken)}`
    : `${BASE_URL}/album/${encodeURIComponent(p.spotifyId)}`;
  // Deezer-sourced albums (dz_ IDs) have no Spotify album page, so link to a Spotify search instead.
  const spotifyUrl = p => String(p.spotifyId).startsWith('dz_')
    ? `https://open.spotify.com/search/${encodeURIComponent(`${p.title} ${p.artist}`)}`
    : `https://open.spotify.com/album/${encodeURIComponent(p.spotifyId)}`;

  const muted = '#888888', title = '#ffffff', body = '#bbbbbb', rule = '#2a2a2a';
  const pickHtml = p => `
    <tr><td style="padding:20px 0;border-top:1px solid ${rule};">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td width="88" valign="top" style="padding-right:16px;">
          ${p.coverUrl
            ? `<img src="${esc(p.coverUrl)}" width="88" height="88" alt="" style="display:block;border-radius:6px;border:0;">`
            : `<div style="width:88px;height:88px;border-radius:6px;background:#2a2a2a;"></div>`}
        </td>
        <td valign="top" style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
          <p style="margin:0 0 2px;font-size:16px;font-weight:700;color:${title};line-height:1.3;">${esc(p.title)}</p>
          <p style="margin:0 0 6px;font-size:14px;color:${body};">${esc(p.artist)}</p>
          <p style="margin:0 0 8px;font-size:12px;color:${muted};">Picked by <a href="${BASE_URL}/u/${encodeURIComponent(p.username)}" style="color:${muted};">@${esc(p.username)}</a></p>
          ${p.note ? `<p style="margin:0 0 10px;font-size:14px;line-height:1.5;color:${body};font-style:italic;">“${esc(p.note)}”</p>` : ''}
          <p style="margin:0;font-size:13px;">
            <a href="${spotifyUrl(p)}" style="color:${title};font-weight:600;text-decoration:none;">▶ Listen on Spotify</a>
            <span style="color:${muted};">&nbsp;·&nbsp;</span>
            <a href="${listenUrl(p)}" style="color:${title};font-weight:600;text-decoration:none;">🎧 I'm listening</a>
          </p>
        </td>
      </tr></table>
    </td></tr>`;

  const extraHtml = `
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:-8px 0 24px;">
      ${picks.map(pickHtml).join('')}
      <tr><td style="padding-top:20px;border-top:1px solid ${rule};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;color:${body};">
        Got something on repeat? Add your pick for next week.
      </td></tr>
    </table>`;

  const html = buildEmail({
    eyebrow:  `Week ${weekNum}`,
    heading:  `This week's picks.`,
    body:     `Hey ${esc(name)},<br><br>Here's what people on ARVL have been listening to this week.`,
    extraHtml,
    ctaLabel: 'See this week on ARVL',
    ctaUrl:   BASE_URL,
    unsubscribeUrl,
  });

  const text =
`Hey ${name},

Here's what people on ARVL have been listening to this week (Week ${weekNum}):

${picks.map(p =>
`${p.title} by ${p.artist}
Picked by @${p.username}${p.note ? `\n"${p.note}"` : ''}
Listen: ${spotifyUrl(p)}
I'm listening: ${listenUrl(p)}`).join('\n\n')}

Got something on repeat? Add your pick for next week.
${BASE_URL}
${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ''}`;

  return { subject, text, html };
}

module.exports = { buildDigestEmail, esc };
