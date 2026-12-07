'use strict';
const { buildEmail } = require('./scheduler');

const BASE_URL   = process.env.BASE_URL || 'https://arvl.app';
const CLOSE_DATE = 'December 31';

// The "ARVL is closing" announcement, as approved.
function buildClosingEmail({ name, unsubscribeUrl = null }) {
  const settingsUrl = `${BASE_URL}/settings`;
  const subject = `ARVL is closing on ${CLOSE_DATE}`;

  const text =
`Hey ${name},

After a lot of thought, we've decided to close ARVL. The site will shut down on ${CLOSE_DATE}.

Thank you for every pick, every note and every late-night discovery you shared here. ARVL was only ever as good as the people showing up each week, and that was you.

What happens now
- Until ${CLOSE_DATE}, everything works as usual. Keep picking, listening and posting.
- Save your stuff: go to Settings and tap "Download my data" to keep your picks, notes and posts.
- On ${CLOSE_DATE}, ARVL closes and all accounts and data are permanently deleted.

If you'd rather leave sooner, you can delete your account any time from Settings.

Thanks for listening with us.

ARVL

Download my data: ${settingsUrl}
${unsubscribeUrl ? `\nUnsubscribe: ${unsubscribeUrl}` : ''}`;

  const html = buildEmail({
    eyebrow:  'From the ARVL team',
    heading:  'ARVL is closing.',
    body: `Hey ${name},<br><br>`
      + `After a lot of thought, we've decided to close ARVL. The site will shut down on <strong>${CLOSE_DATE}</strong>.<br><br>`
      + `Thank you for every pick, every note and every late-night discovery you shared here. ARVL was only ever as good as the people showing up each week, and that was you.<br><br>`
      + `<strong>What happens now</strong><br>`
      + `• <strong>Until ${CLOSE_DATE},</strong> everything works as usual. Keep picking, listening and posting.<br>`
      + `• <strong>Save your stuff.</strong> Go to Settings and tap <strong>Download my data</strong> to keep your picks, notes and posts.<br>`
      + `• <strong>On ${CLOSE_DATE},</strong> ARVL closes and all accounts and data are permanently deleted.<br><br>`
      + `If you'd rather leave sooner, you can delete your account any time from Settings.<br><br>`
      + `Thanks for listening with us.<br><br>— ARVL`,
    ctaLabel: 'Download my data',
    ctaUrl:   settingsUrl,
    unsubscribeUrl,
  });

  return { subject, text, html };
}

module.exports = { buildClosingEmail };
