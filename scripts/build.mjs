#!/usr/bin/env node
// Build the static site: data/apps/*.json -> dist/
//   /                      home (searchable list)
//   /<slug>/               one page per app (flat URLs), SoftwareApplication JSON-LD
//   /<slug>.json  .md      machine-readable twins for agents and LLMs
//   /categories/           category hub; /categories/<slug>/ one page per category with 5+ apps (data/categories.json)
//   /api/v1/apps.json      index of all apps
//   /llms.txt /robots.txt /sitemap.xml /404.html
// No framework, no runtime JS needed for app pages.

import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GITHUB_DIGEST, summarise } from './lib/summary.mjs';
import { statsPage } from './lib/stats-page.mjs';
import { CASK_REPO, caskDisabledSentence } from './lib/cask.mjs';
import { loadFeatures, featuresHtml, featuresMd, linkMentions } from './lib/features.mjs';
import { loadWhatsNew, currentWhatsNew } from './lib/whatsnew.mjs';
import { applyNotesEn } from './lib/notes-en.mjs';
import { PLATFORM_PATHS } from './lib/platform-icons.mjs';
import { aboutPage, apiPage, contactPage, legalHub, privacyPage, termsPage, cookiesPage, disclaimerPage, contentPage, securityPage, AUTHOR, AUTHOR_ID, PERSON } from './lib/pages.mjs';
import { isFullyChecked } from './lib/verification.mjs';
import { compatibility, packageChanges, noteFlags, hostChanges } from './lib/history.mjs';
import { protectVersions } from './lib/email-off.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const SITE = { url: 'https://everyversion.net', name: 'Everyversion' };
// Full logo (mark + outlined wordmark) inlined in the header; the text takes the page colors so it works in dark mode.
const LOGO = readFileSync(join(ROOT, 'brand', 'logo.svg'), 'utf8')
  .replace(/ width="224" height="32"/, ' class="logo" aria-hidden="true"')
  .replace(/ role="img" aria-label="[^"]*"/, '')
  .replace(/<path fill="#15181d"/, '<path class="lw"')
  .replace(/<path fill="#5b6472"/, '<path class="ln"')
  .trim();
const CSS = readFileSync(join(ROOT, 'assets', 'site.css'), 'utf8').replace(/\n\s*/g, '');
const meta = JSON.parse(readFileSync(join(ROOT, 'data', 'meta.json'), 'utf8'));
// Curated categories (scripts/categories.mjs). Optional: without the file the site builds with no category pages or alternatives.
let CATS = null;
try {
  CATS = JSON.parse(readFileSync(join(ROOT, 'data', 'categories.json'), 'utf8'));
} catch {}
const CAT_BY_SLUG = CATS ? Object.fromEntries(CATS.categories.map((c) => [c.slug, c])) : {};
const catPath = (slug) => `/categories/${slug}/`;
const ALT_LIMIT = 6; // most alternatives shown on an app page
// Short content hash of a file in assets/, used as ?v= so a changed script is never served from the browser or CDN cache.
const assetHash = (name) => createHash('sha256').update(readFileSync(join(ROOT, 'assets', name))).digest('hex').slice(0, 10);
let SEARCH_V = ''; // set in main(): hash of search.js + the search index, so browsers refetch both when either changes (the server caches them for days)
let HAS_LINUX = false; // set in main(): the header links to /linux/ only when at least one app has a Linux build
let RECS_BY_SLUG = new Map(); // filled in main(); lets pages link to other apps
let PUB_GROUPS = new Map(); // filled in main(): publisher key -> { name, slugs (sorted by app name) }, for "More from" links

// Publisher key and display name from the manifest's publisher ("Microsoft Corporation", "JetBrains s.r.o.", "KDE e.V.",
// "The Wireshark developer community, https://…"): text before a comma or URL, with legal-form suffixes dropped, so
// "Microsoft" and "Microsoft Corporation" land in one group.
const PUB_SUFFIX = /[\s,]+(corporation|corp\.?|inc\.?|incorporated|llc|l\.l\.c\.|ltd\.?|limited|pty|s\.r\.o\.|gmbh|ag|ab|e\.v\.|co\.?|pbc|s\.a\.|b\.v\.)$/i;
function publisherOf(rec) {
  let n = String(rec.publisher || '').split(/,|https?:\/\//)[0].trim();
  for (let prev; prev !== n; ) (prev = n), (n = n.replace(PUB_SUFFIX, '').trim());
  return n ? { key: n.toLowerCase(), name: n } : null;
}
const WHATSNEW = loadWhatsNew(); // our own summary of the latest release (config/whatsnew/<slug>.json), checked by scripts/validate.mjs
const FEATURES = loadFeatures();
// The Overview text: our own (config/features/<slug>.json "description") when written, else the publisher's.
const descOf = (rec) => FEATURES.get(rec.slug)?.description || rec.description;
// The Overview body: description paragraphs, then the feature notes, with the first mention of each app in the notes' "links"
// list linked to its page.
function overviewHtml(rec) {
  const feat = FEATURES.get(rec.slug);
  const html = `${paragraphs(descOf(rec) || rec.summary)}${feat ? `\n${featuresHtml(feat, { esc, code: withCode })}` : ''}`;
  const targets = (feat?.links || []).map((s) => RECS_BY_SLUG.get(s)).filter(Boolean).map((r) => ({ slug: r.slug, name: r.name }));
  return targets.length ? linkMentions(html, targets, rec.name, esc) : html;
} // hand-written notes inside Overview (config/features/<slug>.json), checked by scripts/validate.mjs
const WINGET_REPO = 'https://github.com/microsoft/winget-pkgs';
const PAGE_VERSIONS = 20; // versions rendered in HTML; the .json/.md twins carry everything we ingest
const OLD_SPLIT = 25; // an app with more than this many old versions gets its own old-versions page
const OLD_LISTED = 5; // old versions named (as plain text) on the main page of such an app
// Old versions: on the platform with the most, every listed version except that platform's latest (what its list shows).
const oldCountOf = (rec) => Math.max(0, ...[...new Set(rec.versions.map((v) => v.platform))].map((p) => rec.versions.filter((v) => v.platform === p).length - 1));
const oldPathOf = (rec) => (oldCountOf(rec) > OLD_SPLIT ? `/${rec.slug}/${rec.slug}-old-versions.html` : null);

// ------------------------------------------------------------------ helpers

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const withCode = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
// Row order of the "What the installer does" table (labels from lib/summary.mjs and requirementsOf). Unlisted labels go last.
const INSTALLER_ROW_ORDER = ['Package', 'Architectures', 'Minimum OS', 'Install scope', 'Installs', 'Admin rights', 'Silent install', 'Install modes', 'What it changes', 'File types', 'Link protocols', 'Commands', 'Also installs', 'Listed in Installed apps as', 'Packaged app', 'Dependencies', 'Updates itself', 'Upgrades', 'Uninstall', 'Checksum', 'Download size', 'Installed size'];
const trunc = (s, n) => {
  s = String(s).replace(/\s+/g, ' ').trim();
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1);
  return cut.slice(0, cut.lastIndexOf(' ') > n * 0.6 ? cut.lastIndexOf(' ') : cut.length).replace(/[,;:.\-–\s]+$/, '') + '…';
};
// Publisher release notes as HTML, keeping their own lines: "- ", "* " or "• " lines become a list, other lines short
// paragraphs (often headings such as "Fixed"). Cut after about max characters at a line break; cut is true when shortened.
const notesHtml = (raw, max) => {
  const lines = String(raw).split(/\r?\n/).map((l) => l.replace(/^#+\s*/, '').trim()).filter(Boolean);
  const out = [];
  let used = 0, cut = false, list = [];
  const flush = () => { if (list.length) out.push(`<ul>${list.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`); list = []; };
  for (const l of lines) {
    const item = /^[-*•]\s+/.test(l);
    let text = item ? l.replace(/^[-*•]\s+/, '') : l;
    if (used + text.length > max) {
      if (used > max * 0.5) { cut = true; break; }
      text = trunc(text, max - used); cut = true;
    }
    used += text.length;
    if (item) list.push(text);
    else { flush(); out.push(`<p>${esc(text)}</p>`); }
    if (cut) break;
  }
  flush();
  return { html: `<div class="notes">${out.join('')}</div>`, cut };
};
const jsonLd = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;
const write = (rel, content) => {
  const p = join(DIST, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, rel.endsWith('.html') ? protectVersions(content) : content); // versions with an "@" are kept out of Cloudflare's email protection
};
const link = (url, text, extra = '') => `<a href="${esc(url)}" rel="noopener"${extra}>${esc(text ?? url)}</a>`;
const safeId = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-');

const PLATFORM = { windows: 'Windows', macos: 'Mac', linux: 'Linux' }; // names shown on the pages
const svg = (d) => `<svg class="ico" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON_ROCKET = svg('<path d="M4.5 16.5c-1.5 1.3-2 5-2 5s3.7-.5 5-2c.7-.8.7-2.1-.1-2.9a2.2 2.2 0 0 0-2.9-.1z"/><path d="M12 15l-3-3a22 22 0 0 1 2-3.9A12.9 12.9 0 0 1 22 2c0 2.7-.8 7.5-6 11a22.4 22.4 0 0 1-4 2z"/><path d="M9 12H4s.6-3 2-4c1.6-1.1 5 0 5 0M12 15v5s3-.6 4-2c1.1-1.6 0-5 0-5"/>');
const ICON_UPDOWN = svg('<path d="M7 15l5 5 5-5M7 9l5-5 5 5"/>');
const ICON_COPY = svg('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>');
const ICON_EXTERNAL = svg('<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3"/>');
// The text behind the homepage "For Agents" menu. All three options use it exactly as written here.
const AGENT_PROMPT = `Read ${SITE.url}/llms.txt so I can ask you to find software to download.`;
const PLATFORM_PATH = { windows: '/windows/', macos: '/mac/', linux: '/linux/' }; // one listing page per platform
// Platform logos (inline SVG, drawn in the text colour) shown next to the download headings. The glyphs live in
// scripts/lib/platform-icons.mjs so the share images (scripts/og.mjs) draw the same ones.
const PLATFORM_ICON = Object.fromEntries(Object.entries(PLATFORM_PATHS).map(([p, g]) => [p,
  `<svg class="plat-icon" viewBox="0 0 24 24" width="22" height="22" ${g.stroke ? 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' : 'fill="currentColor"'} aria-hidden="true">${g.body}</svg>`]));
const OS_NAME = { windows: 'Windows', macos: 'macOS', linux: 'Linux' }; // names used in structured data and the Markdown/llms files
// Header links to the platform listings, drawn as the platform icons (name in aria-label and tooltip). Linux only when some app has it.
// Each glyph is cropped to its own bounds and drawn 18px tall, so the three icons share the same top and bottom line.
const NAV_ICON_H = 18;
const navIcon = (p) => {
  const g = PLATFORM_PATHS[p], [x, y, w, h] = g.box;
  const paint = g.stroke ? 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' : 'fill="currentColor"';
  return `<svg class="plat-icon" viewBox="${x} ${y} ${w} ${h}" width="${+(NAV_ICON_H * w / h).toFixed(1)}" height="${NAV_ICON_H}" ${paint} aria-hidden="true">${g.body}</svg>`;
};
const navPlatforms = () => ['windows', 'macos', ...(HAS_LINUX ? ['linux'] : [])]
  .map((p) => `<a href="${PLATFORM_PATH[p]}" class="nav-plat" aria-label="${OS_NAME[p]} apps" title="${OS_NAME[p]}">${navIcon(p)}</a>`).join('');
const platformList = (ps) => {
  const n = ps.map((p) => PLATFORM[p]);
  return n.length <= 2 ? n.join(' & ') : `${n.slice(0, -1).join(', ')} & ${n.at(-1)}`;
};
const FORMAT = { dmg: 'DMG', pkg: 'PKG', tar: 'TAR', unknown: '—', exe: 'EXE', nullsoft: 'NSIS', inno: 'Inno Setup', wix: 'MSI (WiX)', msi: 'MSI', burn: 'Burn', msix: 'MSIX', appx: 'APPX', zip: 'ZIP', portable: 'Portable', pwa: 'PWA', flatpak: 'Flatpak', swu: 'SWUpdate package', sit: 'StuffIt archive (.sit)', hqx: 'BinHex archive (.hqx)' };
const SCOPE = { user: 'Per user', machine: 'All users' };
const ARCH_ORDER = ['universal', 'x64', 'arm64', 'x86', 'arm', 'neutral'];
const ARCH = { x64: 'x64 (64-bit)', x86: 'x86 (32-bit)', arm64: 'ARM64', arm: 'ARM', neutral: 'Any' };
const PRICE_LABEL = {
  'open-source': 'Free and open source',
  freeware: 'Freeware',
  'free-to-download': 'Free to download (may offer paid tiers)',
  paid: 'Paid (free trial available)',
};
const isFree = (rec) => !['unknown', 'paid'].includes(rec.pricing.status);

// Display order of the downloads of one version when a source offers several (Live editions first, then Push downloads).
const VARIANT_ORDER = ['Live Suite', 'Live Standard', 'Live Intro', 'Live Lite', 'Free Trial', 'Live', 'Live LE', 'Push 3 update', 'Push 3 recovery image', 'Push USB audio driver', 'Push legacy audio driver', 'Push 3 GPL source code'];
const sortInstallers = (list) =>
  [...list].sort(
    (a, b) =>
      ARCH_ORDER.indexOf(a.architecture) - ARCH_ORDER.indexOf(b.architecture) ||
      (a.variant ? VARIANT_ORDER.indexOf(a.variant) : 0) - (b.variant ? VARIANT_ORDER.indexOf(b.variant) : 0) ||
      a.type.localeCompare(b.type) ||
      (a.scope || '').localeCompare(b.scope || '') ||
      (a.locale || '').localeCompare(b.locale || ''),
  );
const gh = (commit, path) => `${WINGET_REPO}/tree/${commit}/${path}`;

function paragraphs(text) {
  const out = [];
  let para = [];
  let bullets = [];
  const flushP = () => para.length && (out.push(`<p>${esc(para.join(' '))}</p>`), (para = []));
  const flushB = () => bullets.length && (out.push(`<ul class="clean">${bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>`), (bullets = []));
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line) (flushP(), flushB());
    else if (/^[-*•]\s+/.test(line)) (flushP(), bullets.push(line.replace(/^[-*•]\s+/, '')));
    else (flushB(), para.push(line));
  }
  flushP();
  flushB();
  return out.join('\n');
}

const joinList = (a) => (a.length <= 1 ? a.join('') : a.length === 2 ? a.join(' and ') : `${a.slice(0, -1).join(', ')}, and ${a.at(-1)}`);

// ------------------------------------------------------------------ license type

// Classifies a declared license by fixed rules. Only licenses we recognise get a family; anything else gets none (we do not guess).
const FAMILY = {
  permissive: ['Permissive', 'Few conditions on reuse; the copyright notice has to stay.'],
  weak: ['Weak copyleft', 'Changes to the licensed files must be shared under the same license.'],
  strong: ['Strong copyleft', 'Software built on it must be shared under the same license.'],
  network: ['Network copyleft', 'Like the GPL, and it also applies when the software is offered over a network.'],
};
function familyOf(token) {
  const t = token.trim().replace(/\s+License$/i, '').replace(/-(only|or-later)$/i, '').replace(/^GPLv(\d)$/i, 'GPL-$1.0');
  if (/^(MIT|BSD-\d-Clause|Apache-2\.0|ISC|PostgreSQL|PSF-2\.0|Zlib)$/i.test(t)) return 'permissive';
  if (/^AGPL/i.test(t)) return 'network';
  if (/^(LGPL|MPL|EPL)/i.test(t)) return 'weak';
  if (/^GPL/i.test(t)) return 'strong';
  return null;
}
/** { kind, text, note } for the Details row, or null. */
function licenseType(rec) {
  const status = rec.pricing.status;
  if (status === 'unknown') return null;
  if (status !== 'open-source') return { text: status === 'freeware' ? 'Proprietary · Freeware' : status === 'paid' ? 'Proprietary · Paid' : 'Proprietary', note: null };
  const toks = String(rec.license.spdx || rec.license.name).split(/\s+(?:AND|OR|or|and)\s+/);
  const fams = toks.map(familyOf);
  if (fams.every(Boolean) && new Set(fams).size === 1) return { text: `Open source · ${FAMILY[fams[0]][0]}`, note: FAMILY[fams[0]][1] };
  return { text: 'Open source', note: null };
}

// ------------------------------------------------------------------ layout

// Every absolute http(s) link leaves the site, so it opens in a new tab. rel stays noopener.
const openExternalInNewTab = (html) =>
  html.replace(/<a (?![^>]*\btarget=)([^>]*\bhref="https?:\/\/[^"]*"[^>]*)>/g, (m, attrs) =>
    `<a target="_blank" ${/\brel="[^"]*noopener/.test(attrs) ? attrs : `${attrs} rel="noopener"`}>`,
  );
const layout = (opts) => openExternalInNewTab(layoutRaw(opts));

// Share image tags. `image` = { url, alt } (absolute URL, 1200x630 PNG); pages without one keep the small summary card.
const imageMeta = (image) => image
  ? `<meta property="og:image" content="${esc(image.url)}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(image.alt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${esc(image.url)}">
<meta name="twitter:image:alt" content="${esc(image.alt)}">`
  : '<meta name="twitter:card" content="summary">';

// Small marks for the verification byline (decorative; the name follows each one).
const ICON_CLAUDE = '<svg class="ck-ico" viewBox="0 0 24 24" aria-hidden="true"><g stroke="#d97757" stroke-width="2.6" stroke-linecap="round"><path d="M12 3v6M12 15v6M3 12h6M15 12h6M5.6 5.6l4.2 4.2M14.2 14.2l4.2 4.2M18.4 5.6l-4.2 4.2M9.8 14.2l-4.2 4.2"/></g></svg>';
const ICON_MALWARE = '<svg class="ck-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l8 3v6.2c0 5-3.4 8.4-8 9.8-4.6-1.4-8-4.8-8-9.8V5.5l8-3z" fill="#2f855a"/><path d="M8.5 12.2l2.4 2.4 4.6-4.8" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_VT = '<svg class="ck-ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="4" fill="#394eff"/><path d="M8 7l6 5-6 5" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// AI menu on app pages: small monochrome marks for each item (decorative; each item is named in text).
const aiIco = (inner, fill = false) => `<svg class="ai-s${fill ? ' f' : ''}" viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`; // stroke and size come from .ai-s in site.css
const AI_ICON = {
  copy: aiIco('<rect x="8" y="3" width="8" height="4" rx="1"/><path d="M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/>'),
  md: aiIco('<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 15V9l2.5 3L11 9v6M16 9v6M14 13l2 2 2-2"/>'),
  json: aiIco('<path d="M8 4c-2 0-2 1.5-2 3s0 3-2 5c2 2 2 3.5 2 5s0 3 2 3M16 4c2 0 2 1.5 2 3s0 3 2 5c-2 2-2 3.5-2 5s0 3-2 3"/>'),
  chatgpt: aiIco('<path d="M12 3.5a4 4 0 0 1 4 4v3l-4 2.3-4-2.3v-3a4 4 0 0 1 4-4zM19.4 8.3a4 4 0 0 1 0 5.6l-2.6 1.5-4-2.3V8.5l2.6-1.5a4 4 0 0 1 4 1.3zM16.8 18.5a4 4 0 0 1-5.6 1.5l-2.6-1.5v-4.6l4-2.3 4 2.3v3a4 4 0 0 1 .2 1.6zM4.6 15.7a4 4 0 0 1 0-5.6l2.6-1.5 4 2.3v4.6l-2.6 1.5a4 4 0 0 1-4-1.3z"/>'),
  claude: aiIco('<path d="M12 3v6M12 15v6M3 12h6M15 12h6M5.6 5.6l4.2 4.2M14.2 14.2l4.2 4.2M18.4 5.6l-4.2 4.2M9.8 14.2l-4.2 4.2"/>'),
  perplexity: aiIco('<path d="M12 2v20M5 6h14M5 6v8l7-6 7 6V6M5 14l7 6 7-6M5 14v4M19 14v4"/>'),
  gemini: aiIco('<path d="M12 2c.6 5.4 4.6 9.4 10 10-5.4.6-9.4 4.6-10 10-.6-5.4-4.6-9.4-10-10 5.4-.6 9.4-4.6 10-10z"/>', true),
  chevron: aiIco('<path d="M6 9l6 6 6-6"/>'),
};
// The "Copy for AI" split button and its menu. Every AI option uses the same prompt: read this app's Markdown file.
const aiMenu = (rec) => {
  const md = `${SITE.url}/${rec.slug}/${rec.slug}.md`;
  const prompt = `Read ${md} so I can ask you questions about ${rec.name}: its versions, downloads, checksums and license.`;
  const q = encodeURIComponent(prompt);
  const item = ({ ico, title, desc, href, copy, ext }) => {
    const inner = `<span class="ai-ico">${AI_ICON[ico]}</span><span class="ai-txt"><span class="ai-t${ext ? ' x' : ''}"><span class="lbl">${esc(title)}</span></span><span class="ai-d">${esc(desc)}</span></span>`;
    return href
      ? `<a role="menuitem" class="ai-item" href="${esc(href)}" target="_blank" rel="noopener"${copy ? ' data-copy data-keep' : ''} data-t="ai" data-slot="ai-${ico}">${inner}</a>`
      : `<button type="button" role="menuitem" class="ai-item" data-copy data-t="ai" data-slot="ai-${ico}">${inner}</button>`;
  };
  return `<div class="ai-menu" data-prompt="${esc(prompt)}">
<button type="button" class="ai-main" data-copy data-t="ai" data-slot="ai-button">${AI_ICON.copy}<span class="lbl">Copy for AI</span></button><button type="button" class="ai-toggle" aria-haspopup="menu" aria-expanded="false" aria-controls="ai-pop" aria-label="More ways to use this page with AI">${AI_ICON.chevron}</button>
<div class="ai-pop" id="ai-pop" role="menu" aria-label="Use this page with AI" hidden>
${[
  item({ ico: 'copy', title: 'Copy for AI', desc: 'Copy a prompt that points your AI to this page' }),
  item({ ico: 'md', title: 'View as Markdown', desc: 'This page as plain text for AI', href: `/${rec.slug}/${rec.slug}.md`, ext: true }),
  item({ ico: 'json', title: 'View as JSON', desc: 'The full record for tools and scripts', href: `/${rec.slug}/${rec.slug}.json`, ext: true }),
  item({ ico: 'chatgpt', title: 'Open in ChatGPT', desc: `Ask questions about ${rec.name}`, href: `https://chatgpt.com/?q=${q}`, ext: true }),
  item({ ico: 'claude', title: 'Open in Claude', desc: `Ask questions about ${rec.name}`, href: `https://claude.ai/new?q=${q}`, ext: true }),
  item({ ico: 'perplexity', title: 'Open in Perplexity', desc: `Ask questions about ${rec.name}`, href: `https://www.perplexity.ai/search?q=${q}`, ext: true }),
  // Gemini has no supported way to prefill a prompt from a link, so this copies the prompt and opens Gemini to paste it.
  item({ ico: 'gemini', title: 'Open in Gemini', desc: 'Copies the prompt; paste it in Gemini', href: 'https://gemini.google.com/app', copy: true, ext: true }),
].join('\n')}
</div>
</div>`;
};
// Menu behavior: open/close, arrow keys, Escape, and copying. A copy item that is also a link (Gemini) copies, then opens.
const AI_MENU_JS = `(()=>{const m=document.querySelector('.ai-menu');if(!m)return;const t=m.querySelector('.ai-toggle'),p=m.querySelector('.ai-pop'),items=()=>[...p.querySelectorAll('.ai-item')];
const open=(v,focus)=>{p.hidden=!v;t.setAttribute('aria-expanded',String(v));if(v&&focus)items()[0].focus()};
t.addEventListener('click',(e)=>{e.stopPropagation();open(p.hidden)});
t.addEventListener('keydown',(e)=>{if(e.key==='ArrowDown'||e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();open(true,true)}});
document.addEventListener('click',(e)=>{if(!p.hidden&&!m.contains(e.target))open(false)});
m.addEventListener('keydown',(e)=>{if(p.hidden)return;const l=items(),i=l.indexOf(document.activeElement);if(e.key==='Escape'){open(false);t.focus()}else if(e.key==='ArrowDown'){e.preventDefault();l[(i+1)%l.length].focus()}else if(e.key==='ArrowUp'){e.preventDefault();l[(i-1+l.length)%l.length].focus()}else if(e.key==='Tab')open(false)});
const copy=(txt,ok)=>{const fb=()=>{const a=document.createElement('textarea');a.value=txt;a.style.position='fixed';a.style.opacity='0';document.body.appendChild(a);a.select();try{if(document.execCommand('copy'))ok()}catch(_){}a.remove()};if(navigator.clipboard&&window.isSecureContext)navigator.clipboard.writeText(txt).then(ok,fb);else fb()};
m.addEventListener('click',(e)=>{const b=e.target.closest('[data-copy]');if(!b)return;const l=b.querySelector('.lbl'),old=l.textContent;copy(m.dataset.prompt,()=>{l.textContent='Copied';setTimeout(()=>{l.textContent=old;if(!b.hasAttribute('data-keep'))open(false)},1200)})})})();`;

// `notice` (trusted HTML) puts a grey bar at the top of the header (sticky on every page but home), so it stays in view while scrolling.
const NOTICE_MORE = 'Everyversion.net provides software version history, official publisher download links, VirusTotal security reports, and cryptographic checksum verification to help users make informed and safer software-download decisions. Learn how we check every download in our <a href="/security/">Security and Trust Center</a>.';
const NOTICE = '<span aria-hidden="true">✓</span> Official download links only. We host no files.';
function layoutRaw({ title, description, path, body, ld = [], alternates = '', noindex = false, image = null, notice = NOTICE }) {
  const canonical = `${SITE.url}${path}`;
  const isHome = path === '/'; // the home page keeps its own header and its big search box
  return `<!doctype html>
<html lang="en-US"${isHome ? '' : ` class="has-sticky${notice ? ' has-notice' : ''}"`}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(canonical)}">
${noindex ? '<meta name="robots" content="noindex,follow">\n' : ''}${alternates}<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE.name}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:locale" content="en_US">
${imageMeta(image)}
<meta name="color-scheme" content="light dark">
<link rel="preload" href="/fonts/geist.woff2" as="font" type="font/woff2" crossorigin>
<link rel="icon" type="image/x-icon" href="https://everyversion.net/favicon.ico" sizes="48x48">
<link rel="icon" type="image/png" sizes="48x48" href="/favicon-48x48.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<script>try{var t=localStorage.getItem('theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}</script>
<style>${CSS}</style>
${ld.map(jsonLd).join('\n')}
${isHome ? '' : `<script src="/search.js?v=${SEARCH_V}" defer></script>\n`}<script src="/t.js?v=${assetHash('t.js')}" defer></script>
</head>
<body>
<header class="site-header${isHome ? '' : ' sticky'}">${notice ? `<details class="notice-bar"><summary><span class="wrap">${notice}<svg class="nb-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></span></summary><div class="wrap nb-more">${NOTICE_MORE}</div></details>` : ''}<div class="wrap hdr">
<a class="brand" href="/" aria-label="Everyversion home">${LOGO}</a>${isHome ? '' : `
<form class="header-search" role="search" action="/">
<label class="sr" for="hq">Search apps</label>
<input id="hq" type="search" placeholder="Search apps" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="hsuggest" aria-autocomplete="list" aria-haspopup="listbox">
<ul id="hsuggest" class="suggest" role="listbox" aria-label="Matching apps" hidden></ul>
</form>`}
<nav aria-label="Site">${navPlatforms()}<a href="/about/" class="nav-about">About</a><a href="https://github.com/cristiangguasch/everyversion" class="nav-plat nav-gh" aria-label="Everyversion on GitHub" title="GitHub"><svg class="plat-icon" viewBox="0 0 16 16" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg></a><button type="button" class="theme-btn" id="theme-btn" aria-label="Switch between light and dark mode" title="Light / dark mode"><svg class="i-moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg><svg class="i-sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg></button></nav>
</div></header>
<script>document.getElementById('theme-btn').addEventListener('click',function(){var r=document.documentElement,d=r.dataset.theme?r.dataset.theme==='dark':matchMedia('(prefers-color-scheme:dark)').matches,n=d?'light':'dark';r.dataset.theme=n;try{localStorage.setItem('theme',n)}catch(e){}})</script>
<main><div class="wrap">
${body}
</div></main>
<footer class="site-footer"><div class="wrap"><p>We host no installers, we <a href="/legal/cookies/">use no cookies</a>, and we’re not affiliated with any software publisher.${logoDevCredit(body)}</p><nav aria-label="More"><a href="/categories/">Software</a><a href="/api/">API</a><a href="/about/">About</a><a href="/contact/">Contact</a><a href="/security/">Security</a><a href="/legal/">Legal</a><a href="/statistics/">Stats</a><a href="/legal/privacy/">Privacy</a><a href="/legal/terms/">Terms</a></nav></div></footer>
</body>
</html>
`;
}


// App icons fetched by scripts/icons.mjs (data/icons/<file>, index in data/icons.json). Apps without an entry show no icon.
let ICONS = {};
try {
  ICONS = JSON.parse(readFileSync(join(ROOT, 'data', 'icons.json'), 'utf8'));
} catch {}
// Share images made by scripts/og.mjs (data/og/<slug>.png, index in data/og.json). Apps without one keep the small card.
let OG = {};
try {
  OG = JSON.parse(readFileSync(join(ROOT, 'data', 'og.json'), 'utf8'));
} catch {}
// Screenshots from Flathub, or the Microsoft Store for apps without Flathub ones (scripts/screenshots.mjs: data/screenshots/<slug>/screenshot-NN.webp, index in data/screenshots.json).
let SHOTS = {};
try {
  SHOTS = JSON.parse(readFileSync(join(ROOT, 'data', 'screenshots.json'), 'utf8'));
} catch {}
const shotsOf = (rec) => (SHOTS[rec.slug]?.items || []).filter((it) => existsSync(join(ROOT, 'data', 'screenshots', rec.slug, it.file)));
// Which build the screenshots show, and who to credit.
// The page only says which system the screenshots show; the source (Flathub, the Microsoft Store or a README, the publisher) is never named on
// the site. README and publisher screenshots can show any system, so their line names none.
const shotFrom = (rec) => {
  const src = SHOTS[rec.slug]?.source;
  const f = src === 'github-readme' || src === 'publisher' ? {} : src === 'microsoft-store' ? { os: 'Windows', platform: 'windows' } : { os: 'Linux', platform: 'linux' };
  return { ...f, line: f.os ? `Screenshots of the ${f.os} version.` : `Screenshots of ${rec.name}.` };
};
const shotUrl = (rec, it) => `/${rec.slug}/${it.file}?v=${SHOTS[rec.slug].hash.slice(0, 8)}`;
const CHEVRON = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
function shotsHtml(rec) {
  const items = shotsOf(rec);
  if (!items.length) return '';
  const n = items.length;
  return `<section id="screenshots" aria-label="Screenshots">
<div class="shots" data-shots>
<button type="button" class="shots-btn shots-prev" aria-label="Previous screenshots" hidden>${CHEVRON('M15 6l-6 6 6 6')}</button>
<ul class="shots-track">
${items.map((it, i) => `<li><a class="shot" href="${shotUrl(rec, it)}"${it.caption ? ` data-caption="${esc(it.caption)}"` : ''}><img src="${shotUrl(rec, it)}" width="${it.width}" height="${it.height}" alt="${esc(it.caption || `${rec.name} screenshot ${i + 1} of ${n}`)}" loading="lazy" decoding="async"></a></li>`).join('\n')}
</ul>
<button type="button" class="shots-btn shots-next" aria-label="Next screenshots"${n > 3 ? '' : ' hidden'}>${CHEVRON('M9 6l6 6-6 6')}</button>
</div>
<p class="shots-credit">${esc(shotFrom(rec).line)}</p>
</section>`;
}
const ogImage = (rec) => OG[rec.slug] && existsSync(join(ROOT, 'data', 'og', `${rec.slug}.png`))
  ? { url: `${SITE.url}/${rec.slug}/og.png?v=${OG[rec.slug].hash.slice(0, 8)}`, alt: `${rec.name} on ${SITE.name}` }
  : null;
// VirusTotal results (scripts/virustotal.mjs). Keyed by SHA-256. Absent = not looked up yet; nothing is ever guessed.
let VT = {};
try {
  VT = JSON.parse(readFileSync(join(ROOT, 'data', 'virustotal.json'), 'utf8'));
} catch {}
const vtUrl = (sha) => `https://www.virustotal.com/gui/file/${sha}`;
// Malware check (scripts/hashfeeds.mjs): every file of every version looked up by SHA-256 on MalwareBazaar (known malware
// samples) and CIRCL hashlookup (known files). Keyed by SHA-256. Absent = not looked up yet.
let SCANS = {};
try {
  SCANS = JSON.parse(readFileSync(join(ROOT, 'data', 'scans.json'), 'utf8'));
} catch {}
// Listings reviewed by hand (config/scan-overrides.json): a reviewed false positive is still shown, with its note,
// but no longer lowers the rating.
let SCAN_OVERRIDES = {};
try {
  SCAN_OVERRIDES = JSON.parse(readFileSync(join(ROOT, 'config', 'scan-overrides.json'), 'utf8'));
} catch {}
const mbUrl = (sha) => `https://bazaar.abuse.ch/sample/${sha}/`;
// { listed, checked_at, circl } once MalwareBazaar was asked; null before. Only a MalwareBazaar listing counts:
// CIRCL's "known file" is shown for reference and never changes a rating.
const malwareOf = (sha) => {
  const s = sha ? SCANS[String(sha).toLowerCase()] : null;
  if (!s?.malwarebazaar) return null;
  const review = s.malwarebazaar.found ? SCAN_OVERRIDES[String(sha).toLowerCase()] || null : null;
  // counts: a listing that has not been reviewed as a false positive (only these lower a rating)
  return { listed: !!s.malwarebazaar.found, counts: !!s.malwarebazaar.found && review?.verdict !== 'false-positive', review, checked_at: s.malwarebazaar.checked_at, mb: s.malwarebazaar, circl: s.circl || null };
};
const malwareCell = (sha) => {
  const m = malwareOf(sha);
  if (!m) return '<span class="host">Not checked yet</span>';
  if (m.listed && !m.counts) return `Listed on MalwareBazaar, reviewed: false positive<span class="host">${esc(m.review.note)} Reviewed ${esc(m.review.reviewed_at)} · <a href="${esc(mbUrl(String(sha).toLowerCase()))}" rel="noopener nofollow">MalwareBazaar record</a></span>`;
  if (m.listed) return `<strong>Listed on MalwareBazaar</strong><span class="host"><a href="${esc(mbUrl(String(sha).toLowerCase()))}" rel="noopener nofollow">Open the record</a> · ${esc(m.checked_at)}</span>`;
  return `Not listed<span class="host">MalwareBazaar${m.circl?.found ? ' · known file on CIRCL' : ''} · ${esc(m.checked_at)}</span>`;
};
// JSON twin: malware check per SHA-256 of every listed file, with the sources and dates as stored.
const malwareTwin = (rec) => {
  const out = {};
  for (const v of rec.versions) for (const i of v.installers) {
    const sha = (i.sha256 || ownSha(rec.slug, i) || '').toLowerCase();
    const m = malwareOf(sha);
    if (m && !out[sha]) out[sha] = { malwarebazaar: { listed: m.listed, checked_at: m.checked_at, ...(m.listed ? { url: mbUrl(sha), tags: m.mb.tags || [], first_seen: m.mb.first_seen || null } : {}), ...(m.review ? { review: { verdict: m.review.verdict, reviewed_at: m.review.reviewed_at, note: m.review.note } } : {}) }, ...(m.circl ? { circl_hashlookup: { known: !!m.circl.found, checked_at: m.circl.checked_at } } : {}) };
  }
  return Object.keys(out).length ? { malware_check: { about: `${SITE.url}/about/#malware-check`, files: out } } : {};
};
const malwareText = (sha) => {
  const m = malwareOf(sha);
  if (!m) return 'not checked yet';
  if (m.listed && !m.counts) return `listed on MalwareBazaar (${mbUrl(String(sha).toLowerCase())}), REVIEWED ${m.review.reviewed_at} as a false positive: ${m.review.note}`;
  return m.listed
    ? `LISTED on MalwareBazaar (${mbUrl(String(sha).toLowerCase())}${m.mb.tags?.length ? `; tags: ${m.mb.tags.join(', ')}` : ''}; first seen ${m.mb.first_seen || 'unknown'}), checked ${m.checked_at}`
    : `not listed on MalwareBazaar${m.circl?.found ? '; known file on CIRCL hashlookup' : ''}, checked ${m.checked_at}`;
};
// What changed about each app's files over time, from our own checks (scripts/integrity.mjs): signer and signature changes,
// files replaced behind the same address, checksum mismatches, plus when we first checked and how often.
const INTEGRITY = existsSync(join(ROOT, 'data', 'integrity.json')) ? JSON.parse(readFileSync(join(ROOT, 'data', 'integrity.json'), 'utf8')) : {};
// Per-installer results of our own checks, by app slug then download URL (filled by mergeVerification).
const VERIF_FILES = new Map();

// Download URLs known to be gone (HTTP 404/410): from scripts/linkcheck.mjs (data/links.json) and from installer downloads that
// scripts/verify.mjs could not fetch because of a 404. The buttons for these URLs are disabled (see deadBtn). A URL that the
// link check now sees as alive is never treated as dead, so a file that comes back is enabled again.
const DEAD_LINKS = (() => {
  const out = new Map();
  const alive = new Set();
  try {
    for (const [u, v] of Object.entries(JSON.parse(readFileSync(join(ROOT, 'data', 'links.json'), 'utf8')))) {
      const [st, day] = String(v).split(':');
      if (st === '404' || st === '410') out.set(u, { status: Number(st), checked: day });
      else if (Number(st) >= 200 && Number(st) < 400) alive.add(u);
    }
  } catch {}
  try {
    for (const r of Object.values(JSON.parse(readFileSync(join(ROOT, 'data', 'verification.json'), 'utf8')))) {
      for (const i of [...(r.installers || []), ...(r.installers_attempted || [])]) {
        const m = /returned error: (404|410)\b/.exec(i.error || '');
        if (m && !alive.has(i.url) && !out.has(i.url)) out.set(i.url, { status: Number(m[1]), checked: r.checked_at });
      }
    }
  } catch {}
  return out;
})();
const deadOf = (i) => DEAD_LINKS.get(i.url);
// A hash we computed ourselves when the source lists none (scripts/verify.mjs, for the newest version).
const ownSha = (slug, i) => (i.sha256 ? null : VERIF_FILES.get(slug)?.get(i.url)?.computed_sha256 || null);
const deadDay = (d) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
// A disabled stand-in for the Download button: the publisher's link answers 404/410, so there is nothing to download.
const deadBtn = (i, cls) => {
  const d = deadOf(i);
  // The wrapper takes the hover, focus and tap (a disabled button receives none of them) and shows the tooltip from data-tip.
  return `<span class="dead-tip" tabindex="0" data-tip="Download Unavailable"><button type="button" class="${cls} is-dead" disabled aria-disabled="true" aria-label="Download ${esc(i.filename)}: unavailable, the link returns HTTP ${d.status}">Download</button></span>`;
};

// ------------------------------------------------------------------ verification (level 1)

// data/verification.json is written by scripts/verify.mjs. Apps without an entry stay at level 0 and show no name.
function mergeVerification(recs) {
  const file = join(ROOT, 'data', 'verification.json');
  let results = {};
  try {
    results = JSON.parse(readFileSync(file, 'utf8'));
  } catch {}
  for (const rec of recs) {
    const r = results[rec.slug];
    if (!r?.installers?.length) continue;
    const it = r.installers;
    // Stale guard: results only count while they cover exactly the files now listed as latest (a fixed URL can serve a new file).
    if (!isFullyChecked(rec, r)) {
      console.warn(`stale verification ignored for ${rec.slug}: the latest installers changed since they were checked`);
      continue;
    }
    const hashed = it.filter((i) => i.hash !== 'download-failed');
    const hash = { total: it.length, match: it.filter((i) => i.hash === 'match').length, mismatch: it.filter((i) => i.hash === 'MISMATCH').length, no_upstream: it.filter((i) => i.hash === 'no-upstream-hash').length };
    const sig = {
      valid: it.filter((i) => i.signature.status === 'valid').length,
      unsigned: it.filter((i) => i.signature.status === 'unsigned').length,
      invalid: it.filter((i) => i.signature.status === 'invalid').length,
      not_applicable: it.filter((i) => i.signature.status === 'not-applicable').length,
    };
    VERIF_FILES.set(rec.slug, new Map(it.map((i) => [i.url, i])));
    const hashDone = hashed.length > 0;
    const sigDone = it.some((i) => i.signature.tool);
    rec.verification = {
      level: hashDone ? 1 : 0,
      label: hashDone
        ? `Hashes re-computed from the publisher’s download: ${hash.match} of ${hash.total} installers match the upstream manifest.`
        : rec.verification.label,
      checks: { hash_in_manifest: true, hash_recomputed: hashDone, signature_checked: sigDone },
      checked_at: r.checked_at,
      summary: { hash, signature: sig },
    };
  }
}

// ------------------------------------------------------------------ app page

function installerTable(installers, platform = 'windows', ver = '', slug = '') {
  const mac = platform === 'macos';
  const rows = sortInstallers(mergeSameFile(installers))
    .map(
      (i) => `<tr>
<td>${i.variant ? `${esc(i.variant)}<span class="host">${esc(archLabel(i))}</span>` : esc(archLabel(i))}</td>
<td>${esc(fmtOf(i))}${i.nested_type ? `<span class="host">in ${esc(FORMAT[i.nested_type] || i.nested_type)}</span>` : ''}</td>
${mac ? '' : `<td>${esc(scopeLabel(i) || '—')}${localeLabel(i) ? `<span class="host">${esc(localeLabel(i))}</span>` : ''}</td>
`}${mac ? `<td>${esc(i.min_os_version ? `macOS ${i.min_os_version}+` : '—')}</td>
<td><span class="fn">${esc(i.filename)}</span>${i.version ? `<span class="host">version ${esc(i.version)}</span>` : ''}<span class="host">${esc(i.host)}</span></td>
` : ''}<td>${i.sha256 || ownSha(slug, i) ? `<code class="hash">${esc(i.sha256 || ownSha(slug, i))}</code>${i.sha256 ? '' : '<span class="host">Computed by us</span>'}` : '<span class="host">Not provided</span>'}</td>
<td>${i.sha256 || ownSha(slug, i) ? malwareCell(i.sha256 || ownSha(slug, i)) : '<span class="host">No checksum to look up</span>'}</td>
<td>${deadOf(i) ? `${deadBtn(i, 'btn')}<span class="host">Link returns ${deadOf(i).status}</span>` : `<a class="btn" href="${esc(i.url)}" rel="noopener nofollow" data-t="download" data-slot="version" data-pl="${platform}" data-ar="${esc(i.architecture)}" data-ty="${esc(i.type)}" data-h="${esc(i.host)}"${ver ? ` data-v="${esc(ver)}"` : ''} aria-label="Download ${esc(i.filename)} from ${esc(i.host)}">Download</a>`}</td>
</tr>`,
    )
    .join('\n');
  return `<div class="scroll"><table>
<thead><tr><th scope="col">Architecture</th><th scope="col">Format</th>${mac ? '<th scope="col">Requires</th><th scope="col">File &amp; source</th>' : '<th scope="col">Scope</th>'}<th scope="col">SHA-256</th><th scope="col"><a href="/about/#malware-check">Malware check</a></th><th scope="col"><span class="sr">Download</span></th></tr></thead>
<tbody>
${rows}
</tbody></table></div>`;
}

// How Flathub verified the publisher, in words (website: proved control of the app id's domain; login: a GitHub/GitLab/... account; manual: Flathub staff).
const flathubVerifiedText = (f) => {
  const v = f.verification || {};
  const how = v.method === 'website' ? `by proving control of ${v.website || 'the publisher’s website'}` : v.method === 'login_provider' ? `through a ${v.login_provider || 'code host'} login${v.login_name ? ` (${v.login_name})` : ''}` : v.method === 'manual' ? 'manually by Flathub' : '';
  return `Publisher verified on Flathub${how ? ` ${how}` : ''}${v.verified_on ? `, ${v.verified_on}` : ''}`;
};
// Shown for every Flathub app without the verified badge.
const flathubUnverifiedText = (f) => `The ownership of the ${f.app_id} app ID has not been verified and it may be a community package.`;
// After a rename the H1 and <title> carry the old name too: "Letos (formerly SQLiteStudio)". The slug never changes.
const nameWithFormer = (rec) => (rec.formerly ? `${rec.name} (formerly ${rec.formerly})` : rec.name);
const pinCmd = (rec, v) => (rec.ids.winget && !v.from_feed && !v.winget_removed ? `winget install --id ${v.winget_id || rec.ids.winget} --version ${v.version} --exact` : null);

const PLAT_ORDER = ['windows', 'macos', 'linux'];
const platsOf = (rec) => PLAT_ORDER.filter((p) => rec.platforms.includes(p));
const versionsOf = (rec, p) => rec.versions.filter((v) => v.platform === p);
const provOf = (rec, p) => rec.provenance.find((e) => e.platform === p);
// A supplement feed's entry for this platform (scripts/lib/supplement.mjs): versions the publisher lists that winget or Homebrew lack.
const feedOf = (rec, p) => rec.provenance.find((e) => e.platform === p && e.source === 'custom' && e.supplement);
const FEED_NAME = { jetbrains: 'JetBrains’ release feed', 'glazewm-macos': 'GlazeWM’s GitHub releases' };
const feedName = (e) => FEED_NAME[e?.source_id] || 'the publisher’s release feed';
const mainSourceName = (rec, p) => (provOf(rec, p)?.source === 'winget-pkgs' ? 'winget-pkgs' : 'the Homebrew cask');
const isCustom = (e) => e?.source === 'custom';
const isFlathub = (e) => e?.source === 'flathub';
const sourceName = (e) => (isCustom(e) ? 'publisher release feed' : isFlathub(e) ? 'Flathub' : e.source === 'winget-pkgs' ? 'winget-pkgs' : 'Homebrew cask');
const sourceTree = (e) => (isCustom(e) || isFlathub(e) ? e.repo : e.source === 'winget-pkgs' ? `${WINGET_REPO}/tree/${e.commit}/${e.path}` : `${CASK_REPO}/blob/${e.commit}/${e.path}`);
const sourceHistory = (e) => (isCustom(e) || isFlathub(e) ? e.repo : e.source === 'winget-pkgs' ? `${WINGET_REPO}/tree/master/${e.path}` : `${CASK_REPO}/commits/master/${e.path}`);
// Download format shown to people: .tgz files are compressed tar archives.
const fmtOf = (i) => (i.type === 'tar' && /\.t(ar\.)?gz$/i.test(i.filename || '') ? 'TGZ (compressed tar)' : FORMAT[i.type] || i.type.toUpperCase());
// Icon URLs carry a short hash of the icon file (?v=...). The server lets browsers and the CDN keep images for 30 days, so a replaced icon
// would otherwise stay stale; a new hash is a new URL.
// Logo.dev's free plan asks for a credit link where its logos appear. Only an app page whose own icon (the big
// class="app-icon" image at the top) comes from Logo.dev (scripts/logodevicons.mjs) carries it; small icons in
// alternatives, listings and search suggestions do not add it.
const logoDevCredit = (body) => {
  const m = /<img class="app-icon[^"]*" src="\/([^/"]+)\/icon\./.exec(body);
  return m && ICONS[m[1]]?.source === 'logo-dev' ? ' This app’s icon: <a href="https://logo.dev" rel="noopener">Logos provided by Logo.dev</a>.' : '';
};
const iconHash = (slug) => (ICONS[slug]?.sha256 || '').slice(0, 8);
const iconSrc = (slug, ext) => `/${slug}/icon.${ext}${iconHash(slug) ? `?v=${iconHash(slug)}` : ''}`;
// Card for the app grids: the icon (when we have one) beside name, publisher and version line.
const gridIcon = (r) => {
  const icon = ICONS[r.slug];
  return icon ? `<img class="card-icon${icon.source === 'macos-app-bundle' ? ' app-icon-native' : ''}" src="${iconSrc(r.slug, icon.ext)}" width="40" height="40" alt="${esc(r.name)} icon" loading="lazy" decoding="async">` : '';
};
// Version line for a grid card: platform logo + version, one pair per platform.
const gridVersions = (r, plats) =>
  plats.map((p) => `<span class="ver" title="${esc(PLATFORM[p])}">${PLATFORM_ICON[p] || ''}${esc(r.latest_versions[p])}</span>`).join('');
const MAC_ARCH = { universal: 'Universal (Apple silicon + Intel)', arm64: 'Apple silicon (ARM64)', x64: 'Intel (x64)' };
const archLabel1 = (i, a) => (i.platform === 'macos' ? MAC_ARCH[a] || a : ARCH[a] || a);
const archLabel = (i) => {
  const all = i.archs || [i.architecture];
  if (all.length > 1 && all.includes('neutral')) return archLabel1(i, 'neutral');
  return all.map((a) => archLabel1(i, a)).join(', ');
};
// winget lists one entry per file × architecture × scope × language, so a single .exe that installs per user or for all
// users shows up twice. The pages show one row per file (same URL and SHA-256), saying every architecture, scope and
// language it is listed for. The data and the JSON copy keep every entry.
const mergeSameFile = (installers) => {
  const groups = new Map();
  for (const i of installers) {
    const k = [i.url, i.sha256 || '', i.type, i.nested_type || '', i.variant || ''].join('\u0000');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  return [...groups.values()].map((list) => {
    if (list.length === 1) return list[0];
    const uniq = (f) => [...new Set(list.map(f).filter(Boolean))];
    const archs = uniq((i) => i.architecture).sort((a, b) => ARCH_ORDER.indexOf(a) - ARCH_ORDER.indexOf(b));
    return { ...list[0], architecture: archs[0], archs, scopes: uniq((i) => i.scope), locales: uniq((i) => i.locale), entries: list.length };
  });
};
const scopeLabel = (i) => {
  const s = i.scopes || (i.scope ? [i.scope] : []);
  return s.length > 1 ? 'Per user or all users' : s.length ? SCOPE[s[0]] : null;
};
const localeLabel = (i) => {
  const l = i.locales || (i.locale ? [i.locale] : []);
  return l.length > 3 ? `${l.length} languages` : l.length ? l.join(', ') : null;
};
const filesIn = (v) => mergeSameFile(v.installers).length;
// Package-manager commands exist only where a package manager lists the app; custom-source downloads have none.
const installCmd = (rec, p) => (p === 'windows' ? (rec.ids.winget ? `winget install --id ${rec.ids.winget} --exact` : null) : p === 'macos' ? (rec.ids.homebrew_cask && !rec.homebrew_cask_disabled ? `brew install --cask ${rec.ids.homebrew_cask}` : null) : p === 'linux' ? (rec.flathub ? rec.flathub.install_command : null) : null);
const verifyCmd = (p) => (p === 'windows' ? 'Get-FileHash .\\<file> -Algorithm SHA256 (PowerShell)' : p === 'linux' ? 'sha256sum ~/Downloads/<file> (Terminal)' : 'shasum -a 256 ~/Downloads/<file> (Terminal)');

function primary(list, platform) {
  const order = platform === 'macos' ? ['universal', 'arm64', 'x64'] : ARCH_ORDER;
  return [...list].sort((a, b) => order.indexOf(a.architecture) - order.indexOf(b.architecture))[0];
}

function appPage(rec) {
  const plats = platsOf(rec);
  const platText = platformList(plats);
  const free = isFree(rec);
  const hasOld = Object.values(rec.versions_total).some((n) => n > 1);
  const h1 = nameWithFormer(rec); // the H1: the app name (and its former name), then "<version> for <platforms>" in a smaller span
  const latestOf = Object.fromEntries(plats.map((p) => [p, versionsOf(rec, p)[0]]));
  // The version in the <title>: the first platform's, unless another platform's version is the same number without a build suffix.
  const titleVersion = (() => {
    const first = latestOf[plats[0]].version;
    return plats.map((p) => latestOf[p].version).find((v) => v !== first && first.startsWith(`${v}.`)) || first;
  })();
  // The <title> tag: "X <version> for <platforms> - Download".
  const title = `${h1} ${titleVersion} for ${plats.map((p) => PLATFORM[p]).join(', ')} - Download`;
  const oldPath = oldPathOf(rec); // null unless this app has its own old-versions page
  const oldCount = oldCountOf(rec);
  const customOf = (p) => isCustom(provOf(rec, p)); // this platform's data comes from a custom source
  const allCustom = plats.every(customOf);
  const summaries = Object.fromEntries(plats.map((p) => [p, summarise(latestOf[p], { custom: customOf(p) })]));
  const latestText = plats.map((p) => `${OS_NAME[p]} ${latestOf[p].version}`).join(', ');
  const desc = trunc(`${rec.name} ${titleVersion} download links${hasOld ? ', old versions' : ''}, SHA-256 checksums, license and a plain summary of what the installer does.`, 160);
  const path = `/${rec.slug}/`;
  const canonical = `${SITE.url}${path}`;
  const u = rec.urls || {};
  const primaryCat = CATS?.apps?.[rec.slug] ? CAT_BY_SLUG[CATS.apps[rec.slug].primary] : null;
  const totalVersions = Object.values(rec.versions_total).reduce((a, b) => a + b, 0);

  // ---- JSON-LD: one parent application, one child per platform
  // Verification byline: Cristian, Claude and VirusTotal, each linking to the About page with a short note on hover or focus.
  const checker = (id, href, label, tip, rel = '') => `<span class="checker"><a href="${href}"${rel} aria-describedby="tip-${id}">${label}</a><span class="ck-tip" id="tip-${id}" role="tooltip">${tip}</span></span>`;
  const byAuthor = [
    checker('cristian', '/about/', '<img class="ck-ico ck-face" src="/cristian.jpg" width="16" height="16" alt="">Cristian', 'Former Head of Content at Softonic, in charge of its software catalog. Built Everyversion, runs the checks and answers for the results.', ' rel="author"'),
    checker('claude', '/about/#claude', `${ICON_CLAUDE}Claude`, 'Anthropic’s AI. Runs the download, checksum and signature checks and reports every result.'),
    checker('virustotal', '/about/#virustotal', `${ICON_VT}VirusTotal`, 'Scans files with dozens of security engines. We look up each file by its SHA-256 only.'),
    checker('malware', '/about/#malware-check', `${ICON_MALWARE}Malware check`, 'Every file of every version is looked up by its SHA-256 on MalwareBazaar and CIRCL hashlookup. Only the hash is sent.'),
  ].join(' ');
  const verified = !!(rec.verification.checks?.hash_recomputed || rec.verification.checks?.signature_checked);
  const partNodes = plats.map((p) => {
    const lv = latestOf[p];
    const live = lv.installers.filter((i) => !deadOf(i));
    const prim = live.length ? primary(live, p) : null;
    const arches = [...new Set(lv.installers.map((i) => i.architecture))].filter((a) => !['neutral', 'universal'].includes(a));
    const minOs = [...new Set(lv.installers.map((i) => i.min_os_version).filter(Boolean))];
    return {
      '@type': 'SoftwareApplication',
      '@id': `${canonical}#${p}`,
      name: rec.name,
      operatingSystem: OS_NAME[p],
      softwareVersion: lv.version,
      ...(prim ? { downloadUrl: prim.url } : {}),
      ...(p === 'windows' && rec.last_updated ? { dateModified: rec.last_updated } : {}),
      ...(minOs.length === 1 ? { softwareRequirements: `${OS_NAME[p]} ${minOs[0]} or later` } : {}),
      ...(arches.length ? { processorRequirements: arches.join(', ') } : {}),
      associatedMedia: sortInstallers(mergeSameFile(lv.installers))
        .filter((i) => i.sha256 && !deadOf(i))
        .map((i) => ({ '@type': 'MediaObject', name: i.filename, contentUrl: i.url, sha256: i.sha256 })),
    };
  });
  const software = {
    '@type': 'SoftwareApplication',
    '@id': `${canonical}#software`,
    name: rec.name,
    url: canonical,
    ...(ICONS[rec.slug] && ICONS[rec.slug].source !== 'github-project' ? { image: `${SITE.url}/${rec.slug}/icon.${ICONS[rec.slug].ext}` } : {}), // the generic GitHub mark is not the app's own image
    // Screenshots shown on the page (Linux version from Flathub, or Windows version from the Microsoft Store), as schema.org ImageObjects
    ...(shotsOf(rec).length ? { screenshot: shotsOf(rec).map((it, i) => ({
      '@type': 'ImageObject',
      contentUrl: `${SITE.url}/${rec.slug}/${it.file}`,
      url: `${SITE.url}/${rec.slug}/${it.file}`,
      encodingFormat: 'image/webp',
      width: it.width,
      height: it.height,
      caption: it.caption || (shotFrom(rec).os ? `${rec.name} on ${shotFrom(rec).os}, screenshot ${i + 1}` : `${rec.name} screenshot ${i + 1}`),
    })) } : {}),
    description: trunc(descOf(rec) || rec.summary || rec.name, 500),
    operatingSystem: plats.map((p) => OS_NAME[p]).join(', '),
    inLanguage: 'en-US',
    publisher: { '@id': `${canonical}#publisher` },
    ...(!['unknown', 'paid'].includes(rec.pricing.status) ? { offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD', url: canonical, availability: 'https://schema.org/InStock' } } : {}),
    ...(rec.author && rec.author !== rec.publisher ? { author: { '@type': 'Organization', name: rec.author } } : {}),
    ...(rec.tags?.length ? { keywords: rec.tags.join(', ') } : {}),
    ...(rec.license.url ? { license: rec.license.url } : {}),
    ...(rec.license.copyright ? { copyrightNotice: rec.license.copyright } : {}),
    ...(u.support ? { softwareHelp: { '@type': 'CreativeWork', url: u.support } } : {}),
    ...(u.release_notes || latestOf.windows?.release_notes_url ? { releaseNotes: u.release_notes || latestOf.windows.release_notes_url } : {}),
    ...(u.homepage || rec.flathub ? { sameAs: [u.homepage, rec.flathub?.page_url].filter(Boolean) } : {}),
    identifier: [
      ...(rec.ids.winget ? [{ '@type': 'PropertyValue', propertyID: 'winget', value: rec.ids.winget }] : []),
      ...(rec.ids.homebrew_cask ? [{ '@type': 'PropertyValue', propertyID: 'homebrew-cask', value: rec.ids.homebrew_cask }] : []),
      ...(rec.ids.flathub ? [{ '@type': 'PropertyValue', propertyID: 'flathub', value: rec.ids.flathub }] : []),
      ...(rec.ids.custom ? [{ '@type': 'PropertyValue', propertyID: 'everyversion-source', value: rec.ids.custom }] : []),
    ],
    hasPart: partNodes,
  };
  const publisherNode = { '@type': 'Organization', '@id': `${canonical}#publisher`, name: rec.publisher, ...(u.publisher ? { url: u.publisher } : {}) };
  const websiteNode = { '@type': 'WebSite', '@id': `${SITE.url}/#website`, name: SITE.name, url: `${SITE.url}/`, inLanguage: 'en-US' };
  const webpageNode = {
    '@type': 'WebPage',
    '@id': `${canonical}#webpage`,
    url: canonical,
    name: title,
    inLanguage: 'en-US',
    isPartOf: { '@id': `${SITE.url}/#website` },
    breadcrumb: { '@id': `${canonical}#breadcrumb` },
    mainEntity: { '@id': `${canonical}#software` },
    ...(verified ? { reviewedBy: { '@id': AUTHOR_ID } } : {}),
  };
  const verifiedNodes = [webpageNode, ...(verified ? [PERSON] : [])];
  const crumbs = {
    '@type': 'BreadcrumbList',
    '@id': `${canonical}#breadcrumb`,
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE.url}/` },
      { '@type': 'ListItem', position: 2, name: rec.name, item: canonical },
    ],
  };

  // ---- facts
  const licType = licenseType(rec);
  const fmtDate = (iso) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : null;
  };
  const dateOf = (p) => latestOf[p].release_date || (p === 'windows' ? rec.last_updated : null) || null;
  // "What it is": the publisher's own one-line summary; failing that, the first sentence of its description. Absent otherwise.
  const whatItIs = rec.summary || ((rec.description || '').replace(/\s+/g, ' ').match(/^.+?[.!?](?=\s|$)/) || [])[0] || null;
  // Source code: only for open-source apps, and only when a metadata URL from the manifests already points at a code-host repository.
  const repoOf = (() => {
    if (rec.pricing.status !== 'open-source') return null;
    const cands = [u.bug_tracker, u.release_notes, rec.license.url, u.homepage, u.publisher, u.support, ...(u.documentation || []).map((d) => d.url)].filter(Boolean);
    for (const c of cands) {
      const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#]|$)/.exec(c);
      if (m && !['sponsors', 'orgs', 'topics', 'apps'].includes(m[1])) return `github.com/${m[1]}/${m[2]}`;
    }
    return null;
  })();
  const hostOnly = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };
  const sameRelease = new Set(plats.map((p) => `${latestOf[p].version}|${dateOf(p)}`)).size === 1;
  const versionCell = sameRelease
    ? `<strong>${esc(latestOf[plats[0]].version)}</strong>${fmtDate(dateOf(plats[0])) ? ` (${esc(fmtDate(dateOf(plats[0])))})` : ''}`
    : plats
    .map((p) => `${plats.length > 1 ? `${esc(PLATFORM[p])} ` : ''}<strong>${esc(latestOf[p].version)}</strong>${fmtDate(dateOf(p)) ? ` (${esc(fmtDate(dateOf(p)))})` : ''}`)
    .join('<br>');
  const links = [
    u.homepage && ['Official website', u.homepage],
    u.support && ['Support', u.support],
    u.bug_tracker && ['Bug tracker', u.bug_tracker],
    ...(u.documentation || []).map((d) => [d.label, d.url]),
    u.privacy && ['Privacy policy', u.privacy],
    u.release_notes && ['Release notes', u.release_notes],
    u.purchase && ['Pricing / purchase', u.purchase],
  ].filter(Boolean);

  const moreLinks = links.filter(([, h]) => h !== u.homepage); // the homepage already has its own "Official website" row

  const glance = [
    whatItIs && ['What it is', esc(whatItIs)],
    ['Latest version', versionCell],
    // Filled in by the page script from /stats-data.php?counts=1, and shown only for apps with 10 or more.
    ['Downloads', '', ' id="dl-row" hidden'],
    // Price and open-source rows only when the source says something; an unknown price is left out, not printed as "Not stated".
    rec.pricing.status !== 'unknown' && ['Price', esc(PRICE_LABEL[rec.pricing.status]) + (rec.pricing.source === 'curated' ? ' <span class="host">curated by hand</span>' : '')],
    rec.pricing.status !== 'unknown' && ['Open source', rec.pricing.status === 'open-source' ? 'Yes' : 'No'],
    ['License', rec.license.url ? link(rec.license.url, rec.license.name) : esc(rec.license.name)],
    licType && licType.text !== rec.license.name && ['License type', `${esc(licType.text)}${licType.note ? ` <span class="host">${esc(licType.note)}</span>` : ''}`],
    rec.license.copyright && ['Copyright', esc(rec.license.copyright)],
    ['Made by', u.publisher ? link(u.publisher, rec.publisher) : esc(rec.publisher)],
    primaryCat && ['Category', primaryCat.page ? `<a href="${catPath(primaryCat.slug)}">${esc(primaryCat.name)}</a>` : esc(primaryCat.name)],
    ['Runs on', plats.map((p) => `<a href="${PLATFORM_PATH[p]}">${esc(PLATFORM[p])}</a>`).join(', ')],
    u.homepage && ['Official website', link(u.homepage, hostOnly(u.homepage))],
    moreLinks.length && ['More links', moreLinks.map(([l, h]) => link(h, l)).join(' · ')],
    repoOf && ['Source code', link(`https://${repoOf}`, repoOf)],
    rec.tags?.length && ['Tags', rec.tags.map((t) => `<span class="badge">${esc(t)}</span>`).join(' ')],
    rec.ids.winget && ['winget ID', `<code>${esc(rec.ids.winget)}</code>`],
    rec.ids.winget_previous && [`Earlier winget ID${rec.ids.winget_previous.length > 1 ? 's' : ''}`, `${rec.ids.winget_previous.map((x) => `<code>${esc(x)}</code>`).join(', ')}${rec.formerly ? ` (as ${esc(rec.formerly)})` : ''}`],
    rec.ids.homebrew_cask && ['Homebrew cask', `<code>${esc(rec.ids.homebrew_cask)}</code>`],
    rec.flathub && ['Flathub', `${link(rec.flathub.page_url, rec.flathub.app_id)}${rec.flathub.verified ? ' <span class="badge free" title="The app’s publisher has been verified by Flathub">Verified</span>' : ` <span class="badge" title="${esc(flathubUnverifiedText(rec.flathub))}">Unverified · community</span>`} <span class="host">data from Flathub</span>`],
    rec.flathub && ['Flathub verification', esc(rec.flathub.verified ? flathubVerifiedText(rec.flathub) : flathubUnverifiedText(rec.flathub))],
    rec.flathub?.license && ['License on Flathub', `${esc(rec.flathub.license)} <span class="host">as listed on Flathub</span>`],
    rec.ids.moniker && ['winget moniker', `<code>${esc(rec.ids.moniker)}</code>`],
    ['Check your download', '<a href="#download">SHA-256 checksums in the download tables</a> · <a href="#security">Security scan</a>'],
  ].filter(Boolean);

  // ---- sections
  // Downloads card: one row per latest installer (architecture, format, scope, SHA-256, button), then a footer with
  // where the files come from, the platform guidance, the install/verify commands and the license link.
  const KIND = { dmg: 'disk image', pkg: 'installer package', flatpak: 'Flatpak app', zip: 'archive', tar: 'archive', portable: 'portable build' };
  // Linux (Flathub): an "Install" dropdown that copies the install command, then the run command, instead of a file download.
  const flatpakMenu = (i, p) => {
    if (!(p === 'linux' && rec.flathub && i.type === 'flatpak') && deadOf(i)) return deadBtn(i, 'btn dl-btn');
    if (!(p === 'linux' && rec.flathub && i.type === 'flatpak')) return `<a class="btn dl-btn" href="${esc(i.url)}" rel="noopener nofollow" data-t="download" data-slot="row" data-pl="${p}" data-ar="${esc(i.architecture)}" data-ty="${esc(i.type)}" data-h="${esc(i.host)}" aria-label="Download ${esc(i.filename)} from ${esc(i.host)}">Download</a>`;
    const opts = [['Copy install command', rec.flathub.install_command, 'copy-install'], ['Copy run command', rec.flathub.run_command, 'copy-run']].filter(([, c]) => c);
    return `<div class="dl-menu">
<button type="button" class="btn dl-btn dl-install" data-t="install" data-slot="install" data-pl="linux" data-ar="${esc(i.architecture)}" data-ty="${esc(i.type)}" data-h="${esc(i.host)}" aria-haspopup="menu" aria-expanded="false" aria-label="Install ${esc(rec.name)} with Flatpak: copy a command">Install</button>
<div class="dl-pop" role="menu" hidden>
${opts.map(([label, cmd, slot]) => `<button type="button" role="menuitem" class="dl-opt" data-t="copy" data-slot="${slot}" data-pl="linux" data-copy="${esc(cmd)}"><span class="lbl">${esc(label)}</span><code>${esc(cmd)}</code></button>`).join('\n')}
</div>
</div>`;
  };
  const installerRows = (installers, p) =>
    sortInstallers(mergeSameFile(installers))
      .map((i) => {
        const sub = [
          i.type === 'unknown' ? null : fmtOf(i),
          i.nested_type ? `in ${FORMAT[i.nested_type] || i.nested_type}` : null,
          p === 'windows' ? scopeLabel(i) : null,
          p === 'macos' && i.min_os_version ? `macOS ${i.min_os_version}+` : null,
          localeLabel(i),
        ].filter(Boolean);
        return `<div class="dl-row">
<div class="dl-main">
<div class="dl-title">${esc(PLATFORM[p])} ${i.variant ? `${esc(i.variant)}${i.architecture === 'neutral' ? '' : ` · ${esc(archLabel(i))}`}` : `${esc(archLabel(i))} ${esc(KIND[i.type] || 'installer')}`}</div>
<div class="dl-sub">${esc(sub.join(' · '))}</div>
${i.winget_url ? `<div class="dl-sub">Link corrected: the winget manifest points to a release path that does not exist. This is the same file, checked against the manifest’s SHA-256.</div>` : ''}
${i.cask_url ? `<div class="dl-sub">Link corrected: the Homebrew cask points to an address that no longer serves the file. This is the same file, checked against the cask’s SHA-256.</div>` : ''}
${deadOf(i) ? `<div class="dl-dead">The publisher’s link returns HTTP ${deadOf(i).status} (checked ${esc(deadDay(deadOf(i).checked))}), so the download is switched off.</div>` : ''}
${i.sha256 || ownSha(rec.slug, i) ? `<div class="dl-sha"><span class="k">SHA-256${i.sha256 ? '' : ' (computed by us)'}</span><code class="hash">${esc(i.sha256 || ownSha(rec.slug, i))}</code><button type="button" class="copy" data-copy="${esc(i.sha256 || ownSha(rec.slug, i))}" aria-label="Copy SHA-256 of ${esc(i.filename)}">Copy</button></div>` : `<div class="dl-sha"><span class="k">SHA-256</span><span class="host">${rec.flathub && p === 'linux' ? 'No file checksum: Flatpak checks the app against Flathub’s signed repository' : 'Not provided by the publisher'}</span></div>`}
</div>
<div class="dl-act">
${flatpakMenu(i, p)}
${p === 'linux' && rec.flathub && i.type === 'flatpak' ? '' : `<div class="dl-from">From <strong>${esc(i.host || '')}</strong></div>`}
</div>
</div>`;
      })
      .join('\n');
  const allHosts = [...new Set(plats.flatMap((p) => latestOf[p].installers.map((i) => i.host)))];
  // Homebrew disabled this app's cask: say why in one sentence. The Download button stays enabled (it goes to the publisher), so people can still choose to download it.
  const caskWarn = rec.homebrew_cask_disabled
    ? `<div class="dl-warn" role="note"><strong>Homebrew warning:</strong> ${withCode(caskDisabledSentence(rec.homebrew_cask_disabled.reason))} You can still download it below from the publisher, at your own judgement. <a href="https://formulae.brew.sh/cask/${esc(encodeURIComponent(rec.ids.homebrew_cask))}" rel="noopener">Homebrew’s cask page</a></div>\n`
    : '';
  const downloadHtml = `<div class="dl-card">
${plats
  .map((p) => `<div class="dl-plat">${PLATFORM_ICON[p] || ''}<h3 id="${p}">${esc(PLATFORM[p])} <span class="sub">${esc(latestOf[p].version)}</span></h3></div>
${p === 'macos' && rec.homebrew_cask_disabled ? caskWarn : ''}${installerRows(latestOf[p].installers, p)}`)
  .join('\n')}
<div class="dl-foot">
${plats.some((p) => installCmd(rec, p)) ? '<h3 class="dl-foot-h">Install commands</h3>' : ''}
${plats
  .filter((p) => installCmd(rec, p))
  .map(
    (p) => `<p class="pin">${p === 'windows' ? 'winget' : p === 'linux' ? 'Flatpak' : 'Homebrew'}: <code>${esc(installCmd(rec, p))}</code> <button type="button" class="copy" data-t="copy" data-slot="${p === 'windows' ? 'copy-winget' : p === 'linux' ? 'copy-flatpak' : 'copy-brew'}" data-pl="${p}" data-copy="${esc(installCmd(rec, p))}" aria-label="Copy ${esc(PLATFORM[p])} install command">Copy</button></p>`,
  )
  .join('\n')}
${plats.some((p) => latestOf[p].installers.some((i) => i.sha256)) ? `<p class="pin">Check a download: ${[...new Set(plats.filter((p) => latestOf[p].installers.some((i) => i.sha256)).map((p) => verifyCmd(p)))].map((c) => `<code>${esc(c)}</code>`).join(' or ')} and compare it with the SHA-256 above.</p>` : ''}
${rec.license.url ? `<p class="pin">${link(rec.license.url, 'Read the license')}.</p>` : ''}
</div>
</div>`;

  // System requirements per platform: only what the package data holds (minimum OS, CPU architectures, dependencies, Flathub sizes).
  const winName = (v) => {
    const [maj, min, build] = String(v).split('.').map(Number);
    const name = maj === 10 ? (build >= 22000 ? 'Windows 11' : 'Windows 10') : { '6.3': 'Windows 8.1', '6.2': 'Windows 8', '6.1': 'Windows 7', '6.0': 'Windows Vista', '5.1': 'Windows XP' }[`${maj}.${min}`] || 'Windows';
    return `${name} (${v}) or later`;
  };
  const fmtBytes = (n) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(n >= 10 * 2 ** 30 ? 0 : 1)} GiB` : `${Math.max(1, Math.round(n / 2 ** 20))} MiB`);
  const requirementsOf = (p) => {
    const ins = latestOf[p].installers;
    const uniq = (a) => [...new Set(a.filter(Boolean))];
    const rows = [];
    const mins = uniq(ins.map((i) => i.min_os_version));
    if (p === 'windows' && mins.length) rows.push(['Minimum OS', mins.map(winName).join('; ')]);
    if (p === 'macos' && mins.length) rows.push(['Minimum OS', mins.map((v) => `macOS ${v} or later`).join('; ')]);
    const archs = p === 'linux' && rec.flathub?.arches?.length ? rec.flathub.arches : uniq(ins.map((i) => i.architecture));
    rows.push(['Architectures', archs.map((a) => (p === 'macos' ? MAC_ARCH[a] : null) || ARCH[a] || a).join(', ')]);
    const deps = [];
    if (p === 'windows') {
      for (const d of ins.map((i) => i.dependencies).filter(Boolean)) {
        deps.push(...(d.packages || []).map((x) => `\`${x}\` (winget package)`), ...(d.windows_features || []).map((x) => `${x} (Windows feature)`), ...(d.windows_libraries || []).map((x) => `${x} (Windows library)`));
      }
    }
    if (p === 'macos') {
      const d = latestOf[p].cask?.depends_on;
      deps.push(...(d?.casks || []).map((x) => `\`${x}\` (Homebrew cask)`), ...(d?.formulae || []).map((x) => `\`${x}\` (Homebrew package)`));
    }
    if (deps.length) rows.push(['Dependencies', uniq(deps).join('; ')]);
    if (p === 'linux' && rec.flathub) {
      if (rec.flathub.download_size) rows.push(['Download size', fmtBytes(rec.flathub.download_size)]);
      if (rec.flathub.installed_size) rows.push(['Installed size', fmtBytes(rec.flathub.installed_size)]);
    }
    return rows;
  };
  // One table for every platform: a row per fact, a column per platform. A row appears when at least one platform has a value.
  const installerTableRows = (() => {
    const per = Object.fromEntries(plats.map((p) => [p, new Map([...summaries[p], ...requirementsOf(p)])]));
    const keys = [...new Set(plats.flatMap((p) => [...per[p].keys()]))];
    const rank = (k) => (INSTALLER_ROW_ORDER.includes(k) ? INSTALLER_ROW_ORDER.indexOf(k) : INSTALLER_ROW_ORDER.length);
    return keys.sort((a, b) => rank(a) - rank(b)).map((k) => [k, plats.map((p) => per[p].get(k) ?? null)]);
  })();
  const multiPlat = plats.length > 1;
  const caveats = plats.filter((p) => latestOf[p].cask?.caveats);
  const installerHtml = `<div class="scroll"><table class="glance inst${multiPlat ? ' multi' : ''}">
${multiPlat ? `<thead><tr><td></td>${plats.map((p) => `<th scope="col">${esc(PLATFORM[p])}</th>`).join('')}</tr></thead>\n` : ''}<tbody>
${installerTableRows.map(([k, vals]) => `<tr><th scope="row">${esc(k)}</th>${vals.map((v, j) => (v == null ? `<td class="na" data-pl="${esc(PLATFORM[plats[j]])}"><span aria-label="Not applicable">—</span></td>` : `<td data-pl="${esc(PLATFORM[plats[j]])}">${withCode(v)}</td>`)).join('')}</tr>`).join('\n')}
</tbody></table></div>
${caveats.map((p) => `<p class="pin">Homebrew note shown after install: ${esc(trunc(latestOf[p].cask.caveats, 300))}</p>`).join('\n')}`;

  // Publisher changelog: the app-level release-notes URL if upstream gives one, else the GitHub releases page
  // of the repo the installers are published from. Null when neither exists.
  const changelog =
    u.release_notes ||
    (() => {
      for (const v of rec.versions) for (const i of v.installers) {
        const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\//.exec(i.url);
        if (m) return `https://github.com/${m[1]}/${m[2]}/releases`;
      }
      return null;
    })();
  // Whose words the notes are, and where the full text lives, named by host rather than "the publisher's site".
  const whose = rec.publisher ? `${rec.publisher}’${/s$/i.test(rec.publisher) ? '' : 's'}` : 'The publisher’s';
  const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'the publisher’s site'; } };
  // Link under a notes block. Text present: "Full notes on <host>" (after "Shortened here." when cut). No text: the
  // version's own notes page, or else the app's changelog.
  const notesLink = (v, notes) => {
    const url = v.release_notes_url || changelog;
    if (!url) return '';
    const label = v.release_notes_translated_from ? `Original notes on ${hostOf(url)}` : v.release_notes ? `Full notes on ${hostOf(url)}` : v.release_notes_url ? `Notes for ${v.version} on ${hostOf(url)}` : `${whose} changelog on ${hostOf(url)}`;
    return `<p class="pin">${notes?.cut ? 'Shortened here. ' : ''}${link(url, label)}</p>`;
  };
  const translatedLine = (v) => (v.release_notes_translated_from ? `<p class="pin">${v.release_notes_partly_translated ? 'Partly translated' : 'Translated'} from ${esc(v.release_notes_translated_from)} by Everyversion.</p>` : '');
  // Shown only when there is something to show; otherwise the block is omitted.
  const notesBlock = (v) => {
    const notes = v.release_notes ? notesHtml(v.release_notes, 1500) : null;
    const parts = [notes && translatedLine(v), notes?.html, notesLink(v, notes)].filter(Boolean);
    return parts.length ? `<h4>${v.release_notes || v.release_notes_url ? `What changed in ${esc(v.version)}` : 'Release notes'}</h4>\n${parts.join('\n')}` : '';
  };

  // Dated changelog for the newest release: the publisher's own notes, credited to them, its date, a link to the full
  // notes, and a pointer to the older builds. Taken from the first platform that has notes text or a notes link;
  // omitted when the publisher gives neither.
  // Our own summary of the latest release, when one is written for the current version; it decides the platform shown.
  const wn = currentWhatsNew(WHATSNEW.get(rec.slug), rec);
  const clPlat = (wn && plats.includes(wn.platform) ? wn.platform : null) || plats.find((p) => latestOf[p].release_notes || latestOf[p].release_notes_url) || (changelog ? plats[0] : null);
  const changelogHtml = (() => {
    if (!clPlat) return '';
    const v = latestOf[clPlat];
    const iso = v.release_date || (clPlat === 'windows' ? rec.last_updated : null);
    const shown = fmtDate(iso);
    // Other platforms on a different version, e.g. "Mac is on 161.0 and Linux on 160.0".
    const others = plats.filter((p) => p !== clPlat && latestOf[p].version !== v.version);
    const otherLine = others.length
      ? `<p class="pin">${esc(PLATFORM[clPlat])} build. ${others.map((p, i) => `${esc(PLATFORM[p])}${i === 0 ? ' is' : ''} on ${esc(latestOf[p].version)}`).join(others.length > 2 ? ', ' : ' and ')}.</p>`
      : '';
    const notes = v.release_notes ? notesHtml(v.release_notes, 1500) : null;
    // Where the earlier builds are: the old-versions page when the app has one, else the platform's list on this page.
    const older = versionsOf(rec, clPlat).length - 1;
    const olderLine = older < 1 ? ''
      : oldPath ? `<p class="pin">Need an earlier build? <a href="${oldPath}">See all ${oldCount} old versions of ${esc(rec.name)}</a>, each with its downloads and checksums.</p>`
      : `<p class="pin">Need an earlier build? <a href="#${clPlat}-versions">${older === 1 ? 'The older' : older < PAGE_VERSIONS ? `The ${older} older` : 'Older'} ${esc(PLATFORM[clPlat])} version${older === 1 ? ' is' : 's are'} below</a>, each with its downloads and checksums.</p>`;
    return `<section id="changelog" aria-labelledby="h-changelog">
<h2 id="h-changelog">What’s new in ${esc(rec.name)} ${esc(v.version)}${shown ? ` <span class="sub"><time datetime="${esc(iso)}">${esc(shown)}</time></span>` : ''}</h2>
${otherLine}
${wn ? `<p class="wn">${withCode(wn.summary)}</p>` : notes ? `<p class="pin">From ${esc(whose)} release notes:</p>\n${translatedLine(v)}${notes.html}` : ''}
${wn ? ((u2) => (u2 ? `<p class="pin">${link(u2, `Full notes on ${hostOf(u2)}`)}</p>` : ''))(wn.source || v.release_notes_url || changelog) : notesLink(v, notes)}
${olderLine}
</section>`;
  })();


  // ---- version history: compatibility cut-offs, what each version's package changed, and our integrity history.
  // Everything here comes from scripts/lib/history.mjs (fixed rules over the package data) and data/integrity.json.
  const compat = compatibility(rec);
  const changesOf = Object.fromEntries(plats.map((p) => [p, packageChanges(rec, p)]));
  const integ = INTEGRITY[rec.slug] || null;
  const integEvents = integ?.events || [];
  const short = (h) => `<code>${esc(String(h || '').slice(0, 12))}…</code>`;
  // Where a version's block is: this page (when it lists every version), the old-versions page, or nowhere (beyond the list).
  const verHref = (p, v) => {
    const at = versionsOf(rec, p).indexOf(v);
    if (at === 0) return '#download';
    if (oldPath) return `${oldPath}#${p}-${safeId(v.version)}`;
    return at > -1 && at < PAGE_VERSIONS ? `#${p}-${safeId(v.version)}` : null;
  };
  const verLink = (p, v) => { const h = verHref(p, v); return h ? `<a href="${h}">${esc(v.version)}</a>` : esc(v.version); };
  const prevOf = (p, v) => { const vs = versionsOf(rec, p); return vs[vs.indexOf(v) + 1] || null; };
  const sigWord = { valid: 'signed', unsigned: 'not signed', invalid: 'signed, but the signature could not be validated' };
  // One integrity event as a sentence (HTML). plain=true gives text for the Markdown twin.
  const eventText = (e, plain = false) => {
    const E = plain ? (x) => String(x) : esc;
    const code = (h) => (plain ? `${String(h).slice(0, 12)}…` : short(h));
    const P = OS_NAME[e.platform] || e.platform;
    const f = plain ? e.filename : `<span class="host">${esc(e.filename)}</span>`;
    if (e.kind === 'signer') return `The newest ${P} files are signed by ${E(e.to.join(', '))}, no longer by ${E(e.from.join(', '))} (version ${E(e.version)}; ${E(e.prev_version)} was signed by the earlier name).`;
    if (e.kind === 'signature') {
      const same = e.version === e.prev_version;
      return `${f} ${E(e.version)} is ${sigWord[e.to] || e.to}; ${same ? 'the earlier build of the same version' : `version ${E(e.prev_version)}`} was ${sigWord[e.from] || e.from}.`;
    }
    if (e.kind === 'replaced') return `The file at the same address changed while the version stayed ${E(e.version)}: ${f}, SHA-256 ${code(e.from)} became ${code(e.to)}${e.sig_from ? `, and it went from ${sigWord[e.sig_from]} to ${sigWord[e.sig_to]}` : ''}. The publisher rebuilt or re-uploaded it.`;
    if (e.kind === 'mismatch') return `${f} ${E(e.version)} did not match the SHA-256 in the package data when we downloaded it.`;
    return '';
  };
  const eventsFor = (p, v) => integEvents.filter((e) => e.platform === p && e.version === v.version);
  // Per-version block: what the package lists differently from the version before, lines of the release notes that say
  // something was removed or dropped, and our integrity events for this version.
  const changesBlock = (p, v) => {
    const ch = changesOf[p]?.get(v.version);
    const flags = noteFlags(v, prevOf(p, v));
    const ev = eventsFor(p, v);
    if (!ch && !flags.length && !ev.length) return '';
    const items = [
      ...(ch?.items || []).map((x) => `<li${x.drop ? ' class="drop"' : ''}>${esc(x.text)}</li>`),
      ...flags.map((t) => `<li class="quote">In the release notes: “${esc(t)}”</li>`),
      ...ev.map((e) => `<li class="integ">${eventText(e)}</li>`),
    ];
    return `<h4>Changes from ${esc(ch?.prev || prevOf(p, v)?.version || 'the version before')}</h4>\n<ul class="vchg">${items.join('')}</ul>`;
  };

  const versionBlock = (p, v, idx) => {
    const chg = changesBlock(p, v);
    const sub = [v.release_date, v.series ? `series ${v.series}` : null, `${filesIn(v)} ${customOf(p) ? 'download' : 'installer'}${filesIn(v) === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
    const pin =
      p === 'windows' && pinCmd(rec, v)
        ? `<p class="pin">Pin this version: <code>${esc(pinCmd(rec, v))}</code></p>`
        : '';
    return `<details id="${p}-${esc(safeId(v.version))}"${idx === 0 && plats.length === 1 ? ' open' : ''}>
<summary>${esc(v.version)}${idx === 0 ? ' <span class="badge free">latest</span>' : ''}${v.lts ? ' <span class="badge">LTS</span>' : ''} <span class="sub">· ${esc(sub)}</span> ${v.release_notes || v.release_notes_url ? '<span class="badge">notes</span>' : ''}${chg ? ' <span class="badge">changes</span>' : ''}</summary>
<div class="body">
${installerTable(v.installers, p, v.version, rec.slug)}
${pin}
${[...new Set(v.installers.map((i) => i.winget_url).filter(Boolean))].map((u) => `<p class="pin">Link corrected: the winget manifest points to <span class="host">${esc(u)}</span>, which does not exist. The download above is the same file at the corrected address, checked against the manifest’s SHA-256. <code>winget install</code> still uses the broken link until the manifest is fixed.</p>`).join('\n')}
${[...new Set(v.installers.map((i) => i.cask_url).filter(Boolean))].map((u) => `<p class="pin">Link corrected: the Homebrew cask points to <span class="host">${esc(u)}</span>, which no longer serves the file. The download above is the same file at the corrected address, checked against the cask’s SHA-256. <code>brew install</code> still uses the old link until the cask is fixed.</p>`).join('\n')}
${v.from_feed && feedOf(rec, p) ? `<p class="pin">From ${link(feedOf(rec, p).repo, feedName(feedOf(rec, p)))}: ${feedOf(rec, p).adds_platform ? `neither winget nor Homebrew lists ${esc(PLATFORM[p])} builds of ${esc(rec.name)}` : `${esc(mainSourceName(rec, p))} does not list this version`}. ${v.installers.some((i) => i.checksum_source === GITHUB_DIGEST) ? 'The SHA-256 is the one GitHub computes for each release file on upload' : 'The SHA-256 is the one the publisher posts next to each download'}${p === 'windows' ? ', and winget cannot pin it' : ''}.</p>` : ''}
${chg}
${notesBlock(v)}
${v.manifest_dir ? `<p class="pin">Manifest: ${link(provOf(rec, p)?.commit ? gh(provOf(rec, p).commit, v.manifest_dir) : `${WINGET_REPO}/tree/master/${v.manifest_dir}`, v.manifest_dir)}${provOf(rec, p)?.commit ? ` <span class="host">at commit ${esc(provOf(rec, p).commit.slice(0, 12))}</span>` : ''}</p>` : ''}
</div>
</details>`;
  };

  // Version lists. 'full': the app page lists them all (up to PAGE_VERSIONS). 'old': the old-versions page, every listed
  // version except the latest.
  const renderVersions = (mode) => plats
    .map((p) => {
      const listed = versionsOf(rec, p);
      const all = mode === 'old' ? listed.slice(1) : listed;
      if (!all.length) return '';
      const total = rec.versions_total[p];
      const e = provOf(rec, p);
      const at = (v) => listed.indexOf(v); // position among every listed version, so only the real latest gets the badge
      // Apps with series_label (Ableton Live): every version, grouped by series, the newest series open.
      const groups = rec.series_label ? [...new Set(all.map((v) => v.series).filter(Boolean))] : [];
      if (groups.length > 1) {
        return `<h3 id="${p}-versions">${esc(PLATFORM[p])} ${mode === 'old' ? 'old ' : ''}versions</h3>
<p>${all.length} ${mode === 'old' ? 'older ' : ''}versions listed, grouped by ${esc(rec.series_label)} version. Open a version for its downloads and checksums.</p>
${groups
  .map((g, gi) => {
    const vs = all.filter((v) => v.series === g);
    return `<details class="vgroup"${gi === 0 ? ' open' : ''}>
<summary>${esc(rec.series_label)} ${esc(g)} <span class="sub">${vs.length === 1 ? esc(vs[0].version) : `${vs.length} versions · ${esc(vs[0].version)} to ${esc(vs.at(-1).version)}`}</span></summary>
${vs.map((v) => versionBlock(p, v, at(v))).join('\n')}
</details>`;
  })
  .join('\n')}`;
      }
      const shown = mode === 'old' ? all : all.slice(0, PAGE_VERSIONS);
      const how = `Open a version for its ${customOf(p) ? 'downloads and checksums' : 'installers, checksums and a command that pins it'}.`;
      const note =
        p === 'linux' && rec.flathub
          ? `Flathub lists only the current release, and Flatpak installs the newest build; earlier versions cannot be chosen from the listing.`
          : p === 'macos' && !customOf(p) && !feedOf(rec, p)
          ? `Homebrew casks list only the current release. Earlier builds appear in the cask’s history on GitHub, and Homebrew cannot install them directly.`
          : mode === 'old'
          ? `${shown.length} older version${shown.length === 1 ? '' : 's'} listed, newest first${total > listed.length ? `. The source has ${total} in all; this page lists the newest ${listed.length}, latest included` : ''}. ${how}`
          : `${total > shown.length ? `Showing the newest ${shown.length} of ${total} versions${all.length > shown.length ? ` (the <a href="/${rec.slug}/${rec.slug}.json">JSON</a> and <a href="/${rec.slug}/${rec.slug}.md">Markdown</a> versions list ${all.length})` : ''}. ` : `${total} version${total === 1 ? '' : 's'} listed. `}${how}`;
      const sourceLink = total > listed.length && (p === 'windows' || customOf(p));
      return `<h3 id="${p}-versions">${esc(PLATFORM[p])} ${mode === 'old' ? 'old ' : ''}versions</h3>
<p>${note}</p>
${shown.map((v) => versionBlock(p, v, at(v))).join('\n')}
${sourceLink ? `<p class="pin">${customOf(p) ? 'The publisher’s full release list' : 'All older versions'}: ${link(sourceHistory(e), e.path)}</p>` : ''}`;
    })
    .filter(Boolean)
    .join('\n');
  // An app with its own old-versions page keeps only a plain list here: the five newest old versions (from the platform
  // with the most), with no downloads, and a link to the full page. Every other app lists its versions in full.
  const oldList = oldPath ? (() => {
    const p = plats.reduce((a, b) => (versionsOf(rec, b).length > versionsOf(rec, a).length ? b : a));
    return `<ul class="ov-list">
${versionsOf(rec, p).slice(1, 1 + OLD_LISTED).map((v) => `<li>${esc(rec.name)} ${esc(v.version)}</li>`).join('\n')}
<li><a href="${oldPath}">See all ${oldCount} old versions of ${esc(rec.name)}</a></li>
</ul>`;
  })() : '';
  const versionsHtml = oldPath ? oldList : renderVersions('full');

  const hashState = (p) => {
    const ins = latestOf[p].installers;
    const n = ins.filter((i) => i.sha256).length;
    return n === ins.length ? 'Yes' : n === 0 ? 'No: the source declares no checksum' : `Partly (${n} of ${ins.length} downloads)`;
  };
  // A check shows my name only once it has actually been done.
  const sum = rec.verification.summary;
  const hashRow = sum && rec.verification.checks.hash_recomputed
    ? `${sum.hash.match} of ${sum.hash.total} installers match${sum.hash.mismatch ? `, <strong>${sum.hash.mismatch} do not</strong>` : ''}${sum.hash.no_upstream ? `, ${sum.hash.no_upstream} had no upstream hash` : ''}.`
    : 'Not yet';
  const sigRow = sum && rec.verification.checks.signature_checked
    ? `${sum.signature.valid} valid${sum.signature.unsigned ? `, ${sum.signature.unsigned} unsigned` : ''}${sum.signature.invalid ? `, <strong>${sum.signature.invalid} could not be validated</strong> (signature present, but its certificate chain does not reach a root we trust)` : ''}${sum.signature.not_applicable ? `, ${sum.signature.not_applicable} not signable (ZIP/portable)` : ''}.`
    : 'Not yet';
  const verifyRows = plats
    .map((p) => {
      const e = provOf(rec, p);
      if (isCustom(e)) {
        return `<tr><th scope="row">${esc(PLATFORM[p])}: source</th><td>${link(e.repo, e.path)}${e.api_url ? ` and ${link(e.api_url, new URL(e.api_url).pathname.split('/').pop())}` : ''} (the publisher’s release feeds)</td></tr>
<tr><th scope="row">${esc(PLATFORM[p])}: SHA-256 from the publisher</th><td>${esc(hashState(p))}${latestOf[p].installers.some((i) => i.sha256 && !i.checksum_source) ? ' (the .sha256sum file next to each download)' : latestOf[p].installers.some((i) => i.checksum_source === GITHUB_DIGEST) ? ` (the SHA-256 GitHub computes for each release file on upload${latestOf[p].installers.every((i) => i.publisher_checksum_url) ? '; the publisher also posts a .sha256 file next to each download' : ', not posted by the publisher'})` : latestOf[p].installers.some((i) => i.checksum_source) ? ' (hashes pinned by a Homebrew cask, not posted by the publisher)' : ''}</td></tr>
<tr><th scope="row">${esc(PLATFORM[p])}: feed content</th><td><code>${esc(e.content_sha256.slice(0, 12))}</code> · retrieved ${esc(e.retrieved_at.slice(0, 10))}</td></tr>`;
      }
      if (isFlathub(e)) {
        return `<tr><th scope="row">${esc(PLATFORM[p])}: source</th><td>${link(rec.flathub.page_url, 'Flathub')} · ${link(e.api_url, 'Flathub API')} · ${link(e.repo, 'github.com/flathub/' + rec.flathub.app_id)}</td></tr>
<tr><th scope="row">${esc(PLATFORM[p])}: checksum</th><td>None published. Flatpak checks the app against Flathub’s signed repository when it installs.</td></tr>
<tr><th scope="row">${esc(PLATFORM[p])}: publisher verified</th><td>${rec.flathub.verified ? esc(flathubVerifiedText(rec.flathub)) : esc(flathubUnverifiedText(rec.flathub))}</td></tr>
<tr><th scope="row">${esc(PLATFORM[p])}: data retrieved</th><td>${esc(e.retrieved_at.slice(0, 10))} · attribution: app data from Flathub${rec.flathub.license ? `, license listed there: ${esc(rec.flathub.license)}` : ''}</td></tr>`;
      }
      return `<tr><th scope="row">${esc(PLATFORM[p])}: source</th><td>${link(e.repo, e.source === 'winget-pkgs' ? 'microsoft/winget-pkgs' : 'Homebrew/homebrew-cask')}</td></tr>
<tr><th scope="row">${esc(PLATFORM[p])}: SHA-256 ${latestOf[p].from_feed ? 'from the publisher' : 'in upstream manifest'}</th><td>${esc(hashState(p))}${latestOf[p].from_feed ? ` (the latest version comes from ${esc(feedName(feedOf(rec, p)))}, the file posted next to each download)` : ''}</td></tr>
<tr><th scope="row">${esc(PLATFORM[p])}: observed at commit</th><td>${link(sourceTree(e), e.commit.slice(0, 12))} · retrieved ${esc(e.retrieved_at.slice(0, 10))}</td></tr>${feedOf(rec, p) ? `
<tr><th scope="row">${esc(PLATFORM[p])}: also from the publisher</th><td>${feedOf(rec, p).added} version${feedOf(rec, p).added === 1 ? '' : 's'} that ${esc(mainSourceName(rec, p))} lacks, from ${link(feedOf(rec, p).repo, feedName(feedOf(rec, p)))} · retrieved ${esc(feedOf(rec, p).retrieved_at.slice(0, 10))}</td></tr>` : ''}`;
    })
    .join('\n');

  const checked = provOf(rec, plats[0]).retrieved_at.slice(0, 10);
  // One date: when we last checked this app (our verification date, else when we last read its listing).
  const updatedOn = verified ? rec.verification.checked_at : checked;
  const updatedLine = `<p class="updated">Last updated: <time datetime="${esc(updatedOn)}">${esc(updatedOn)}</time>${verified ? ` · Verified by ${byAuthor}` : ''}</p>`;

  // ---- security section: VirusTotal score + our own file checks
  const secFiles = [];
  const seenUrls = new Set();
  for (const p of plats) {
    for (const i of sortInstallers(latestOf[p].installers)) {
      if (seenUrls.has(i.url)) continue;
      seenUrls.add(i.url);
      const vf = VERIF_FILES.get(rec.slug)?.get(i.url);
      const sha = (vf?.computed_sha256 || i.sha256 || '').toLowerCase();
      const vt = sha ? VT[sha] : null;
      let score = null;
      let flagged = 0;
      let engines = 0;
      if (vt?.found) {
        const st = vt.stats || {};
        engines = (st.malicious || 0) + (st.suspicious || 0) + (st.harmless || 0) + (st.undetected || 0);
        flagged = (st.malicious || 0) + (st.suspicious || 0);
        if (engines > 0) score = Math.round((100 * (engines - flagged)) / engines);
      }
      secFiles.push({ p, i, vf, sha, vt, score, flagged, engines });
    }
  }
  const scanned = secFiles.filter((f) => f.score !== null);
  const worst = scanned.length ? scanned.reduce((a, b) => (b.score < a.score ? b : a)) : null;
  const flaggedAll = scanned.reduce((n, f) => n + f.flagged, 0);
  const maxFlagged = scanned.reduce((n, f) => Math.max(n, f.flagged), 0);
  const partial = scanned.length < secFiles.length;
  // Three colours only. Green: at most 1 engine flagged any scanned file (a lone flag among 50+ engines is usually a
  // false alarm, and it is still listed under Detections). Orange: 2-3 engines flagged one file. Red: 4 or more.
  // No score, no ring.
  const ringClass = !worst ? 'none' : maxFlagged <= 1 ? 'ok' : maxFlagged <= 3 ? 'warn' : 'bad';
  const resultLabel = !worst ? 'Not scanned yet' : maxFlagged === 0 ? (partial ? 'No detections so far' : 'Clean') : maxFlagged === 1 ? 'Mostly clean' : maxFlagged <= 3 ? 'Some detections' : 'Many detections';
  const scanDates = scanned.map((f) => f.vt.scanned_at).filter(Boolean).sort();
  const hashCell = (f) =>
    f.vf?.hash === 'match' ? 'Matches the manifest (re-computed)'
    : f.vf?.hash === 'MISMATCH' ? '<strong>Does not match the manifest</strong>'
    : f.vf?.hash === 'no-upstream-hash' ? 'Computed by us; the source lists no hash'
    : 'Copied from the manifest, not re-computed';
  const SIG = { valid: 'Valid', unsigned: 'Not signed', invalid: 'Could not be validated', 'not-applicable': 'Not applicable', 'not-checked': 'Not checked' };
  const sigCell = (f) => (f.vf ? SIG[f.vf.signature.status] || 'Not checked' : 'Not checked');
  const vtCell = (f) =>
    !f.sha ? '—'
    : f.score !== null ? `${link(vtUrl(f.sha), `${f.flagged}/${f.engines} flagged`)}`
    : f.vt && f.vt.found === false ? `${link(vtUrl(f.sha), 'Open')} <span class="host">not on VirusTotal</span>`
    : `${link(vtUrl(f.sha), 'Look up')} <span class="host">not looked up yet</span>`;
  const fileRows = secFiles
    .map(
      (f) => `<tr>
<td><span class="fn">${esc(f.i.filename)}</span><span class="host">${esc(PLATFORM[f.p])} · ${esc(archLabel(f.i))}</span></td>
<td>${f.sha ? `<code class="hash">${esc(f.sha)}</code>` : '<span class="host">Not provided</span>'}</td>
<td>${hashCell(f)}</td>
<td>${sigCell(f)}</td>
<td>${vtCell(f)}</td>
<td>${f.sha ? malwareCell(f.sha) : '—'}</td>
</tr>`,
    )
    .join('\n');
  // ---- Flathub-style fact row: platforms, license/price, safety. Every value comes from data we hold.
  const ICON = {
    platforms: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
    license: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18M5 7h14M5 7l-3 7a3 3 0 0 0 6 0L5 7zM19 7l-3 7a3 3 0 0 0 6 0l-3-7z"/></svg>',
    history: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>',
    safe: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/></svg>',
    medium: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M12 8v5M12 16.5v.5"/></svg>',
    high: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M9.5 9.5l5 5M14.5 9.5l-5 5"/></svg>',
    none: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M9.7 9.8a2.4 2.4 0 1 1 3.4 2.2c-.7.4-1.1.9-1.1 1.7M12 16.5v.5"/></svg>',
  };
  const flaggedWorst = scanned.length ? scanned.reduce((a, b) => (b.flagged > a.flagged ? b : a)) : null;
  // A file whose re-computed SHA-256 does not match the published checksum is never rated better than Medium risk, whatever VirusTotal says.
  const hashMis = rec.verification.summary?.hash || { mismatch: 0, total: 0 };
  const safetyScan = !worst
    ? { cls: 'none', icon: ICON.none, label: 'Not scanned', cap: 'No VirusTotal result yet' }
    : ringClass === 'ok'
      ? { cls: 'ok', icon: ICON.safe, label: partial ? 'Safe so far' : 'Safe', cap: partial ? `${scanned.length} of ${secFiles.length} files scanned${maxFlagged === 1 ? ', 1 engine flagged' : ''}` : maxFlagged === 1 ? `1 of ${flaggedWorst.engines} engines flagged` : 'VirusTotal scan' }
      : ringClass === 'warn'
        ? { cls: 'warn', icon: ICON.medium, label: 'Medium risk', cap: `${flaggedWorst.flagged} of ${flaggedWorst.engines} engines flagged` }
        : { cls: 'bad', icon: ICON.high, label: 'High risk', cap: `${flaggedWorst.flagged} of ${flaggedWorst.engines} engines flagged` };
  // A latest file listed on MalwareBazaar is likewise never rated better than Medium risk (older versions never change the rating).
  const mbListed = secFiles.filter((f) => malwareOf(f.sha)?.counts); // reviewed false positives do not count
  const mbReviewed = secFiles.filter((f) => malwareOf(f.sha)?.listed && !malwareOf(f.sha).counts);
  const mbChecked = secFiles.filter((f) => malwareOf(f.sha));
  const safety = hashMis.mismatch && safetyScan.cls !== 'bad'
    ? { cls: 'warn', icon: ICON.medium, label: 'Medium risk', cap: `${hashMis.mismatch} of ${hashMis.total} downloads do not match the published checksum` }
    : mbListed.length && safetyScan.cls !== 'bad'
      ? { cls: 'warn', icon: ICON.medium, label: 'Medium risk', cap: `${mbListed.length} of ${secFiles.length} latest files listed on MalwareBazaar` }
      : safetyScan;
  // What the rating means, shown on hover or keyboard focus (the same words go to screen readers).
  const SAFETY_MEANS = {
    // Said with the real count: "No security engine" (none flagged) or "Only 1 security engine" (one flagged).
    ok: `${maxFlagged ? 'Only 1 security engine' : 'No security engine'} on VirusTotal flagged ${partial ? 'the files scanned so far' : 'the latest files'}, and no checksum failed.${maxFlagged ? ' A single flag among about 70 engines is usually a false alarm.' : ''}${partial ? ' Some files have no VirusTotal report yet.' : ''}`,
    warn: hashMis.mismatch
      ? 'A downloaded file does not match the checksum its package catalog publishes. Read the security details before you install.'
      : mbListed.length && safetyScan.cls !== 'warn'
      ? 'A latest file is listed on MalwareBazaar, a public collection of files people submitted as malware. Well-known tools sometimes end up there because attackers misuse them, so read the security details before you install.'
      : 'Two or three security engines on VirusTotal flagged a file. Often a false alarm, but read the security details before you install.',
    bad: 'Four or more security engines on VirusTotal flagged a file. Read the security details before you install.',
    none: 'VirusTotal has no report for these files yet, so there is no rating. The checksums can still be checked.',
  };
  // The same score as the ring in the Security section (the lowest-scoring file). Left out when a checksum mismatch or a
  // MalwareBazaar listing lowered the rating: the score only covers VirusTotal, so "Medium risk 100/100" would mislead.
  const badgeScore = worst && safety === safetyScan ? worst.score : null;
  const safeBadgeWith = (score) => `<span class="safe-wrap"><a class="safe-badge" href="#security" aria-describedby="safe-tip" aria-label="Safety: ${esc(safety.label)}. ${esc(safety.cap)}.${score === null ? '' : ` Score ${score} out of 100.`} Jump to the security details"><span class="pill ${safety.cls}">${safety.icon}${esc(safety.label)}${score === null ? '' : `<span class="safe-score"><strong>${score}</strong>/100</span>`}</span></a><span class="safe-tip" id="safe-tip" role="tooltip"><strong>${esc(safety.label)}:</strong> ${esc(SAFETY_MEANS[safety.cls])} <span class="st-cap">${esc(safety.cap)}.</span></span></span>`;

  // Flagged files: list each engine and its label exactly as VirusTotal reports it. We add no interpretation.
  const flaggedFiles = secFiles.filter((f) => f.flagged > 0 && f.vt?.detections?.length);
  const detectionsHtml = flaggedFiles.length
    ? `<details class="det"><summary>Detections (${flaggedFiles.reduce((n, f) => n + f.vt.detections.length, 0)} from ${flaggedFiles.length} file${flaggedFiles.length === 1 ? '' : 's'})</summary>
<div class="body">
${flaggedFiles
  .map(
    (f) => `<h4>${esc(f.i.filename)}: flagged by ${f.flagged} of ${f.engines} engines</h4>
<div class="scroll"><table><thead><tr><th scope="col">Engine</th><th scope="col">Type</th><th scope="col">Label</th></tr></thead><tbody>
${f.vt.detections.map((d) => `<tr><td>${esc(d.engine)}</td><td>${esc(d.category)}</td><td>${esc(d.result || '')}</td></tr>`).join('\n')}
</tbody></table></div>
<p class="pin">${link(vtUrl(f.sha), 'Full VirusTotal report')}${f.vt.scanned_at ? ` · scanned ${esc(f.vt.scanned_at)}` : ''}</p>`,
  )
  .join('\n')}
<p class="pin">These are the security vendors’ own labels, shown exactly as VirusTotal reports them. We do not edit or interpret them. A detection does not by itself mean a file is malicious. Read the full report and see our <a href="/security/">Security and Trust Center</a>.</p>
</div></details>`
    : '';
  const firstReport = (scanned[0] || secFiles.find((f) => f.sha))?.sha;

  // ---- evidence grid under the lead: VirusTotal, where the download goes, SHA-256, license. Each card links to its proof
  // and says when it was last checked.
  const EV_ICON = {
    vt: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>',
    src: '<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>',
    sha: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M9 15l2 2 4-4"/>',
    lic: '<path d="M12 3v18M5 7h14M5 7l-3 7a3 3 0 0 0 6 0L5 7zM19 7l-3 7a3 3 0 0 0 6 0l-3-7M8 21h8"/>',
  };
  // Title and value only: the details (counts, hosts, dates, links) are in the downloads and Security sections below.
  const evCard = (ico, title, value, cls) => `<li class="ev"><div class="ev-h"><svg viewBox="0 0 24 24" aria-hidden="true">${EV_ICON[ico]}</svg>${esc(title)}</div><div class="ev-v${cls ? ` ${cls}` : ''}">${esc(value)}</div></li>`;
  const day = (iso) => (iso ? `<time datetime="${esc(String(iso).slice(0, 10))}">${esc(String(iso).slice(0, 10))}</time>` : '');
  const rootOf = (h) => String(h || '').toLowerCase().replace(/^www\./, '').split('.').slice(-2).join('.');
  const hostOfUrl = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
  const firstFile = secFiles[0];
  const pe = provOf(rec, plats[0]);
  // The manifest this version was read from, at the exact catalog commit we read.
  const manifestAt = (p, v) => {
    const e = provOf(rec, p);
    return e?.source === 'winget-pkgs' && e.commit && v?.manifest_dir ? gh(e.commit, v.manifest_dir) : sourceTree(e);
  };
  const vtCard = (() => {
    const f = flaggedWorst || scanned[0] || firstFile;
    if (!worst) return evCard('vt', 'VirusTotal', 'Not scanned', 'muted', 'No VirusTotal report yet');
    // Green ("Scanned") up to one flag, as the safety badge counts it; otherwise the count itself, in orange or red.
    const value = ringClass === 'ok' ? 'Scanned' : `${flaggedWorst.flagged} of ${flaggedWorst.engines} flagged`;
    const flags = maxFlagged ? `${flaggedWorst.flagged}/${flaggedWorst.engines} engines flagged` : 'No engine flagged';
    return evCard('vt', 'VirusTotal', value, ringClass, `${ringClass === 'ok' ? flags : `in ${esc(flaggedWorst.i.filename)}`}${partial ? ` · ${scanned.length}/${secFiles.length} files` : ''}${scanDates.length ? ` · ${day(scanDates.at(-1))}` : ''}`);
  })();
  const srcCard = (() => {
    const i = firstFile?.i;
    if (!i) return '';
    const host = i.host || hostOfUrl(i.url);
    const site = [u.publisher, u.homepage].map(hostOfUrl).filter(Boolean);
    const gh = /(^|\.)github\.com$|githubusercontent\.com$/.test(host) ? (/github\.com\/([^/]+)\/([^/]+)\//.exec(i.url) || []) : [];
    const ownerSites = [u.publisher, u.homepage, u.repository, ...(rec.urls?.documentation || []).map((d) => d.url)].filter(Boolean).map(String);
    const ghOfficial = gh[1] && ownerSites.some((x) => new RegExp(`github\\.com/${gh[1]}(/|$)`, 'i').test(x));
    const others = [...new Set(secFiles.map((f) => f.i.host).filter((h) => h && h !== host))];
    const more = others.length ? ` · +${others.length} other host${others.length === 1 ? '' : 's'}` : '';
    const via = `named in the ${esc(sourceName(pe))} listing`;
    if (site.some((h) => rootOf(h) === rootOf(host))) return evCard('src', 'Download source', 'Official', '', `Publisher’s own site · <strong>${esc(host)}</strong>${more}`);
    if (gh[1]) return evCard('src', 'Download source', ghOfficial ? 'Official' : 'GitHub release', '', `${ghOfficial ? 'Publisher’s GitHub release' : 'GitHub release'} · <strong>${esc(`${gh[1]}/${gh[2]}`)}</strong>${more}`);
    return evCard('src', 'Download source', 'Official link', '', `<strong>${esc(host)}</strong>, ${via}${more}`);
  })();
  const shaCard = (() => {
    const v = latestOf[plats[0]];
    const mUrl = manifestAt(plats[0], v);
    const manifest = `${esc(sourceName(pe))} ${mUrl ? 'manifest' : 'listing'}`;
    const hasSha = secFiles.some((f) => f.sha);
    if (hashMis.mismatch) return evCard('sha', 'SHA-256', 'Mismatch', 'bad', `${hashMis.mismatch} of ${hashMis.total} differ from the ${manifest} · ${day(rec.verification.checked_at)}`);
    if (rec.verification.checks?.hash_recomputed && hashMis.match) return evCard('sha', 'SHA-256', 'Verified', 'ok', `Matches the ${manifest} · ${day(rec.verification.checked_at)}`);
    if (hasSha) return evCard('sha', 'SHA-256', 'Published', '', `From the ${manifest} · not re-computed yet · ${day(pe.retrieved_at)}`);
    return evCard('sha', 'SHA-256', 'Not provided', 'muted', `The ${manifest} lists no checksum`);
  })();
  const licCard = (() => {
    const lt = licenseType(rec);
    const name = rec.license.name || 'Not stated';
    return evCard('lic', 'License', name.length > 28 ? `${name.slice(0, 27)}…` : name, '', lt ? esc(lt.text.split(' · ')[0]) : 'Not stated in the listing');
  })();
  const evidenceHtml = `<section class="evidence" aria-label="Safety evidence"><ul class="ev-grid">
${vtCard}
${srcCard}
${shaCard}
${licCard}
</ul></section>`;
  const securityHtml = `<section id="security" aria-labelledby="h-security">
<h2 id="h-security">Is ${esc(rec.name)} safe?</h2>
<div class="sec-score">
${worst ? `<div class="ring ${ringClass}" style="--p:${worst.score}" role="img" aria-label="Score ${worst.score} out of 100"><span><strong>${worst.score}</strong><small>/100</small></span></div>` : ''}
<div>
<p class="sec-result">Score result: <strong class="r-${ringClass}">${resultLabel}</strong></p>
${mbListed.length ? `<p class="sec-warn"><strong>Listed on MalwareBazaar:</strong> ${mbListed.slice(0, 3).map((f) => `<a href="${esc(mbUrl(f.sha))}" rel="noopener nofollow">${esc(f.i.filename)}</a>`).join(', ')}${mbListed.length > 3 ? ' and more' : ''} ${mbListed.length === 1 ? 'is' : 'are'} in MalwareBazaar, a public collection of files people submitted as malware. Well-known tools sometimes end up there because attackers misuse them, and the listing does not say which this is, so we rate ${esc(rec.name)} no better than Medium risk. <a href="/about/#malware-check">How the malware check works</a></p>` : ''}
${hashMis.mismatch ? `<p class="sec-warn"><strong>Checksum mismatch:</strong> ${hashMis.mismatch} of ${hashMis.total} downloads we fetched do not match the checksum in the package catalog. The score above covers only VirusTotal’s scan, so we rate ${esc(rec.name)} no better than Medium risk until this is explained.</p>` : ''}
${worst
    ? `<p>${maxFlagged === 0
        ? `None of the ${worst.engines} security engines on VirusTotal flagged ${scanned.length === 1 ? 'the scanned file' : `any of the ${scanned.length} scanned files`}.`
        : `${scanned.filter((f) => f.flagged).slice(0, 3).map((f) => `<strong>${esc(f.i.filename)}</strong> was flagged by ${f.flagged} of ${f.engines} engines`).join('; ')}${scanned.filter((f) => f.flagged).length > 3 ? ' (and more)' : ''}. ${maxFlagged === 1 ? 'One engine alone does not change the rating, and its label is listed under Detections.' : 'Open the full report before you run it.'}`}</p>
${partial ? `<p><strong>Covers ${scanned.length} of ${secFiles.length} files.</strong> The rest have no VirusTotal report yet, so this result does not speak for them.</p>` : ''}
<ul class="checks"><li>${flaggedAll} flagged in total</li><li>${scanned.length} of ${secFiles.length} files scanned</li><li>${worst.engines} engines</li></ul>`
    : `<p>We have no VirusTotal result for this software yet, so we show no score. The links below open VirusTotal's own page for each file.</p>`}
</div>
</div>
<div class="partner"><strong>${worst ? 'Scanned with VirusTotal' : 'Scores come from VirusTotal'}</strong><span>Score = share of engines that did not flag the lowest-scoring file. 100 means none flagged. <a href="/security/">How we score</a></span></div>

<h3>Scan info</h3>
<div class="card"><dl class="facts">
<dt>Last scan</dt><dd>${scanDates.length ? `<time datetime="${esc(scanDates.at(-1))}">${esc(scanDates.at(-1))}</time>` : 'Not scanned yet'}</dd>
<dt>Scan provider</dt><dd>VirusTotal${firstReport ? ` · ${link(vtUrl(firstReport), 'Full report')}` : ''}</dd>
<dt>Malware check</dt><dd>${mbChecked.length ? `${mbListed.length ? `${mbListed.length} of ${secFiles.length} latest files listed on MalwareBazaar` : mbReviewed.length ? `${mbReviewed.length === 1 ? '1 latest file' : `${mbReviewed.length} latest files`} listed on MalwareBazaar, reviewed as a false positive` : `No latest file listed on MalwareBazaar`} · checked <time datetime="${esc(mbChecked.map((f) => malwareOf(f.sha).checked_at).sort().at(-1))}">${esc(mbChecked.map((f) => malwareOf(f.sha).checked_at).sort().at(-1))}</time> · <a href="/about/#malware-check">How it works</a>` : 'Not checked yet'}</dd>
</dl></div>

<h3>File integrity</h3>
<div class="scroll"><table>
<thead><tr><th scope="col">File</th><th scope="col">SHA-256</th><th scope="col">Hash check</th><th scope="col">Signature</th><th scope="col">VirusTotal</th><th scope="col"><a href="/about/#malware-check">Malware check</a></th></tr></thead>
<tbody>
${fileRows}
</tbody></table></div>
<div class="scroll" style="margin-top:12px"><table>
<tbody>
<tr><th scope="row">Hash re-computed by Everyversion</th><td>${hashRow}</td></tr>
<tr><th scope="row">Code signature checked</th><td>${sigRow}</td></tr>
</tbody></table></div>

${detectionsHtml}
<details class="prov"><summary>Source and provenance</summary>
<div class="body"><div class="scroll"><table><tbody>
${verifyRows}
</tbody></table></div></div></details>
</section>`;

  const nm = esc(rec.name);
  // ---- FAQ: every answer is built from data we hold (our checks, VirusTotal, the package catalogs, the publisher's own links).
  const site = u.homepage ? `${nm}’s official website` : null; // plain text: the FAQ carries no links
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const sumV = rec.verification.summary;
  const safeA = [];
  safeA.push(rec.verification.level >= 1 ? `We host no installers. Every download button goes to the download location named in the package listing, and the checks below were run on those files.` : `We host no installers. Every download button goes to the download location named in the package listing.`);
  if (rec.verification.level >= 1 && sumV) {
    const h = sumV.hash;
    const g = sumV.signature;
    safeA.push(
      `On ${esc(rec.verification.checked_at)} we downloaded the latest ${h.total === 1 ? 'installer' : plural(h.total, 'installer')} from those sources and re-computed the SHA-256${h.total === 1 ? '' : ' of each'}: ${h.total === 1 ? (h.match ? 'it matches' : h.mismatch ? 'it does not match' : 'there was no catalog hash to compare') : `${h.match} of ${h.total} match`} the package catalog’s value${h.total === 1 ? '' : `${h.mismatch ? `, ${h.mismatch} do not` : ''}${h.no_upstream ? `, ${h.no_upstream} had no catalog hash to compare` : ''}`}. Code signatures: ${g.valid} valid${g.unsigned ? `, ${g.unsigned} not signed` : ''}${g.invalid ? `, ${g.invalid} could not be validated` : ''}${g.not_applicable ? `, ${g.not_applicable} not applicable (archives and similar)` : ''}.`,
    );
  } else {
    safeA.push(`The checksums on this page are ${allCustom ? 'taken from the SHA-256 files the publisher posts next to each download' : 'copied from the package catalog'}. We have not re-computed them or checked signatures for ${nm} yet.`);
  }
  if (!worst) {
    safeA.push(`VirusTotal has no report for these files yet, so we show no safety rating.`);
  } else {
    const flaggedF = scanned.filter((f) => f.flagged > 0);
    safeA.push(
      maxFlagged === 0
        ? `VirusTotal: none of its ${worst.engines} security engines flagged ${scanned.length === 1 ? 'the scanned file' : `any of the ${scanned.length} scanned files`}.`
        : maxFlagged === 1
          ? `VirusTotal: one engine out of ${flaggedWorst.engines} flagged ${esc(flaggedWorst.i.filename)}. A single flag among that many engines is usually a false alarm. We still list it under Detections.`
          : `VirusTotal: ${flaggedWorst.flagged} of ${flaggedWorst.engines} engines flagged ${esc(flaggedWorst.i.filename)}${flaggedF.length > 1 ? ` (and ${flaggedF.length - 1} other file${flaggedF.length === 2 ? '' : 's'})` : ''}. Read the full report before you run it.`,
    );
    if (partial) safeA.push(`Reports exist for ${scanned.length} of ${secFiles.length} files, so the rating does not cover the rest.`);
    if (rec.verification.level < 1) safeA.push(`These VirusTotal results are for the file hashes listed in the ${allCustom ? 'publisher’s checksum files' : 'package catalog'}. We have not downloaded the files ourselves.`);
  }
  if (hashMis.mismatch) safeA.push(`Because ${hashMis.mismatch === 1 ? 'one download does' : `${hashMis.mismatch} downloads do`} not match the published checksum, we rate ${esc(rec.name)} no better than Medium risk until the difference is explained. The publisher may have replaced the file after the catalog entry was written.`);
  safeA.push(`Our rating: <strong>${esc(safety.label)}</strong>. No check is a guarantee. See the security details above and our Security and Trust Center.${site ? ` Publisher’s website: ${site}.` : ''}`);

  const mac = latestOf.macos;
  const autoUpd = mac?.cask?.auto_updates === true;
  const docsLink = u.documentation?.length || u.support ? `${nm}’s documentation` : null;
  const where = docsLink ? ` (see ${docsLink})` : site ? ` (see ${site})` : '';
  const multi = plats.length > 1;
  // Answered only when Homebrew says the Mac app updates itself; with no data the question is left out, not filled with "we cannot say".
  const updateA = autoUpd
    ? `${multi ? 'On a Mac, ' : ''}${multi ? `Homebrew lists ${nm}` : `Yes, most likely. Homebrew lists ${nm}`} as updating itself, so an older build will likely offer, or simply install, the newest release when you open it. To keep an old version, look for an automatic-update setting in ${nm}${where} and turn it off before you rely on it.`
    : null;

  const priceA = {
    'open-source': `No. ${nm} is free and open source (license: ${esc(rec.license.name)}).`,
    freeware: `No. ${nm} is freeware (license: ${esc(rec.license.name)}).`,
    'free-to-download': `It is free to download and use, but ${nm} may also offer paid plans or extra features (license: ${esc(rec.license.name)}).`,
    paid: `${nm} is paid software (license: ${esc(rec.license.name)}). The publisher offers a free trial.`,
  }[rec.pricing.status];
  const priceTail = (['free-to-download', 'paid'].includes(rec.pricing.status) ? (u.purchase ? ' For current pricing, see the publisher’s pricing page.' : site ? ` For current pricing, see ${site}.` : '') : '');
  const priceFull = priceA ? priceA + priceTail : null;

  const verClause = (p) => {
    const all = versionsOf(rec, p);
    const oldest = all.at(-1);
    const total = rec.versions_total[p];
    if (p === 'macos' && !customOf(p)) return `only the current release (${esc(all[0].version)}) is listed, because older Mac builds are not kept in the package listing`;
    return `we list ${plural(all.length, 'version')}, from ${esc(oldest.version)}${oldest.release_date ? ` (${esc(oldest.release_date)})` : ''} up to ${esc(all[0].version)}${total > all.length ? ` (the catalog has ${total}, and we keep the newest ${all.length})` : ''}`;
  };
  const winAll = plats.includes('windows') ? versionsOf(rec, 'windows') : [];
  const versionsA = (plats.length > 1
    ? `For ${PLATFORM[plats[0]]}, ${verClause(plats[0])}, and for ${plats.slice(1).map((p) => `${PLATFORM[p]}, ${verClause(p)}`).join(', and for ')}.`
    : `${verClause(plats[0]).replace(/^we list/, 'We list').replace(/^only/, 'Only')}.`) +
    (!winAll.length ? '' : winAll.length <= PAGE_VERSIONS ? ` This page shows ${plats.length > 1 ? 'all of the Windows versions' : 'all of them'}.` : ` This page shows the newest ${PAGE_VERSIONS}${plats.length > 1 ? ' Windows versions' : ''}; the JSON and Markdown files for this app list all ${winAll.length}${plats.length > 1 ? ' Windows versions' : ''}.`);

  const hostsOf = (p) => [...new Set(latestOf[p].installers.map((i) => i.host))].join(', ');
  const linksA = `They go straight to the source named in the ${allCustom ? 'publisher’s release feed' : 'package catalog'}, with nothing added by us: ${plats.length > 1 ? plats.map((p, k) => `${k === 0 ? 'for' : 'and for'} ${PLATFORM[p]}, to ${esc(hostsOf(p))}`).join(', ') : `to ${esc(hostsOf(plats[0]))}`}. We host no files. Compare the SHA-256 shown next to each file with the one you compute after downloading.${site ? ` Publisher’s website: ${site}.` : ''}`;

  const faqItems = [
    { q: `Is ${rec.name} safe to download from here?`, a: safeA.map((x) => `<p>${x}</p>`).join('\n') },
    updateA && { q: `Does ${rec.name} update itself after I install an old version?`, a: `<p>${updateA}</p>` },
    priceFull && { q: `Does ${rec.name} cost anything?`, a: `<p>${priceFull}</p>` },
    { q: `Which versions of ${rec.name} are listed here, and how far back?`, a: `<p>${versionsA}</p>` },
    { q: 'Where do the download links go?', a: `<p>${linksA}</p>` },
  ].filter(Boolean);
  const unesc = (h) => h.replace(/<br>/g, ' ').replace(/<\/p>\s*<p>/g, ' ').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const faqHtml = `<section id="faq" aria-labelledby="h-faq">
<h2 id="h-faq">${esc(rec.name)} FAQ</h2>
${faqItems.map((f) => `<h3>${esc(f.q)}</h3>\n${f.a}`).join('\n')}
</section>`;
  const faqNode = { '@type': 'FAQPage', '@id': `${canonical}#faq`, mainEntity: faqItems.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: unesc(f.a) } })) };

  const icon = ICONS[rec.slug];
  const iconHtml = icon ? `<img class="app-icon${icon.source === 'macos-app-bundle' ? ' app-icon-native' : ''}" src="${iconSrc(rec.slug, icon.ext)}" width="96" height="96" alt="${esc(rec.name)} icon" decoding="async">` : '';

  // Alternatives: the app's peers (same sub-group) when it has any, otherwise same-category apps that share tags. Only strong matches are linked.
  const altRecs = (() => {
    if (!CATS || !primaryCat) return [];
    const all = CATS.alternatives?.[rec.slug] || [];
    const picked = all.some((a) => a.peer) ? all.filter((a) => a.peer) : all.filter((a) => a.shared_tags >= 1);
    return picked.slice(0, ALT_LIMIT).map((a) => RECS_BY_SLUG.get(a.slug)).filter(Boolean);
  })();

  // Every other app from the same publisher, by name, except those already listed as alternatives. No limit: the sidebar
  // scrolls with the page, so a long list (Microsoft, JetBrains) stays reachable.
  const pubRecs = (() => {
    const p = publisherOf(rec);
    const g = p && PUB_GROUPS.get(p.key);
    if (!g || g.slugs.length < 2) return { name: '', recs: [] };
    const taken = new Set([rec.slug, ...altRecs.map((r) => r.slug)]);
    return { name: g.name, recs: g.slugs.filter((s) => !taken.has(s)).map((s) => RECS_BY_SLUG.get(s)).filter(Boolean) };
  })();

  // Sidebar lists of related software, shared by the app page and its old-versions page.
  const appList = (recs) => `<ul>
${recs.map((r) => `<li><a href="/${r.slug}/">${gridIcon(r)}<span><span class="n">${esc(r.name)}</span><span class="v">${esc(r.latest_versions[platsOf(r)[0]])}</span></span></a></li>`).join('\n')}
</ul>`;
  const similarHtml = [
    altRecs.length
      ? `<div class="ov-similar">
<h2>Alternatives to ${esc(rec.name)}</h2>
${appList(altRecs)}
${primaryCat.page ? `<p class="ov-cat"><a href="${catPath(primaryCat.slug)}">All ${primaryCat.count} ${esc(primaryCat.name)}</a></p>` : ''}
</div>`
      : '',
    pubRecs.recs.length
      ? `<div class="ov-similar">
<h2>More from ${esc(pubRecs.name)}</h2>
${appList(pubRecs.recs)}
</div>`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  // Release series (custom sources that publish several series in parallel): one row per series still downloadable.
  const cap = (t) => (t ? t.charAt(0).toUpperCase() + t.slice(1) : '');
  const seriesHtml = rec.release_series?.length
    ? `<section id="series" aria-labelledby="h-series">
<h2 id="h-series">${esc(rec.name)} release series and support</h2>
<p>${esc(rec.name)} is published in several release series at once. The publisher labels each series “regular” or “innovation”; a regular series adds a long-term-support (LTS) line from the patch release shown. Dates come from the publisher’s series feed.</p>
<div class="scroll"><table>
<thead><tr><th scope="col">Series</th><th scope="col">Type</th><th scope="col">Released</th><th scope="col">Newest</th><th scope="col">LTS from</th><th scope="col">Maintenance until</th><th scope="col">Assistance until</th><th scope="col">Downloads removed</th></tr></thead>
<tbody>
${rec.release_series
  .map((r) => {
    const notes = rec.versions.find((v) => v.series === r.series)?.release_notes_url;
    const d = (x) => esc(fmtDate(x) || '—');
    return `<tr><td>${notes ? link(notes, r.series) : esc(r.series)}</td><td>${esc(cap(r.kind))}</td><td>${d(r.release_date)}</td><td>${esc(r.latest_version)}</td><td>${r.lts ? `${esc(String(r.lts.initial_patch || '').replace(/^v/, '') || '—')}${r.lts.release_date ? ` (${esc(fmtDate(r.lts.release_date))})` : ''}` : '—'}</td><td>${d(r.maintenance_ends)}</td><td>${d(r.assistance_ends)}</td><td>${d(r.binary_removal_date)}</td></tr>`;
  })
  .join('\n')}
</tbody></table></div>
</section>`
    : '';


  // ---- "Version history" section: which version runs on which system, what changed between versions, integrity history.
  const compatTable = compat.length
    ? `<div class="scroll"><table class="compat">
<thead><tr><th scope="col">If you need</th><th scope="col">Use</th><th scope="col">Released</th><th scope="col">Why</th></tr></thead>
<tbody>
${compat
  .map((r) => {
    const what = esc(r.label);
    const why = r.kind === 'os'
      ? `The newest version whose ${r.platform === 'windows' ? 'winget manifest' : 'package data'} still lists ${esc(r.basis)} as its minimum; later versions need ${esc(r.now)} or later.`
      : r.kind === 'arch'
      ? (r.platform === 'windows' ? 'The newest version with a 32-bit (x86) installer. Later versions offer 64-bit and ARM builds only.' : 'The newest version with an Intel or Universal download. Later versions are for Apple silicon only.')
      : (r.platform === 'windows' ? 'The oldest listed version with a native ARM64 installer. Earlier ones run on ARM PCs only through emulation, if at all.' : 'The oldest listed version with a native Apple silicon or Universal download. Earlier ones need Rosetta 2.');
    return `<tr><th scope="row">${what}</th><td>${verLink(r.platform, r.v)} ${r.kind === 'first' ? 'or later' : 'or earlier'}</td><td>${esc(fmtDate(r.v.release_date) || '—')}</td><td>${why}</td></tr>`;
  })
  .join('\n')}
</tbody></table></div>
<p class="pin">Worked out from the ${esc(String(plats.filter((p) => p !== 'linux').reduce((n, p) => n + versionsOf(rec, p).length, 0)))} versions we list, so an earlier cut-off outside that list is not shown.</p>`
    : '';
  // Newest versions with something to say, across platforms, newest first by date (or list order).
  const changeRows = plats
    .flatMap((p) => versionsOf(rec, p).slice(0, -1).map((v) => ({ p, v, ch: changesOf[p].get(v.version), flags: noteFlags(v, prevOf(p, v), 2) })))
    .filter((x) => x.ch || x.flags.length);
  const HIST_SHOWN = 8;
  const changesList = changeRows.length
    ? `<ul class="vhist">
${changeRows
  .slice(0, HIST_SHOWN)
  .map((x) => `<li><span class="vh">${esc(PLATFORM[x.p])} ${verLink(x.p, x.v)}${x.v.release_date ? ` <span class="sub">${esc(fmtDate(x.v.release_date))}</span>` : ''}</span><ul>${[
    ...(x.ch?.items || []).map((c) => `<li${c.drop ? ' class="drop"' : ''}>${esc(c.text)}</li>`),
    ...x.flags.map((t) => `<li class="quote">In the release notes: “${esc(t)}”</li>`),
  ].join('')}</ul></li>`)
  .join('\n')}
</ul>
${changeRows.length > HIST_SHOWN ? `<p class="pin">${changeRows.length - HIST_SHOWN} more version${changeRows.length - HIST_SHOWN === 1 ? '' : 's'} with changes${oldPath ? `: <a href="${oldPath}">see them on the old-versions page</a>, under each version` : ', listed under each version below'}.</p>` : ''}`
    : '';
  const hostMoves = plats.flatMap((p) => hostChanges(rec, p).map((h) => ({ p, ...h }))).slice(0, 5);
  const integHtml = (() => {
    if (!integ && !hostMoves.length) return '';
    const signerLine = integ?.signers ? Object.entries(integ.signers).map(([p, names]) => `the newest ${esc(OS_NAME[p])} files are signed by ${esc(joinList(names))}`).join('; ') : '';
    const sumLine = integ
      ? `<p>We have downloaded and checked the newest files of ${esc(rec.name)} on ${integ.check_days} day${integ.check_days === 1 ? '' : 's'} since ${esc(fmtDate(integ.first_checked))}: ${integ.files_checked} file${integ.files_checked === 1 ? '' : 's'} across ${integ.versions_checked} version${integ.versions_checked === 1 ? '' : 's'}${signerLine ? `, and ${signerLine}` : ''}.</p>`
      : '';
    const items = [
      ...integEvents.map((e) => ({ date: e.date, html: `${eventText(e)} <span class="sub">Seen ${esc(fmtDate(e.date))}.</span>` })),
      ...hostMoves.map((h) => ({ date: h.v.release_date || '', html: `${esc(OS_NAME[h.p])} downloads moved from <span class="host">${esc(joinList(h.from))}</span> to <span class="host">${esc(joinList(h.to))}</span> in version ${verLink(h.p, h.v)}.` })),
    ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const list = items.length
      ? `<ul class="integ-list">${items.map((x) => `<li>${x.html}</li>`).join('')}</ul>`
      : integ ? '<p>No changes so far: the same signer each time, no file replaced behind the same address, and every checksum matched.</p>' : '';
    return `${sumLine}\n${list}`;
  })();
  const historyHtml = compatTable || changesList || integHtml
    ? `<section id="history" aria-labelledby="h-history">
<h2 id="h-history">${esc(rec.name)} version history</h2>
${compatTable ? `<h3 id="compat">Which version runs on your system</h3>\n${compatTable}` : ''}
${changesList ? `<h3 id="changes">What changed between versions</h3>\n<p>What each version’s package lists differently from the one before it (processors, package formats, minimum system, install scope, download site), and lines of the publisher’s release notes that say something was removed or dropped.</p>\n${changesList}` : ''}
${integHtml ? `<h3 id="integrity">Integrity history</h3>\n<p>Changes we saw in the files themselves: who signs them, whether they are signed, and files replaced behind the same download address.</p>\n${integHtml}` : ''}
</section>`
    : '';

  const installerTitle = allCustom ? 'What the download is' : 'What the installer does';
  // Sections are separated by <hr>. Empty sections (no description, no changelog) are skipped so no double rules appear.
  const sectionsHtml = [
    `<section id="download" aria-labelledby="h-download">
<div class="dl-head"><h2 id="h-download">Downloads</h2><nav aria-label="Jump to">${changelogHtml ? '<a href="#changelog">Change log</a>' : ''}${oldPath ? `<a href="${oldPath}">Older versions</a>` : hasOld ? '<a href="#versions">Older versions</a>' : ''}</nav></div>
${downloadHtml}
</section>`,
    // "What the installer does" sits at the end of the What's new section; apps without one keep it as its own section.
    changelogHtml
      ? changelogHtml.replace(/<\/section>$/, `<h3 id="installer">${installerTitle}</h3>\n${installerHtml}\n</section>`)
      : `<section id="installer" aria-labelledby="h-installer">
<h2 id="h-installer">${installerTitle}</h2>
${installerHtml}
</section>`,
    descOf(rec) || rec.summary ? `<section id="overview" aria-labelledby="h-overview">
<h2 id="h-overview">Overview</h2>
${overviewHtml(rec)}
</section>` : '',
    `<section id="details" aria-labelledby="h-details">
<h2 id="h-details">${esc(rec.name)} at a glance</h2>
<div class="scroll"><table class="glance"><tbody>
${glance.map(([k, v, attrs = '']) => `<tr${attrs}><th scope="row">${esc(k)}</th><td>${v}</td></tr>`).join('\n')}
</tbody></table></div>
</section>`,
    securityHtml,
    seriesHtml,
    historyHtml,
    `<section id="versions" aria-labelledby="h-versions">
<h2 id="h-versions">${oldPath ? 'Older versions' : hasOld ? 'Old versions' : `All ${esc(rec.name)} versions`}</h2>
${versionsHtml}
</section>`,
    faqHtml,
  ]
    .filter(Boolean)
    .join('\n<hr>\n');

  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › ${esc(rec.name)}</nav>
${similarHtml ? '<div class="ov-layout app-layout">\n' : ''}<article data-slug="${esc(rec.slug)}" data-ver="${esc(latestOf[plats[0]].version)}">
<div class="app-head">
${iconHtml}
<div class="app-head-text">
<h1>${esc(h1)} <span class="h1-ver"${new Set(plats.map((p) => latestOf[p].version)).size > 1 ? ` title="${esc(latestText)}"` : ''}>${esc(latestOf[plats[0]].version)} for ${esc(plats.map((p) => PLATFORM[p]).join(', '))}</span></h1>
<div class="title-actions">${safeBadgeWith(badgeScore)}${aiMenu(rec)}</div>
</div>
</div>
<div class="app-meta">
<p class="dev">Developer: ${u.publisher || u.homepage ? link(u.publisher || u.homepage, rec.publisher) : esc(rec.publisher)}</p>
${updatedLine}
</div>
${rec.summary ? `<p class="lead app-lead">${esc(rec.summary)}</p>` : ''}
${evidenceHtml}

${shotsHtml(rec)}
${sectionsHtml}
</article>
${similarHtml ? `<aside class="ov-side app-side" aria-label="Similar software">\n${similarHtml}\n</aside>\n</div>\n` : ''}${shotsOf(rec).length ? `<script src="/gallery.js?v=${assetHash('gallery.js')}" defer></script>\n` : ''}<script>
document.addEventListener('click',(e)=>{const b=e.target.closest('.copy');if(!b)return;const t=b.dataset.copy,done=()=>{b.textContent='Copied';setTimeout(()=>b.textContent='Copy',1500)},fb=()=>{const a=document.createElement('textarea');a.value=t;a.style.position='fixed';a.style.opacity='0';document.body.appendChild(a);a.select();try{if(document.execCommand('copy'))done()}catch(_){}a.remove()};
if(navigator.clipboard&&window.isSecureContext)navigator.clipboard.writeText(t).then(done,fb);else fb()});
document.addEventListener('click',(e)=>{const shut=(m)=>{const p=m.querySelector('.dl-pop');p.hidden=true;m.querySelector('.dl-install').setAttribute('aria-expanded','false')};
const o=e.target.closest('.dl-opt');if(o){const t=o.dataset.copy,l=o.querySelector('.lbl'),old=l.textContent,done=()=>{l.textContent='Copied';setTimeout(()=>{l.textContent=old;shut(o.closest('.dl-menu'))},1200)},fb=()=>{const a=document.createElement('textarea');a.value=t;a.style.position='fixed';a.style.opacity='0';document.body.appendChild(a);a.select();try{if(document.execCommand('copy'))done()}catch(_){}a.remove()};
if(navigator.clipboard&&window.isSecureContext)navigator.clipboard.writeText(t).then(done,fb);else fb();return}
const b=e.target.closest('.dl-install');document.querySelectorAll('.dl-menu').forEach((m)=>{if(!b||m!==b.closest('.dl-menu'))shut(m)});
if(b){const p=b.closest('.dl-menu').querySelector('.dl-pop'),show=p.hidden;p.hidden=!show;b.setAttribute('aria-expanded',String(show))}});
(()=>{const row=document.getElementById('dl-row'),a=document.querySelector('article[data-slug]');if(!row||!a)return;fetch('/stats-data.php?counts=1').then((r)=>r.ok?r.json():null).then((d)=>{const n=d&&d.apps&&d.apps[a.dataset.slug];if(!n)return;row.querySelector('td').textContent=new Intl.NumberFormat('en').format(n);row.hidden=false}).catch(()=>{})})();
(()=>{const o=()=>{const d=document.getElementById(decodeURIComponent(location.hash.slice(1)));if(d&&d.tagName==='DETAILS'){d.open=true;d.scrollIntoView()}};addEventListener('hashchange',o);o()})();
document.addEventListener('keydown',(e)=>{if(e.key==='Escape')document.querySelectorAll('.dl-menu').forEach((m)=>{m.querySelector('.dl-pop').hidden=true;m.querySelector('.dl-install').setAttribute('aria-expanded','false')})});
${AI_MENU_JS}
</script>`;

  // Version anchors from before the split (#windows-1-2-3): old versions moved to the old-versions page, the latest to Downloads.
  const deepLinkJs = oldPath
    ? `\n<script>(function(){var h=decodeURIComponent(location.hash.slice(1)),L=${JSON.stringify(plats.map((p) => `${p}-${safeId(latestOf[p].version)}`))};if(!/^(windows|macos|linux)-/.test(h)||document.getElementById(h))return;if(L.indexOf(h)>-1)location.replace('#download');else location.replace(${JSON.stringify(oldPath)}+location.hash)})()</script>`
    : '';
  const html = layout({
    title,
    description: desc,
    path,
    body: body + deepLinkJs,
    ld: [{ '@context': 'https://schema.org', '@graph': [websiteNode, publisherNode, software, crumbs, ...verifiedNodes, faqNode] }],
    alternates: `<link rel="alternate" type="application/json" href="/${rec.slug}/${rec.slug}.json">\n<link rel="alternate" type="text/markdown" href="/${rec.slug}/${rec.slug}.md">\n`,
    image: ogImage(rec),
  });

  // ---- old-versions page (apps with more than OLD_SPLIT old versions)
  const oldHtml = oldPath ? (() => {
    const oldUrl = `${SITE.url}${oldPath}`;
    const oldPlats = plats.filter((p) => versionsOf(rec, p).length > 1);
    const first = versionsOf(rec, oldPlats[0]).slice(1);
    const newestOld = first[0];
    const oldest = first.at(-1);
    const when = (v) => (fmtDate(v.release_date) ? ` (${fmtDate(v.release_date)})` : '');
    const platNames = platformList(oldPlats);
    const oTitle = `Download old versions of ${nameWithFormer(rec)}`;
    const oDesc = trunc(`All ${oldCount} old versions of ${rec.name} for ${platNames}, from ${oldest.version} to ${newestOld.version}, with links to the official downloads and SHA-256 checksums.`, 160);
    const latestBtn = `<a class="btn ov-latest" href="${path}">Get latest version</a>`;
    const jump = oldPlats.length > 1 ? `<nav class="ov-jump" aria-label="Platforms">${oldPlats.map((p) => `<a href="#${p}-versions">${esc(PLATFORM[p])}</a>`).join('')}</nav>` : '';
    const pins = oldPlats.includes('windows') && rec.ids.winget;
    const cardVersions = plats.map((p) => `<li>${PLATFORM_ICON[p] || ''}<span>${esc(PLATFORM[p])}</span> <strong>${esc(latestOf[p].version)}</strong></li>`).join('');
    const oBody = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › <a href="${path}">${esc(rec.name)}</a> › Old versions</nav>
<div class="ov-layout">
<article class="ov-main" data-slug="${esc(rec.slug)}">
<h1>${esc(nameWithFormer(rec))} old versions</h1>
<p class="lead">${oldCount} older versions of ${esc(rec.name)} for ${esc(platNames)}, from ${esc(oldest.version)}${when(oldest)} to ${esc(newestOld.version)}${when(newestOld)}. Each one links to the download location named in the package data, with its SHA-256 checksum.</p>
<p class="ov-cta">${latestBtn} <span class="sub">Latest: ${esc(latestText)}</span></p>
${compatTable ? `<section id="compat" aria-labelledby="h-compat">
<h2 id="h-compat">Which version runs on your system</h2>
${compatTable.replace(/href="\/[^"#]*-old-versions\.html#/g, 'href="#').replace(/href="#download"/g, `href="${path}#download"`)}
</section>
<hr>` : ''}
<section id="versions" aria-labelledby="h-versions">
<h2 id="h-versions">Pick a version</h2>
${jump}
${renderVersions('old')}
</section>
<hr>
<section id="before" aria-labelledby="h-before">
<h2 id="h-before">Before you install an old version</h2>
<ul class="clean">
<li><strong>Check the file.</strong> Compare the SHA-256 shown for the file with the one you compute after downloading: ${oldPlats.map((p) => `on ${esc(PLATFORM[p])}, <code>${esc(verifyCmd(p))}</code>`).join('; ')}.</li>
<li><strong>Stop it from updating itself.</strong> Many apps update on their own the next time they start. Turn that off in the app’s settings${pins ? ', and use the winget command shown with each Windows version so winget keeps that version' : ''}.</li>
<li><strong>Older can mean unpatched.</strong> Old releases miss the security fixes that came later. Use the newest version that works for you.</li>
</ul>
<p><a href="${path}">Get the latest version of ${esc(rec.name)}</a>, with its checksums, license and what the installer does.</p>
</section>
</article>
<aside class="ov-side" aria-label="Latest version and similar software">
<div class="ov-card">
<div class="ov-card-head">${gridIcon(rec)}<span class="n">${esc(rec.name)}</span></div>
<ul class="ov-vers">${cardVersions}</ul>
${safeBadgeWith(null).replace('href="#security"', `href="${path}#security"`)}
${latestBtn}
</div>
${similarHtml}
</aside>
</div>
${body.slice(body.indexOf('<script>\ndocument.addEventListener'))}`;
    const oCrumbs = {
      '@type': 'BreadcrumbList',
      '@id': `${oldUrl}#breadcrumb`,
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE.url}/` },
        { '@type': 'ListItem', position: 2, name: rec.name, item: canonical },
        { '@type': 'ListItem', position: 3, name: 'Old versions', item: oldUrl },
      ],
    };
    const oPage = { '@type': 'CollectionPage', '@id': `${oldUrl}#page`, url: oldUrl, name: oTitle, description: oDesc, inLanguage: 'en-US', isPartOf: { '@id': websiteNode['@id'] }, about: { '@id': `${canonical}#software` }, breadcrumb: { '@id': oCrumbs['@id'] } };
    return layout({ title: oTitle, description: oDesc, path: oldPath, body: oBody, ld: [{ '@context': 'https://schema.org', '@graph': [websiteNode, oPage, oCrumbs] }], image: ogImage(rec) });
  })() : null;

  const unavailable = rec.versions.flatMap((v) => v.installers.filter((i) => deadOf(i)).map((i) => ({ platform: v.platform, version: v.version, filename: i.filename, url: i.url, http_status: deadOf(i).status, checked: deadOf(i).checked })));
  const shots = shotsOf(rec).map((it) => ({ url: `${SITE.url}/${rec.slug}/${it.file}`, width: it.width, height: it.height, ...(it.caption ? { caption: it.caption } : {}), ...(shotFrom(rec).platform ? { platform: shotFrom(rec).platform } : {}) }));
  const twin = { ...rec, derived: { canonical_url: canonical, title, h1, installer_summary: Object.fromEntries(plats.map((p) => [p, Object.fromEntries(summaries[p])])), ...(shots.length ? { screenshots: shots } : {}), ...(unavailable.length ? { unavailable_downloads: unavailable } : {}), ...malwareTwin(rec), ...(compat.length ? { compatibility: compat.map((r) => ({ platform: r.platform, kind: r.kind, label: r.label, version: r.v.version, release_date: r.v.release_date || null, ...(r.kind === 'os' ? { minimum_listed: r.basis, later_minimum: r.now } : {}) })) } : {}), ...(integ ? { integrity: integ } : {}) } };

  const md = [
    `# ${h1}`,
    '',
    rec.summary ? `> ${rec.summary}` : '',
    '',
    `- Canonical page: ${canonical}`,
    `- Publisher: ${rec.publisher}`,
    `- Latest: ${latestText}${rec.last_updated ? ` (${rec.platforms.includes('windows') ? 'Windows' : PLATFORM[rec.platforms[0]]} build released ${rec.last_updated})` : ''}`,
    `- Platforms: ${plats.map((p) => OS_NAME[p]).join(', ')}`,
    `- License: ${rec.license.name}${rec.license.url ? ` (${rec.license.url})` : ''}`,
    rec.pricing.status !== 'unknown' ? `- Price: ${PRICE_LABEL[rec.pricing.status]}` : '',
    u.homepage ? `- Website: ${u.homepage}` : '',
    u.support ? `- Support: ${u.support}` : '',
    u.bug_tracker ? `- Bug tracker: ${u.bug_tracker}` : '',
    rec.ids.winget ? `- winget ID: ${rec.ids.winget}` : '',
    rec.ids.winget_previous ? `- Earlier winget ID: ${rec.ids.winget_previous.join(', ')}${rec.formerly ? ` (as ${rec.formerly})` : ''}` : '',
    rec.ids.custom ? `- Source: ${rec.ids.custom} (publisher release feed)` : '',
    rec.ids.homebrew_cask ? `- Homebrew cask: ${rec.ids.homebrew_cask}` : '',
    rec.homebrew_cask_disabled ? `- Homebrew cask status: DISABLED${rec.homebrew_cask_disabled.date ? ` on ${rec.homebrew_cask_disabled.date}` : ''} (${rec.homebrew_cask_disabled.reason}). ${caskDisabledSentence(rec.homebrew_cask_disabled.reason).replace(/\`/g, '')} The macOS download link still works.` : '',
    rec.flathub ? `- Flathub: ${rec.flathub.app_id} — ${rec.flathub.page_url} (app data from Flathub${rec.flathub.license ? `; license listed there: ${rec.flathub.license}` : ''})` : '',
    rec.flathub ? `- Flathub publisher verified: ${rec.flathub.verified ? 'yes' : 'no'}${rec.flathub.verified ? ` (${flathubVerifiedText(rec.flathub)})` : ` (${flathubUnverifiedText(rec.flathub)})`}` : '',
    `- Verification: level ${rec.verification.level} — ${rec.verification.label}${verified ? ` Checked by ${AUTHOR}.` : ''}`,
    ...rec.provenance.map((e) => `- Source (${OS_NAME[e.platform]}): ${sourceName(e)}${e.commit ? ` @ ${e.commit}` : ''} — ${sourceTree(e)}`),
    '',
    descOf(rec) ? `## Overview\n\n${descOf(rec)}\n` : '',
    FEATURES.get(rec.slug) ? featuresMd(FEATURES.get(rec.slug)) : '',
    (() => { const w = currentWhatsNew(WHATSNEW.get(rec.slug), rec); return w ? `## What’s new in ${w.version}\n\n${w.summary}\n` : ''; })(),
    shots.length ? [`## Screenshots`, '', shotFrom(rec).line, '', ...shots.map((s, i) => `- [Screenshot ${i + 1}${s.caption ? `: ${s.caption}` : ''}](${s.url})`), ''].join('\n') : '',
    allCustom ? '## What the download is' : '## What the installer does',
    '',
    `| |${plats.map((p) => ` ${OS_NAME[p]} |`).join('')}`,
    `|---|${plats.map(() => '---|').join('')}`,
    ...installerTableRows.map(([k, vals]) => `| **${k}** |${vals.map((v) => ` ${v == null ? '—' : v.replace(/\|/g, '\\|')} |`).join('')}`),
    ...caveats.map((p) => `\nHomebrew note shown after install: ${trunc(latestOf[p].cask.caveats, 300)}`),
    '',
    compat.length ? ['## Which version runs on your system', '', ...compat.map((r) => `- ${r.label}: ${r.v.version} or ${r.kind === 'first' ? 'later' : 'earlier'}${r.v.release_date ? ` (${r.v.release_date})` : ''}${r.kind === 'os' ? ` — newest version whose package data lists ${r.basis} as its minimum; later versions need ${r.now} or later` : ''}`), ''].join('\n') : '',
    integ ? ['## Integrity history', '', `Checked the newest files on ${integ.check_days} day(s) from ${integ.first_checked} to ${integ.last_checked}: ${integ.files_checked} file(s) across ${integ.versions_checked} version(s).${integ.signers ? ` Signers now: ${Object.entries(integ.signers).map(([p, n]) => `${OS_NAME[p]} ${n.join(', ')}`).join('; ')}.` : ''}`, '', ...(integEvents.length ? integEvents.map((e) => `- ${e.date} (${OS_NAME[e.platform]}): ${eventText(e, true)}`) : ['- No signer change, signature change, replaced file or checksum mismatch seen.']), ''].join('\n') : '',
    ...plats.flatMap((p) => [
      `## ${OS_NAME[p]}`,
      '',
      `### Versions (newest first)${p === 'macos' && !customOf(p) ? ' — Homebrew lists only the current release' : p === 'linux' && rec.flathub ? ' — Flathub lists only the current release' : ''}`,
      '',
      ...versionsOf(rec, p).flatMap((v) => [
        `#### ${v.version}${v.release_date ? ` — ${v.release_date}` : ''}`,
        '',
        ...sortInstallers(mergeSameFile(v.installers)).map((i) => `- ${i.variant ? `${i.variant}, ` : ''}${(i.archs || [i.architecture]).join(', ')} ${i.type}${(i.scopes || (i.scope ? [i.scope] : [])).length ? ` (${(i.scopes || [i.scope]).join(' or ')})` : ''}${localeLabel(i) && i.locales?.length > 1 ? ` [${localeLabel(i)}]` : ''}${i.version ? ` [version ${i.version}]` : ''}: ${i.filename}\n  - url: ${i.url}${deadOf(i) ? ` (UNAVAILABLE: HTTP ${deadOf(i).status} on ${deadOf(i).checked}; the download button is disabled)` : ''}\n  - sha256: ${i.sha256 || (ownSha(rec.slug, i) ? `${ownSha(rec.slug, i)} (computed by us; the source lists none)` : 'not provided by upstream')}${i.sha256 || ownSha(rec.slug, i) ? `\n  - malware check: ${malwareText(i.sha256 || ownSha(rec.slug, i))}` : ''}`),
        ...((ch) => (ch ? [`Changes from ${ch.prev}: ${ch.items.map((x) => x.text).join(' ')}`] : []))(changesOf[p].get(v.version)),
        ...eventsFor(p, v).map((e) => `Integrity: ${eventText(e, true)}`),
        v.release_notes ? `Release notes${v.release_notes_translated_from ? ` (${v.release_notes_partly_translated ? 'partly ' : ''}translated from ${v.release_notes_translated_from} by Everyversion)` : ''}: ${v.release_notes.replace(/\s+/g, ' ').trim()}` : v.release_notes_url ? `Release notes: ${v.release_notes_url}` : '',
        '',
        pinCmd(rec, v) && p === 'windows' ? `Pin: \`${pinCmd(rec, v)}\`` : installCmd(rec, p) ? `Install: \`${installCmd(rec, p)}\`` : '',
        '',
      ]),
    ]),
  ]
    .filter((l) => l !== undefined)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

  return { html, twin, md, title, desc, oldHtml, oldPath };
}

// ------------------------------------------------------------------ search index

// One small record per app, for the live suggestions: embedded in the home page, and written to /search-index.json for the header search.
const searchIndexOf = (recs) =>
  recs.map((r) => ({
    s: r.slug,
    n: r.name,
    p: r.publisher,
    k: [r.ids.winget || r.ids.custom, ...(r.ids.winget_previous || []), r.formerly, ...(r.tags || [])].filter(Boolean).join(' ').toLowerCase(),
    v: platsOf(r).map((p) => `${PLATFORM[p]} ${r.latest_versions[p]}`).join(' · '),
    ...(ICONS[r.slug] ? { i: ICONS[r.slug].ext, ...(iconHash(r.slug) ? { h: iconHash(r.slug) } : {}) } : {}),
  }));

// ------------------------------------------------------------------ cards

const appCard = (r, plats = platsOf(r), extra = '') => `<li><a class="item" href="/${r.slug}/">${gridIcon(r)}<span class="txt">
<span class="n">${esc(r.name)}</span><br><span class="p">${esc(r.publisher)}</span><br><span class="v">${gridVersions(r, plats)}</span>${extra ? `<br><span class="u">${extra}</span>` : ''}</span>
</a></li>`;

// ------------------------------------------------------------------ categories

const pageCategories = () => (CATS ? CATS.categories.filter((c) => c.page) : []);

function categoryPage(cat) {
  const path = catPath(cat.slug);
  const recOf = (m) => RECS_BY_SLUG.get(m.slug || m);
  const primary = cat.apps.filter((m) => m.role === 'primary').map(recOf).filter(Boolean);
  const also = cat.apps.filter((m) => m.role === 'also').map(recOf).filter(Boolean);
  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
  const grid = (list) => `<ul class="grid">\n${list.sort(byName).map((r) => appCard(r)).join('\n')}\n</ul>`;
  let sections;
  if (cat.groups?.length) {
    const grouped = new Set(cat.groups.flatMap((g) => g.apps));
    const rest = primary.filter((r) => !grouped.has(r.slug));
    sections = [
      ...cat.groups.map((g) => ({ name: g.name, list: g.apps.map((s) => RECS_BY_SLUG.get(s)).filter(Boolean) })),
      ...(rest.length ? [{ name: 'Other tools', list: rest }] : []),
    ];
  } else sections = [{ name: null, list: primary }];
  if (also.length) sections.push({ name: 'Also related', list: also });
  const n = primary.length + also.length;
  const title = cat.title || `Download ${cat.name} software`;
  const description = `${cat.description ? `${cat.description} ` : ''}${n} apps with publisher download links, older versions and SHA-256 checksums.`;
  const others = pageCategories().filter((c) => c.slug !== cat.slug);
  // Facts for the closing description, all counted from the data.
  const members = [...primary, ...also];
  const names = members.map((r) => r.name).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  const listed = members.reduce((t, r) => t + Object.keys(r.versions_total).reduce((a, p) => a + versionsOf(r, p).length, 0), 0);
  const onWin = members.filter((r) => r.platforms.includes('windows')).length;
  const onMac = members.filter((r) => r.platforms.includes('macos')).length;
  const oss = members.filter((r) => r.pricing.status === 'open-source').length;
  const hashed = members.filter((r) => r.verification.level >= 1).length;
  const lead = (cat.lead || `${n} apps in this category. Every one links to the download location named in the publisher’s package data, with a SHA-256 checksum.`).replace(/\{n\}/g, String(n));
  const where = onWin === n && onMac === n ? `All ${n} run on Windows and macOS` : onWin === n ? `All ${n} run on Windows, and ${onMac} also on macOS` : `${onWin} run on Windows and ${onMac} on macOS`;
  const proof = hashed === n ? `For all ${n} we downloaded the installers ourselves and re-computed their SHA-256.` : hashed ? `For ${hashed} of the ${n} we downloaded the installers ourselves and re-computed their SHA-256; for the others the checksums come from the published package listings and are marked as such.` : 'The checksums come from the published package listings and are marked as such.';
  const tail = `The ${n} apps listed here are ${joinList(names)}. ${where}.${oss ? ` ${oss === n ? `All ${n} are` : `Of these, ${oss} are`} open source.` : ''} Between them the site lists ${listed.toLocaleString('en-US')} versions. Older versions are mostly available for Windows; for macOS the current release is usually the one listed. Everyversion hosts no installers: every download button goes to the download location named in the publisher’s package data, normally the publisher’s own server. ${proof}`;
  const aboutHtml = cat.about
    ? `<hr>
<section aria-labelledby="h-about">
<h2 id="h-about">What you’ll find here</h2>
<p>${esc(cat.about)}</p>
<p>${esc(tail)}</p>
</section>`
    : '';
  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › <a href="/categories/">Categories</a> › ${esc(cat.name)}</nav>
<h1>${esc(cat.name)}</h1>
<p class="lead">${esc(lead)}</p>
${sections
  .map((sec, i) => `${i ? '<hr>\n' : ''}<section aria-labelledby="h-cat-${i}">
<h2 id="h-cat-${i}"${sec.name ? '' : ' class="sr"'}>${esc(sec.name || `All ${cat.name}`)}</h2>
${grid(sec.list)}
</section>`)
  .join('\n')}
<hr>
<section aria-labelledby="h-more-cats">
<h2 id="h-more-cats">More categories</h2>
<ul class="chips">
${others.map((c) => `<li><a class="chip" href="${catPath(c.slug)}">${esc(c.name)} <span>${c.count}</span></a></li>`).join('\n')}
</ul>
</section>
${aboutHtml}`;
  return {
    path,
    title,
    description,
    body,
    ld: [
      {
        '@context': 'https://schema.org',
        '@graph': [
          { '@type': 'CollectionPage', '@id': `${SITE.url}${path}#page`, name: title, url: `${SITE.url}${path}`, description, inLanguage: 'en-US', isPartOf: { '@id': `${SITE.url}/#website` } },
          {
            '@type': 'ItemList',
            name: `${cat.name} on Everyversion`,
            numberOfItems: n,
            itemListElement: [...primary, ...also].map((r, i) => ({ '@type': 'ListItem', position: i + 1, name: r.name, url: `${SITE.url}/${r.slug}/` })),
          },
          {
            '@type': 'BreadcrumbList',
            itemListElement: [
              { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE.url}/` },
              { '@type': 'ListItem', position: 2, name: 'Categories', item: `${SITE.url}/categories/` },
              { '@type': 'ListItem', position: 3, name: cat.name, item: `${SITE.url}${path}` },
            ],
          },
        ],
      },
    ],
  };
}

function categoriesHub() {
  const cats = pageCategories();
  const path = '/categories/';
  const title = 'Software categories on Everyversion';
  const description = `Browse ${RECS_BY_SLUG.size} apps by category: browsers, code editors, VPNs, audio and video tools and more, each with publisher download links and SHA-256 checksums.`;
  const sample = (c) => c.apps.filter((m) => m.role === 'primary').slice(0, 4).map((m) => RECS_BY_SLUG.get(m.slug)?.name).filter(Boolean).join(', ');
  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › Categories</nav>
<h1>Software categories</h1>
<p class="lead">${cats.length} categories covering ${new Set(cats.flatMap((c) => c.apps.map((m) => m.slug))).size} of ${RECS_BY_SLUG.size} apps.</p>
<ul class="grid">
${cats.map((c) => `<li><a class="item" href="${catPath(c.slug)}"><span class="txt"><span class="n">${esc(c.name)}</span><br><span class="p">${c.count} apps</span><br><span class="v">${esc(sample(c))}</span></span></a></li>`).join('\n')}
</ul>`;
  return {
    path,
    title,
    description,
    body,
    ld: [
      {
        '@context': 'https://schema.org',
        '@graph': [
          { '@type': 'CollectionPage', '@id': `${SITE.url}${path}#page`, name: title, url: `${SITE.url}${path}`, description, inLanguage: 'en-US', isPartOf: { '@id': `${SITE.url}/#website` } },
          { '@type': 'ItemList', name: 'Categories on Everyversion', numberOfItems: cats.length, itemListElement: cats.map((c, i) => ({ '@type': 'ListItem', position: i + 1, name: c.name, url: `${SITE.url}${catPath(c.slug)}` })) },
          { '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE.url}/` }, { '@type': 'ListItem', position: 2, name: 'Categories', item: `${SITE.url}${path}` }] },
        ],
      },
    ],
  };
}

// ------------------------------------------------------------------ home

function homePage(recs) {
  // Two grids of HOME_GRID apps each: the most recently updated (newest release first), then the newest additions
  // to the catalog that are not already in the first grid. Search covers every app, and every app is linked from
  // its category page and the Windows / Mac listings.
  const HOME_GRID = 9;
  const releasedOn = (r) => r.versions.map((v) => v.release_date).filter(Boolean).sort().at(-1) || r.last_updated || null;
  const shortDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const recent = recs
    .map((r) => ({ r, d: releasedOn(r) }))
    .filter((x) => x.d)
    .sort((x, y) => y.d.localeCompare(x.d) || x.r.name.localeCompare(y.r.name))
    .slice(0, HOME_GRID);
  const items = recent.map(({ r, d }) => appCard(r, platsOf(r), `Updated ${esc(shortDay(d))}`)).join('\n');
  // Newest additions: config/apps.txt is appended to in the order apps are added, under "# added YYYY-MM-DD" lines.
  const shown = new Set(recent.map((x) => x.r.slug));
  const byWinget = new Map(recs.filter((r) => r.ids.winget).map((r) => [r.ids.winget, r]));
  const addedOrder = [];
  let addedOn = null;
  for (const line of readFileSync(join(ROOT, 'config', 'apps.txt'), 'utf8').split('\n')) {
    const t = line.trim();
    const m = t.match(/^#\s*added\s+(\d{4}-\d{2}-\d{2})/);
    if (m) addedOn = m[1];
    else if (t && !t.startsWith('#')) addedOrder.push({ id: t.split(/\s+/)[0], d: addedOn });
  }
  const fresh = addedOrder
    .reverse()
    .map((x) => ({ r: byWinget.get(x.id), d: x.d }))
    .filter((x) => x.r && !shown.has(x.r.slug))
    .slice(0, HOME_GRID);
  const freshItems = fresh.map(({ r, d }) => appCard(r, platsOf(r), d ? `Added ${esc(shortDay(d))}` : '')).join('\n');
  // Search index for the live suggestions: every app, small fields only.
  const searchIndex = JSON.stringify(searchIndexOf(recs)).replace(/</g, '\\u003c');

  const totalVersions = recs.reduce((n, r) => n + Object.values(r.versions_total).reduce((a, b) => a + b, 0), 0);
  const title = 'Everyversion – Find the version that still runs on your machine';
  const description = `Find older versions of ${recs.length} popular apps. Publisher download links, SHA-256 checksums, release notes and a JSON API. No installers hosted.`;
  const nV = totalVersions.toLocaleString('en-US');

  const AGENTS_HTML = `<div class="agents-wrap">
<button type="button" class="agents-btn" id="agents-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="agents-menu">${ICON_ROCKET}For Agents${ICON_UPDOWN}</button>
<div class="agents-menu" id="agents-menu" role="menu" aria-labelledby="agents-btn" hidden>
<button type="button" role="menuitem" class="agents-item" data-copy="${esc(AGENT_PROMPT)}"><span class="lbl">Copy LLMs.txt</span>${ICON_COPY}</button>
<a role="menuitem" class="agents-item" href="https://chatgpt.com/?q=${encodeURIComponent(AGENT_PROMPT)}" rel="noopener"><span>Ask ChatGPT</span>${ICON_EXTERNAL}</a>
<a role="menuitem" class="agents-item" href="https://claude.ai/new?q=${encodeURIComponent(AGENT_PROMPT)}" rel="noopener"><span>Ask Claude</span>${ICON_EXTERNAL}</a>
</div>
</div>`;
  const popular = ['qbittorrent', 'audacity', 'vlc', 'obs-studio', 'gimp', '7-zip', 'blender', 'notepad-plus-plus']
    .map((sl) => recs.find((r) => r.slug === sl))
    .filter(Boolean)
    .map((r) => `<a href="/${r.slug}/">${esc(r.name)}</a>`)
    .join(' · ');
  const browseCats = pageCategories().slice(0, 9);
  const browseHtml = browseCats.length
    ? `<section class="browse" aria-labelledby="h-browse">
<h2 id="h-browse">Browse by category</h2>
<div class="cat-grid">
${browseCats.map((c) => `<a class="cat-cell" href="${catPath(c.slug)}"><span class="top"><span class="nm">${esc(c.name)}</span><span class="ct">${c.count} apps</span></span>${c.description ? `<span class="ds">${esc(c.description)}</span>` : ''}</a>`).join('\n')}
</div>
<p><a class="btn-outline" href="/categories/">Browse all categories</a></p>
</section>

<hr>
`
    : '';
  const body = `
<section class="hero">
<h1>Find the version that still runs on your machine</h1>
<p class="lead">Newer isn’t always better. Every update can add weight, hide the features you used, or slip in adware. Here are ${nV} versions of ${recs.length} apps, each linked to the publisher’s download location, each with a checksum you can verify before you run it.</p>
<form class="hero-search" id="hero-search" role="search" action="/">
<div class="search-box">
<label class="sr" for="q">Search apps</label>
<input id="q" type="search" placeholder="Search apps by name, publisher or tag" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="suggest" aria-autocomplete="list" aria-haspopup="listbox">
<ul id="suggest" class="suggest" role="listbox" aria-label="Matching apps" hidden></ul>
</div>
<button type="submit" class="btn search-btn">Search Everyversion</button>
${AGENTS_HTML}
</form>
<p class="popular">Popular: ${popular}</p>
<ul class="trust" aria-label="What we stand for">
<li><span class="tip" tabindex="0" aria-describedby="t1">Open-source first</span><span class="tipbox" role="tooltip" id="t1">We prioritize open-source and freeware apps. Their licenses generally allow older builds to be kept and shared, so old versions stay legitimate to download.</span></li>
<li><span class="tip" tabindex="0" aria-describedby="t2">Publisher download links</span><span class="tipbox" role="tooltip" id="t2">Each download button points to the location named in the publisher’s package data, normally the publisher’s own server. We can’t guarantee what is there. We host zero installers, so nobody wraps a file in a download manager or bundles extras.</span></li>
<li><span class="tip" tabindex="0" aria-describedby="t3">Paid options clearly labeled</span><span class="tipbox" role="tooltip" id="t3">If an app is paid or has paid tiers, the listing says so. “Free” only appears when the license or the publisher says it.</span></li>
<li><span class="tip" tabindex="0" aria-describedby="t4">Old hardware friendly</span><span class="tipbox" role="tooltip" id="t4">New releases often want more RAM, a newer OS or a faster CPU. We list older versions with the minimum OS each installer declares, so you know before you download.</span></li>
<li><span class="tip" tabindex="0" aria-describedby="t5">Privacy first</span><span class="tipbox" role="tooltip" id="t5">We host zero installers, so no download manager sits between you and the file. Compare the SHA-256 checksum on each listing before you run it.</span></li>
</ul>
</section>

${browseHtml}<section id="apps" aria-labelledby="h-apps">
<h2 id="h-apps">Recently updated</h2>
<p class="pin">The ${recent.length} apps with the newest releases, newest first. Search above finds all ${recs.length} apps.</p>
<ul class="grid" id="list">
${items}
</ul>
</section>
${freshItems ? `
<section id="new-apps" aria-labelledby="h-new">
<h2 id="h-new">New in the catalog</h2>
<p class="pin">The latest apps added to Everyversion, newest first.</p>
<ul class="grid">
${freshItems}
</ul>
</section>
` : ''}
<section aria-label="Request an app">
<aside class="req-cta" aria-labelledby="h-cta">
<div><h2 id="h-cta">Don’t see yours?</h2>
<p>Tell me which app you need. The list grows from your requests.</p></div>
<a class="btn cta-btn" href="/contact/">Request an app</a>
</aside>
</section>
<script>
(()=>{const btn=document.getElementById('agents-btn'),menu=document.getElementById('agents-menu');if(!btn||!menu)return;
const open=(v)=>{menu.hidden=!v;btn.setAttribute('aria-expanded',v?'true':'false')};
btn.addEventListener('click',(e)=>{e.stopPropagation();open(menu.hidden)});
document.addEventListener('click',(e)=>{if(!menu.hidden&&!menu.contains(e.target))open(false)});
document.addEventListener('keydown',(e)=>{if(e.key==='Escape'&&!menu.hidden){open(false);btn.focus()}});
menu.addEventListener('click',(e)=>{const b=e.target.closest('[data-copy]');if(!b)return;const t=b.dataset.copy,l=b.querySelector('.lbl'),old=l.textContent,done=()=>{l.textContent='Copied';setTimeout(()=>{l.textContent=old;open(false)},1200)},
fb=()=>{const a=document.createElement('textarea');a.value=t;a.style.position='fixed';a.style.opacity='0';document.body.appendChild(a);a.select();try{if(document.execCommand('copy'))done()}catch(_){}a.remove()};
if(navigator.clipboard&&window.isSecureContext)navigator.clipboard.writeText(t).then(done,fb);else fb()})})();
</script>
<script type="application/json" id="app-index">${searchIndex}</script>
<script>
(()=>{const q=document.getElementById('q'),box=document.getElementById('suggest'),form=document.getElementById('hero-search'),src=document.getElementById('app-index');if(!q||!box||!form||!src)return;
const apps=JSON.parse(src.textContent),MAX=8;let shown=[],act=-1;
const score=(a,t)=>{const n=a.n.toLowerCase();if(n===t)return 100;if(n.startsWith(t))return 90;if(n.split(/[^a-z0-9]+/).some(w=>w.startsWith(t)))return 80;if(n.includes(t))return 70;
if(t.length>1){if(a.p.toLowerCase().includes(t))return 40;if(a.k.includes(t))return 30}return 0};
const find=(t)=>apps.map(a=>({a,s:score(a,t)})).filter(x=>x.s>0).sort((x,y)=>y.s-x.s||x.a.n.localeCompare(y.a.n));
const mk=(tag,cls,txt)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(txt!=null)e.textContent=txt;return e};
const hl=(el,text,t)=>{const i=text.toLowerCase().indexOf(t);if(i<0||!t){el.textContent=text;return}el.append(text.slice(0,i));const m=mk('mark',null,text.slice(i,i+t.length));el.append(m,text.slice(i+t.length))};
const open=(v)=>{box.hidden=!v;q.setAttribute('aria-expanded',v?'true':'false');if(!v){act=-1;q.removeAttribute('aria-activedescendant')}};
const mark=(i)=>{[...box.children].forEach((li,j)=>{const on=j===i;li.classList.toggle('on',on);li.setAttribute('aria-selected',on?'true':'false');if(on){q.setAttribute('aria-activedescendant',li.id);li.scrollIntoView({block:'nearest'})}});act=i};
const render=()=>{const t=q.value.trim().toLowerCase();box.textContent='';shown=[];if(!t){open(false);return}
const all=find(t);shown=all.slice(0,MAX).map(x=>x.a);
shown.forEach((a,i)=>{const li=mk('li','opt');li.id='sg'+i;li.setAttribute('role','option');li.setAttribute('aria-selected','false');
const link=mk('a');link.href='/'+a.s+'/';link.tabIndex=-1;
if(a.i){const im=mk('img','ico');im.src='/'+a.s+'/icon.'+a.i+(a.h?'?v='+a.h:'');im.width=28;im.height=28;im.alt=a.n+' icon';im.loading='lazy';link.append(im)}else link.append(mk('span','ico ph'));
const tx=mk('span','tx');const nm=mk('span','nm');hl(nm,a.n,t);tx.append(nm,mk('span','sub',a.p+' · '+a.v));link.append(tx);li.append(link);
li.addEventListener('mousemove',()=>{if(act!==i)mark(i)});box.append(li)});
if(all.length>MAX){const li=mk('li','more','Showing '+MAX+' of '+all.length+' matches. Keep typing to narrow it down.');li.setAttribute('role','presentation');box.append(li)}
if(!shown.length){const li=mk('li','none');li.setAttribute('role','presentation');li.append('No app matches “'+q.value.trim()+'”. ');const a=mk('a',null,'Request it');a.href='/contact/';li.append(a,'.');box.append(li)}
open(true);act=-1};
q.addEventListener('input',render);
q.addEventListener('focus',()=>{if(q.value.trim())render()});
q.addEventListener('keydown',(e)=>{if(box.hidden&&e.key==='ArrowDown'&&q.value.trim()){render();e.preventDefault();return}
if(box.hidden)return;
if(e.key==='ArrowDown'){e.preventDefault();if(shown.length)mark((act+1)%shown.length)}
else if(e.key==='ArrowUp'){e.preventDefault();if(shown.length)mark((act-1+shown.length)%shown.length)}
else if(e.key==='Escape'){open(false)}});
form.addEventListener('submit',(e)=>{e.preventDefault();const t=q.value.trim().toLowerCase();if(!t)return;const pick=act>=0?shown[act]:(shown[0]||(find(t)[0]||{}).a);if(pick)location.href='/'+pick.s+'/';else render()});
document.addEventListener('click',(e)=>{if(!form.contains(e.target))open(false)});
})();
</script>`;

  return layout({
    title,
    description,
    path: '/',
    body,
    ld: [
      {
        '@context': 'https://schema.org',
        '@graph': [
          { '@type': 'WebSite', '@id': `${SITE.url}/#website`, name: SITE.name, url: `${SITE.url}/`, inLanguage: 'en-US', description },
          {
            '@type': 'ItemList',
            name: 'Apps on Everyversion',
            numberOfItems: recs.length,
            itemListElement: recs.map((r, i) => ({ '@type': 'ListItem', position: i + 1, name: r.name, url: `${SITE.url}/${r.slug}/` })),
          },
        ],
      },
    ],
  });
}

// ------------------------------------------------------------------ platform pages

function platformPage(plat, recs) {
  const list = recs.filter((r) => r.platforms.includes(plat));
  const name = PLATFORM[plat];
  const path = PLATFORM_PATH[plat];
  const others = Object.keys(PLATFORM_PATH).filter((p) => p !== plat && recs.some((r) => r.platforms.includes(p)));
  const card = (r) => `<li><a class="item" href="/${r.slug}/">${gridIcon(r)}<span class="txt">
<span class="n">${esc(r.name)}</span><br><span class="p">${esc(r.publisher)}</span><br><span class="v">${gridVersions(r, [plat])}</span></span>
</a></li>`;
  // One h2 section per category (in the order of data/categories.json), each with a grid of its apps, A to Z.
  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
  const sections = [];
  if (CATS) {
    const placed = new Set();
    for (const c of CATS.categories) {
      const apps = list.filter((r) => CATS.apps[r.slug]?.primary === c.slug).sort(byName);
      if (!apps.length) continue;
      apps.forEach((r) => placed.add(r.slug));
      sections.push({ id: `cat-${c.slug}`, name: c.name, href: c.page ? catPath(c.slug) : null, apps });
    }
    const rest = list.filter((r) => !placed.has(r.slug)).sort(byName);
    if (rest.length) sections.push({ id: 'cat-other', name: 'Other software', href: null, apps: rest });
  } else sections.push({ id: 'cat-all', name: `All ${name} apps`, href: null, apps: [...list].sort(byName) });
  list.splice(0, list.length, ...sections.flatMap((x) => x.apps)); // the structured-data list follows the order shown
  const items = sections
    .map(
      (x) => `<section id="${x.id}" aria-labelledby="h-${x.id}">
<h2 id="h-${x.id}">${x.href ? `<a href="${x.href}">${esc(x.name)}</a>` : esc(x.name)} <span class="sub">${x.apps.length} app${x.apps.length === 1 ? '' : 's'}</span></h2>
<ul class="grid">
${x.apps.map(card).join('\n')}
</ul>
</section>`,
    )
    .join('\n');
  const title = `Download ${name} software: latest and old versions`;
  const description = `All ${list.length} apps for ${name} on Everyversion. Download links to the locations named in publishers’ package data, older versions and SHA-256 checksums for each.`;
  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › ${esc(name)}</nav>
<h1 class="plat-h1">${PLATFORM_ICON[plat] || ''}${esc(name)} software</h1>
<p class="lead">${list.length} apps for ${esc(name)}. Each one has download links to the location named in the publisher’s package data, older versions, and SHA-256 checksums.${others.length ? ` Looking for another platform? ${others.map((p) => `<a href="${PLATFORM_PATH[p]}">${esc(PLATFORM[p])}</a>`).join(', ')}.` : ''}</p>
<div id="apps">
${items}
</div>
`;
  return {
    path,
    title,
    description,
    body,
    ld: [
      {
        '@context': 'https://schema.org',
        '@graph': [
          { '@type': 'CollectionPage', '@id': `${SITE.url}${path}#page`, name: title, url: `${SITE.url}${path}`, description, inLanguage: 'en-US' },
          {
            '@type': 'ItemList',
            name: `${name} apps on Everyversion`,
            numberOfItems: list.length,
            itemListElement: list.map((r, i) => ({ '@type': 'ListItem', position: i + 1, name: r.name, url: `${SITE.url}/${r.slug}/` })),
          },
          {
            '@type': 'BreadcrumbList',
            itemListElement: [
              { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE.url}/` },
              { '@type': 'ListItem', position: 2, name, item: `${SITE.url}${path}` },
            ],
          },
        ],
      },
    ],
  };
}

// ------------------------------------------------------------------ main

function main() {
  const recs = readdirSync(join(ROOT, 'data', 'apps'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(ROOT, 'data', 'apps', f), 'utf8')))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  applyNotesEn(recs); // Chinese release notes are shown in English (scripts/lib/notes-en.mjs)
  mergeVerification(recs);
  RECS_BY_SLUG = new Map(recs.map((r) => [r.slug, r]));
  PUB_GROUPS = new Map();
  for (const r of recs) {
    const p = publisherOf(r);
    if (!p) continue;
    const g = PUB_GROUPS.get(p.key) || { names: new Map(), slugs: [] };
    g.names.set(p.name, (g.names.get(p.name) || 0) + 1);
    g.slugs.push(r.slug); // recs are sorted by name
    PUB_GROUPS.set(p.key, g);
  }
  for (const g of PUB_GROUPS.values()) g.name = [...g.names].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0][0];
  SEARCH_V = createHash('sha256').update(readFileSync(join(ROOT, 'assets', 'search.js'))).update(JSON.stringify(searchIndexOf(recs))).digest('hex').slice(0, 10);
  HAS_LINUX = recs.some((r) => r.platforms.includes('linux')); // must be set before any page is written: the header is part of every page
  if (CATS) {
    const missing = recs.filter((r) => !CATS.apps[r.slug]).map((r) => r.slug);
    if (missing.length) console.warn(`! ${missing.length} app(s) are not in config/categories.json yet (no category, no alternatives): ${missing.join(', ')}`);
  }

  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  const index = [];
  const oldPages = []; // old-versions pages, listed in their own sitemap
  const stats = { pages: 0, bytes: 0 };
  for (const rec of recs) {
    const { html, twin, md, title, desc, oldHtml, oldPath } = appPage(rec);
    write(`${rec.slug}/index.html`, html);
    if (oldPath) {
      write(oldPath.slice(1), oldHtml);
      oldPages.push({ path: oldPath, lastmod: rec.last_updated || rec.provenance[0].retrieved_at.slice(0, 10) });
    }
    if (ICONS[rec.slug]) cpSync(join(ROOT, 'data', 'icons', ICONS[rec.slug].file), join(DIST, rec.slug, `icon.${ICONS[rec.slug].ext}`));
    if (ogImage(rec)) cpSync(join(ROOT, 'data', 'og', `${rec.slug}.png`), join(DIST, rec.slug, 'og.png'));
    for (const it of shotsOf(rec)) cpSync(join(ROOT, 'data', 'screenshots', rec.slug, it.file), join(DIST, rec.slug, it.file));
    write(`${rec.slug}/${rec.slug}.json`, JSON.stringify(twin, null, 2) + '\n');
    write(`${rec.slug}/${rec.slug}.md`, md);
    stats.pages++;
    stats.bytes += Buffer.byteLength(html);
    index.push({
      slug: rec.slug,
      name: rec.name,
      publisher: rec.publisher,
      summary: rec.summary,
      platforms: rec.platforms,
      latest_versions: rec.latest_versions,
      last_updated: rec.last_updated,
      pricing: rec.pricing.status,
      license: rec.license.name,
      ids: rec.ids,
      ...(CATS?.apps?.[rec.slug] ? { category: CATS.apps[rec.slug].primary } : {}),
      versions_total: rec.versions_total,
      url: `${SITE.url}/${rec.slug}/`,
      json: `${SITE.url}/${rec.slug}/${rec.slug}.json`,
      markdown: `${SITE.url}/${rec.slug}/${rec.slug}.md`,
      title,
      description: desc,
    });
  }

  write('index.html', homePage(recs));
  const totalVersions = recs.reduce((n, r) => n + Object.values(r.versions_total).reduce((a, b) => a + b, 0), 0);
  const apiBytes = JSON.stringify({ site: SITE.url, source: meta, count: index.length, apps: index }, null, 1).length;
  const staticPages = [
    apiPage({ apps: recs.length, versions: totalVersions, categories: pageCategories().length, indexKB: Math.round(apiBytes / 1024) }),
    aboutPage({ apps: recs.length, versions: totalVersions, checked: recs.filter((r) => r.verification.level >= 1).length, badgeJs: `/badge.js?v=${assetHash('badge.js')}` }),
    contactPage(),
    securityPage({ apps: recs.length, checked: recs.filter((r) => r.verification.level >= 1).length, files: [...VERIF_FILES.values()].reduce((n, m) => n + m.size, 0) }),
    legalHub(),
    privacyPage(),
    termsPage(),
    cookiesPage(),
    disclaimerPage(),
    contentPage(),
    statsPage({ statsV: assetHash('stats.js') }),
  ];
  const platformPages = ['windows', 'macos', 'linux'].filter((p) => recs.some((r) => r.platforms.includes(p))).map((p) => platformPage(p, recs));
  staticPages.push(...platformPages);
  if (CATS && pageCategories().length) staticPages.push(categoriesHub(), ...pageCategories().map(categoryPage));
  for (const pg of staticPages) write(`${pg.path.slice(1)}index.html`, layout({ ...pg, ld: pg.ld || [{ '@context': 'https://schema.org', '@type': 'WebPage', name: pg.title, url: `${SITE.url}${pg.path}`, description: pg.description }] }));
  write('api/v1/apps.json', JSON.stringify({ site: SITE.url, source: meta, count: index.length, apps: index }, null, 1) + '\n');
  if (CATS)
    write(
      'api/v1/categories.json',
      JSON.stringify({ site: SITE.url, count: CATS.categories.length, categories: CATS.categories.map((c) => ({ slug: c.slug, name: c.name, count: c.count, ...(c.page ? { url: `${SITE.url}${catPath(c.slug)}` } : {}), apps: c.apps.map((m) => m.slug) })) }, null, 1) + '\n',
    );
  cpSync(join(ROOT, 'assets', 'htaccess'), join(DIST, '.htaccess')); // Apache rules: https + no www, no directory listings, hidden files
  write('search-index.json', JSON.stringify(searchIndexOf(recs)));
  cpSync(join(ROOT, 'assets', 'search.js'), join(DIST, 'search.js'));
  // First-party analytics: the browser script, the stats page script, and the PHP that collects and aggregates (see server/).
  cpSync(join(ROOT, 'assets', 't.js'), join(DIST, 't.js'));
  cpSync(join(ROOT, 'assets', 'gallery.js'), join(DIST, 'gallery.js'));
  cpSync(join(ROOT, 'assets', 'badge.js'), join(DIST, 'badge.js'));
  cpSync(join(ROOT, 'assets', 'stats.js'), join(DIST, 'stats.js'));
  cpSync(join(ROOT, 'assets', 'cristian.jpg'), join(DIST, 'cristian.jpg')); // byline photo, 48 px for sharp 16 px display
  for (const f of ['collect.php', 'stats-data.php', 'analytics-lib.php']) cpSync(join(ROOT, 'server', f), join(DIST, f));
  mkdirSync(join(DIST, 'fonts'), { recursive: true });
  cpSync(join(ROOT, 'assets', 'fonts', 'geist.woff2'), join(DIST, 'fonts', 'geist.woff2'));
  mkdirSync(join(DIST, 'brand'), { recursive: true });
  for (const f of ['logo.svg', 'logo-dark.svg', 'logo.png', 'mark.svg', 'mark-512.png']) cpSync(join(ROOT, 'brand', f), join(DIST, 'brand', f));
  // README badges for projects listed here, at the site root (scripts/badges.mjs draws them; the About page explains how to use them)
  for (const f of ['verified-light.svg', 'verified-dark.svg', 'verified-small.svg']) cpSync(join(ROOT, 'brand', 'badges', f), join(DIST, f));
  for (const f of ['favicon.ico', 'favicon-48x48.png', 'apple-touch-icon.png']) cpSync(join(ROOT, 'assets', f), join(DIST, f));
  cpSync(join(ROOT, 'schema', 'app.schema.json'), join(DIST, 'schema', 'app.schema.json'));

  write(
    '404.html',
    layout({
      title: 'Page not found – Everyversion',
      description: 'That page does not exist. Browse all apps on Everyversion.',
      path: '/404.html',
      body: '<h1>Page not found</h1><p>That app is not in the index yet. <a href="/">Browse all apps</a>.</p>',
    }).replace('<meta property="og:type"', '<meta name="robots" content="noindex">\n<meta property="og:type"'),
  );

  write('robots.txt', `# As a condition of accessing this website, you agree to
# abide by the following content signals:

# (a)  If a content-signal = yes, you may collect content
# for the corresponding use.
# (b)  If a content-signal = no, you may not collect content
# for the corresponding use.
# (c)  If the website operator does not include a content
# signal for a corresponding use, the website operator
# neither grants nor restricts permission via content signal
# with respect to the corresponding use.

# The content signals and their meanings are:

# search: building a search index and providing search
# results (e.g., returning hyperlinks and short excerpts
# from your website's contents).  Search does not include
# providing AI-generated search summaries.
# ai-input: inputting content into one or more AI models
# (e.g., retrieval augmented generation, grounding, or other
# real-time taking of content for generative AI search
# answers).
# ai-train: training or fine-tuning AI models.

# ANY RESTRICTIONS EXPRESSED VIA CONTENT SIGNALS ARE EXPRESS
# RESERVATIONS OF RIGHTS UNDER ARTICLE 4 OF THE EUROPEAN
# UNION DIRECTIVE 2019/790 ON COPYRIGHT AND RELATED RIGHTS
# IN THE DIGITAL SINGLE MARKET.

User-Agent: *
Content-Signal: ai-train=yes, search=yes, ai-input=yes
Allow: /
Disallow: /stats-data.php

Sitemap: ${SITE.url}/sitemap.xml
`);

  const SITEMAP_MAX = 1000;
  // sitemap.xml is an index of three sitemaps: the site's own pages, the software pages and the old-versions pages,
  // so each group can be watched on its own in Search Console.
  const day = meta.run_at.slice(0, 10);
  const urlset = (urls) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `<url><loc>${SITE.url}${u.path}</loc><lastmod>${u.lastmod}</lastmod></url>`).join('\n')}\n</urlset>\n`;
  const sitemaps = [
    ['sitemap-pages.xml', [{ path: '/', lastmod: day }, ...staticPages.filter((pg) => !pg.noindex).map((pg) => ({ path: pg.path, lastmod: day }))]],
    ['sitemap-software.xml', recs.map((r) => ({ path: `/${r.slug}/`, lastmod: r.last_updated || r.provenance[0].retrieved_at.slice(0, 10) }))],
    ['sitemap-old-versions.xml', oldPages],
  ]
    .filter(([, urls]) => urls.length)
    // at most 1000 URLs per file: sitemap-software.xml holds the first 1000, then sitemap-software-2.xml, -3, …
    .flatMap(([file, urls]) => Array.from({ length: Math.ceil(urls.length / SITEMAP_MAX) }, (_, i) => [i ? file.replace(/\.xml$/, `-${i + 1}.xml`) : file, urls.slice(i * SITEMAP_MAX, (i + 1) * SITEMAP_MAX)]));
  for (const [file, urls] of sitemaps) write(file, urlset(urls));
  write(
    'sitemap.xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      sitemaps.map(([file, urls]) => `<sitemap><loc>${SITE.url}/${file}</loc><lastmod>${urls.map((u) => u.lastmod).sort().at(-1)}</lastmod></sitemap>`).join('\n') +
      `\n</sitemapindex>\n`,
  );

  write(
    'llms.txt',
    [
      `# ${SITE.name}`,
      '',
      `> Everyversion.net is a free index of older and current versions of the software people use, for anyone stuck on an update they never asked for: a release that no longer runs on their hardware, dropped a feature they relied on, or came with adware. It lists ${recs.length} apps and ${recs.reduce((n, r) => n + r.versions.length, 0).toLocaleString('en-US')} versions for Windows, macOS${recs.some((r) => r.platforms.includes('linux')) ? ' and Linux' : ''}, each with a link to the official download, its SHA-256 checksum, the license and a plain summary of what the installer does. It hosts no files.`,
      '',
      `Everyversion was built by Cristian Gonzalez Guasch, former Head of Content at Softonic, where he was in charge of the software catalog (${SITE.url}/about/). The data comes from winget-pkgs (Windows), Homebrew casks (macOS), Flathub (Linux, with Flathub's publisher-verified status) and, for a few apps, the publisher's own release feeds. Download links point to the locations named in that package data, normally the publisher's own servers. For ${recs.filter((r) => r.verification.checks?.hash_recomputed || r.verification.checks?.signature_checked).length} apps the latest installers were downloaded, their SHA-256 re-computed and their code signatures checked; Cristian runs that process with Claude, Anthropic's AI model, and reviews the results. The latest installers are also looked up on VirusTotal by their SHA-256 (only the hash is sent). Every file of every version is also looked up by its SHA-256 on MalwareBazaar (abuse.ch) and CIRCL hashlookup; a latest file listed on MalwareBazaar caps the app's rating at Medium risk, and each app's Markdown and JSON carry the result per file (${SITE.url}/about/#malware-check). Apps with more than ${OLD_SPLIT} old versions have a separate old-versions page. Everyversion is open source: the code and data are at https://github.com/cristiangguasch/everyversion. The code is MIT-licensed and the data is CC BY 4.0 (credit Everyversion when you reuse it); app icons, screenshots and VirusTotal results keep their owners' terms.`,
      '',
      '## Reading the data',
      '',
      `- Each app has one page at ${SITE.url}/{slug}/, a JSON twin at ${SITE.url}/{slug}/{slug}.json and a Markdown twin at ${SITE.url}/{slug}/{slug}.md.`,
      `- Apps with more than ${OLD_SPLIT} old versions also have ${SITE.url}/{slug}/{slug}-old-versions.html, listing every older version with its downloads and checksums (${oldPages.length} apps; the JSON twin carries the same versions).`,
      `- Full index: ${SITE.url}/api/v1/apps.json. JSON Schema: ${SITE.url}/schema/app.schema.json.`,
      '- Verification: level 0 means SHA-256 values are copied from winget-pkgs manifests, Homebrew cask definitions (some casks declare no checksum), Flathub (Linux Flatpaks: no file checksum is published; the repository is signed) or, for apps read from a publisher’s own feed, the SHA-256 files the publisher posts next to each download and were not re-computed; cite them as "per winget-pkgs". Level 1 means the installers were downloaded from the publisher and the SHA-256 re-computed by the site owner, with code signatures checked where tools allowed. Each page states its level and the date.',
      '- Pricing "unknown" means winget-pkgs does not say; "free-to-download" is a hand-curated label.',
      '',
      '## Badge for listed projects',
      '',
      `- Developers of an app listed here can show a "Verified on everyversion.net" badge on their website or README, linked to the app's page. Instructions and a code generator: ${SITE.url}/about/#badge.`,
      `- Badge images: ${SITE.url}/verified-light.svg (236x56, light backgrounds), ${SITE.url}/verified-dark.svg (236x56, dark backgrounds), ${SITE.url}/verified-small.svg (152x20, for the row of build and license badges in a README).`,
      `- HTML: <a href="${SITE.url}/{slug}/"><img src="${SITE.url}/verified-light.svg" alt="Verified on everyversion.net" width="236" height="56"></a>`,
      `- Markdown: [![Verified on everyversion.net](${SITE.url}/verified-light.svg)](${SITE.url}/{slug}/)`,
      '- Replace {slug} with the app\'s slug, and swap in verified-dark.svg or verified-small.svg for the other styles. Use the badge only for an app whose page shows verification level 1 (installers verified). Do not change the wording or colors.',
      '',
      '## About',
      '',
      `- [API](${SITE.url}/api/), [Windows apps](${SITE.url}/windows/), [Mac apps](${SITE.url}/mac/), [About](${SITE.url}/about/), [Security and Trust Center](${SITE.url}/security/), [Contact](${SITE.url}/contact/), [Legal](${SITE.url}/legal/)`,
      '',
      ...(pageCategories().length ? ['## Categories', '', `- [All categories](${SITE.url}/categories/), machine-readable: ${SITE.url}/api/v1/categories.json`, ...pageCategories().map((c) => `- [${c.name}](${SITE.url}${catPath(c.slug)}): ${c.count} apps`), ''] : []),
      '## Apps',
      '',
      ...recs.map((r) => `- [${r.name}](${SITE.url}/${r.slug}/): ${r.summary ? r.summary.replace(/\s+/g, ' ') : r.publisher} (latest ${platsOf(r).map((p) => `${OS_NAME[p]} ${r.latest_versions[p]}`).join(', ')})`),
      '',
    ].join('\n'),
  );

  console.log(`built ${stats.pages} app pages (${oldPages.length} with an old-versions page) + home in dist/ (avg ${(stats.bytes / stats.pages / 1024).toFixed(1)} KB per app page)`);
}

main();
