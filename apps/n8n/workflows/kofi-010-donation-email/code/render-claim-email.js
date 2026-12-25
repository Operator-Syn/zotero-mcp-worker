// Render the donor's claim email in the branded Eisora mail shell. The shell and its palette
// mirror packages/core/src/mail-templates/shared.ts and palette.ts and must stay in step with them:
// every style is inline because Outlook drops a <head> stylesheet and ignores CSS variables.
const PAPER = '#f8f5ec';
const PAPER_OLD = '#efe9d8';
const DESK = '#d8d1bd';
const DESK_DEEP = '#c6bda3';
const INK = '#1d1b18';
const RED_PEN = '#bf352b';
const MANILA = '#e3c887';
const SERIF = "'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, 'Times New Roman', serif";
const MONO = "ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace";
const CARD_WIDTH_PX = 560;

const escapeHtml = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const input = $input.first().json;
const delivery = input.delivery ?? {};
const code = typeof input.code === 'string' && input.code.length > 0 ? input.code : null;
const dashboardUrl = typeof $env.KOFI_010_DASHBOARD_URL === 'string' ? $env.KOFI_010_DASHBOARD_URL : '';
// The recipient and amount come from the Worker's stored kofi_donations row via the granted claim
// (issue #391), never from the replayed delivery object. Missing stored values fail closed here.
const recipient = typeof input.recipient === 'string' && input.recipient !== '' ? input.recipient : null;
const storedAmount = typeof input.amount === 'string' && input.amount !== '' ? input.amount : null;
const amountValue = storedAmount === null ? Number.NaN : Number(storedAmount);
if (recipient === null || !Number.isFinite(amountValue)) {
  throw new Error('claim email requires the stored recipient and amount');
}
const amount = amountValue.toFixed(2);

const emailSubject = 'Your Ko-fi donation to Eisora';

// The route's wording hint. The tier name is Ko-fi input a supporter typed, so it is cleaned
// before it is used: control and format characters become spaces, whitespace collapses, and it is
// cut to 60 characters. It reaches the body only, escaped like every other value, and never the
// subject or a header.
const TIER_MAX = 60;
const cleanTier = (value) =>
  typeof value === 'string'
    ? Array.from(value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim())
        .slice(0, TIER_MAX)
        .join('')
        .trim()
    : '';
const hint = delivery.emailHint ?? {};
const tier = hint.kind === 'membership' ? cleanTier(hint.tierName) : '';
const noun =
  hint.kind === 'monthly'
    ? 'monthly support'
    : hint.kind === 'membership'
      ? tier === ''
        ? 'membership'
        : `${tier} membership`
      : 'donation';

const paragraphs = [
  'Thank you for supporting Eisora on Ko-fi.',
  `Your ${noun} of $${amount} is ready to claim.`,
];
if (code !== null) {
  paragraphs.push(`Enter the code below on the payments page at ${dashboardUrl} to claim your boost.`);
} else {
  paragraphs.push(
    `Your ${noun} is recorded, but we could not include its code in this message. Reply to this email and we will send the code.`,
  );
}
paragraphs.push(
  'The boost doubles your daily allowance and request pace for thirty days from the day it is linked.',
);

const content = [
  `<h1 style="margin:18px 0 0 0; color:${INK}; font-family:${SERIF}; font-size:23px; line-height:1.28; font-weight:600;">${escapeHtml(emailSubject)}</h1>`,
  ...paragraphs.map((paragraph) => `<p style="margin:0 0 16px 0;">${escapeHtml(paragraph)}</p>`),
];
if (code !== null) {
  content.push(
    `<p style="margin:0 0 16px 0;"><span style="display:inline-block; padding:9px 12px; background-color:${PAPER_OLD}; border:1px solid ${DESK_DEEP}; color:${INK}; font-family:${MONO}; font-size:13px; line-height:1.45; word-break:break-all;">${escapeHtml(code)}</span></p>`,
  );
}

const emailHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(emailSubject)}</title>
</head>
<body style="margin:0; padding:0; background-color:${DESK};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${DESK};">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" align="center" width="${CARD_WIDTH_PX}" cellpadding="0" cellspacing="0" border="0" style="width:100%; max-width:${CARD_WIDTH_PX}px; background-color:${PAPER}; border:1px solid ${DESK_DEEP}; box-shadow:0 1px 2px rgba(29,27,24,0.08), 0 10px 26px rgba(29,27,24,0.07);">
          <tr>
            <td style="background-color:${MANILA}; padding:9px 26px; color:${INK}; font-family:${SERIF}; font-size:12px; line-height:1.4; letter-spacing:0.16em; text-transform:uppercase;">Eisora</td>
          </tr>
          <tr>
            <td style="padding:0 26px; color:${INK}; font-family:${SERIF}; font-size:16px; line-height:1.62;">
              <div style="height:3px; width:52px; background-color:${RED_PEN}; font-size:0; line-height:0;">&nbsp;</div>
              ${content.join('\n            ')}
            </td>
          </tr>
          <tr>
            <td style="padding:0 26px 24px 26px; font-size:0; line-height:0;">&nbsp;</td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;

return [{ json: { ...input, emailSubject, emailHtml } }];
