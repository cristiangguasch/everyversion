// Editorial notes shown inside the Overview section of an app page: hand-written per app in config/features/<slug>.json,
// rendered by the build on the page and in the .md twin.
//
// The text is written by us, in our own words, from the publisher's pages listed in `sources`. It never carries a claim we could not
// confirm on a page. `sources` and `reviewed` are not printed; they are the audit trail for whoever updates the file.
//
// File shape (see README, "Features notes"):
//   { "slug", "reviewed": "YYYY-MM-DD",
//     "best_for": "…",
//     "description": "…",                                 optional: our own Overview text, 1 or 2 paragraphs (blank line between),
//                                                          shown in place of the publisher's; repeats nothing from best_for or points
//     "points": [{ "title": "…", "text": "…" }]          5 to 8 points; titles are free, so the structure differs per app
//     "links": ["slug", …]                                optional: other apps on the site that the text names; the first
//                                                          mention of each becomes a link to its page (reviewed by hand, since
//                                                          names such as "Everything" or "Steam Deck" also match plain words)
//     "sources": [{ "label": "…", "url": "https://…" }] }

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FEATURES_DIR = join(ROOT, 'config', 'features');

export const DESC_MIN = 350;
export const DESC_MAX = 750;

export function loadFeatures() {
  const out = new Map();
  if (!existsSync(FEATURES_DIR)) return out;
  for (const f of readdirSync(FEATURES_DIR).filter((x) => x.endsWith('.json')).sort()) {
    out.set(f.replace(/\.json$/, ''), JSON.parse(readFileSync(join(FEATURES_DIR, f), 'utf8')));
  }
  return out;
}

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// An app name as a whole word: "Git" matches "Git client" but not "GitHub" or "git-annex".
const mentionRe = (name) => new RegExp(`(?<![\\w-])${reEsc(name)}(?![\\w-])`, 'g');

// The text the notes print, in page order: description, best_for, then the points.
const featureText = (feat) => [feat.description || '', feat.best_for || '', ...(feat.points || []).map((p) => p.text || '')].join('\n');

// Problems with one features file ([] when fine). `rec` is the app record it belongs to (or undefined when the slug is unknown).
// `names` (slug -> app name) checks the "links" list; without it, links are not checked.
export function featureProblems(slug, feat, rec, names) {
  const bad = [];
  const str = (x) => typeof x === 'string' && x.trim().length > 0;
  if (!rec) bad.push('no app with this slug');
  if (feat.slug !== slug) bad.push(`"slug" must equal the file name (${slug})`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(feat.reviewed || '')) bad.push('"reviewed" must be YYYY-MM-DD');
  if (!Array.isArray(feat.points) || feat.points.length < 5 || feat.points.length > 8) bad.push('"points" needs 5 to 8 entries');
  for (const [i, p] of (feat.points || []).entries()) {
    if (!str(p.title) || !str(p.text)) bad.push(`point ${i + 1} needs a title and a text`);
    else if (p.title.length > 70) bad.push(`point ${i + 1}: title is long (${p.title.length} chars)`);
    else if (p.text.length > 520) bad.push(`point ${i + 1}: text is long (${p.text.length} chars; keep it short)`);
  }
  if (new Set((feat.points || []).map((p) => p.title)).size !== (feat.points || []).length) bad.push('point titles must be unique');
  if (!str(feat.best_for)) bad.push('"best_for" is missing');
  if (feat.description != null) {
    const d = String(feat.description).trim();
    const paras = d.split(/\n\s*\n/);
    if (d.length < DESC_MIN || d.length > DESC_MAX) bad.push(`"description" should be ${DESC_MIN} to ${DESC_MAX} chars (${d.length})`);
    if (paras.length > 2) bad.push('"description" has more than 2 paragraphs');
    if (paras.some((p) => /\n/.test(p.trim()))) bad.push('"description" paragraphs are single lines, separated by one blank line');
  }
  if (!Array.isArray(feat.sources) || !feat.sources.length) bad.push('"sources" needs at least one official page');
  for (const s of feat.sources || []) if (!str(s.label) || !/^https:\/\/[^\s]+$/.test(s.url || '')) bad.push(`bad source ${JSON.stringify(s)}`);
  const text = [feat.best_for, feat.description || '', ...(feat.points || []).flatMap((p) => [p.title, p.text])].join(' ');
  if (/\b(UNCONFIRMED|TODO|lorem)\b/i.test(text)) bad.push('contains a placeholder or UNCONFIRMED marker');
  if (feat.links != null) {
    if (!Array.isArray(feat.links)) bad.push('"links" must be a list of app slugs');
    else {
      if (new Set(feat.links).size !== feat.links.length) bad.push('"links" has a slug twice');
      for (const l of feat.links) {
        if (l === slug) bad.push(`"links" names the app itself (${l})`);
        else if (names && !names.has(l)) bad.push(`"links": no app with slug ${l}`);
        else if (names && !mentionRe(names.get(l)).test(featureText(feat))) bad.push(`"links": the text never names ${names.get(l)} (${l})`);
      }
    }
  }
  return bad;
}

// Turns the first mention of each linked app into a link, in HTML the build already escaped. Text inside tags, <a> and <code>
// is left alone, and so is a mention inside the page's own app name ("Notion" inside "Notion Calendar").
// targets: [{ slug, name }]; esc: the build's HTML escaper, so names are matched as they appear in the HTML.
export function linkMentions(html, targets, ownName, esc) {
  for (const t of targets) {
    const re = mentionRe(esc(t.name));
    const own = ownName ? mentionRe(esc(ownName)) : null;
    const parts = html.split(/(<[^>]+>)/);
    let skip = 0; // inside <a> or <code>
    let done = false;
    for (let i = 0; i < parts.length && !done; i++) {
      const p = parts[i];
      if (p.startsWith('<')) {
        if (/^<(a|code)[\s>]/i.test(p)) skip++;
        else if (/^<\/(a|code)>/i.test(p)) skip = Math.max(0, skip - 1);
        continue;
      }
      if (skip || !p) continue;
      const ownSpans = own ? [...p.matchAll(own)].map((m) => [m.index, m.index + m[0].length]) : [];
      for (const m of p.matchAll(re)) {
        const a = m.index, b = a + m[0].length;
        if (ownSpans.some(([x, y]) => a < y && b > x)) continue;
        parts[i] = `${p.slice(0, a)}<a href="/${t.slug}/">${m[0]}</a>${p.slice(b)}`;
        done = true;
        break;
      }
    }
    html = parts.join('');
  }
  return html;
}

// HTML that goes inside the Overview section, right after the description paragraphs. `code` lets `backticks` become <code>.
export function featuresHtml(feat, { esc, code }) {
  return `<p class="feat-fit"><strong>Best for:</strong> ${code(feat.best_for)}</p>
<h3>Features</h3>
<ul class="feat">
${feat.points.map((p) => `<li><strong>${esc(p.title)}:</strong> ${code(p.text)}</li>`).join('\n')}
</ul>`;
}

// Markdown for the twin, placed right after the description text.
export function featuresMd(feat) {
  return [`**Best for:** ${feat.best_for}`, '', '### Features', '', ...feat.points.map((p) => `- **${p.title}:** ${p.text}`), ''].join('\n');
}
