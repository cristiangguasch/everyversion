// Cloudflare's Email Address Obfuscation replaces anything in the page text that looks like an email address with
// "[email protected]", and that includes version numbers such as Floorp's 12.21.0@159.0 or Insomnia's core@13.5.0.
// Text between <!--email_off--> and <!--/email_off--> is left alone, so the build wraps those strings one by one.
// Real addresses (people's emails in release notes) are never wrapped and stay protected.
//
// Telling them apart: the last part of a real email domain (.com, .io) never starts with a digit; in a version it does.

const LOOKS_LIKE_EMAIL = /[\w.%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const isVersion = (s) => /^\d/.test(s.slice(s.lastIndexOf('.') + 1));
const OFF = '<!--email_off-->';
const ON = '<!--/email_off-->';

// Exempted stretches, other comments, elements Cloudflare does not touch, tags (quoted attributes may hold a ">"), then plain text.
const PARTS = /<!--email_off-->[\s\S]*?<!--\/email_off-->|<!--[\s\S]*?-->|<(script|style|title|textarea)\b[\s\S]*?<\/\1>|<(?:"[^"]*"|'[^']*'|[^'">])*>|[^<]+/gi;

// Wrap every version that looks like an email in the visible text of a page.
export const protectVersions = (html) =>
  html.includes('@') ? html.replace(PARTS, (part) => (part[0] === '<' ? part : part.replace(LOOKS_LIKE_EMAIL, (s) => (isVersion(s) ? OFF + s + ON : s)))) : html;

// For scripts/check.mjs: versions Cloudflare would still garble, and real addresses that were exempted by mistake.
export function emailOffProblems(html) {
  const garbled = [];
  const exposed = [];
  for (const [part] of html.matchAll(PARTS)) {
    const found = part.startsWith(OFF) || part[0] !== '<' ? part.match(LOOKS_LIKE_EMAIL) || [] : [];
    if (part.startsWith(OFF)) exposed.push(...found.filter((s) => !isVersion(s)));
    else garbled.push(...found.filter(isVersion));
  }
  return { garbled, exposed };
}
