#!/usr/bin/env node
// The very last icon source: the favicon of the app's own website, from Google's favicon endpoint
// (https://www.google.com/s2/favicons?domain=<host>&sz=256). Only for apps that still have no icon, or only the generic GitHub
// mark, after every other script. Each favicon is downloaded once and kept as data/icons/<slug>.png; pages never call Google.
//
//   node scripts/favicons.mjs --missing            every app with no icon or only the GitHub mark
//   node scripts/favicons.mjs --missing slug1 …    only those apps, and only if they still need an icon
//   node scripts/favicons.mjs --dry-run --missing  report what would happen, write nothing
//
// Which site: the host of the record's homepage, else of its publisher URL. Code hosts (github.com, sourceforge.net …) are
// skipped, since their favicon is their own logo. Skipped too: icons under MIN_SIZE px, which would only be blown up, and the
// grey globe Google sends (with HTTP 404) for a site it has no icon for.
// A favicon can be the maker's logo rather than the app's. That is accepted here, because the alternative is no icon at all.
// config/apps.txt: favicon_domain=<host> picks another site (also for an app hosted on GitHub); favicon=none turns it off, for
// example when the GitHub mark says more than the maker's logo. logo=none (Logo.dev) does not turn this off.
// The endpoint is public but not documented by Google, so it may change or stop; nothing else depends on it.
// Results and provenance go to data/icons.json (source "favicon", with the domain). Needs ImageMagick (`magick`).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ICONS = join(ROOT, 'data', 'icons');
const INDEX = join(ROOT, 'data', 'icons.json');
const SIZE = 256; // the largest the endpoint serves; it answers with the biggest one the site has
const MIN_SIZE = 32;
const MAX_BYTES = 400_000;
const HOSTING = /(^|\.)(github\.com|gitlab\.com|codeberg\.org|sourceforge\.net|sf\.net|bitbucket\.org|launchpad\.net)$/i;

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const only = args.filter((a) => !a.startsWith('--'));
if (!args.includes('--missing')) {
  console.log('usage: node scripts/favicons.mjs --missing [--dry-run] [slug …]');
  process.exit(1);
}

const conf = {}; // winget ID -> { off, domain }
for (const raw of readFileSync(join(ROOT, 'config', 'apps.txt'), 'utf8').split('\n')) {
  const [id, ...rest] = raw.replace(/#.*/, '').trim().split(/\s+/);
  if (id) conf[id] = { off: rest.includes('favicon=none'), domain: rest.find((t) => t.startsWith('favicon_domain='))?.slice(15) };
}
const index = existsSync(INDEX) ? JSON.parse(readFileSync(INDEX, 'utf8')) : {};
const needsIcon = (slug) => !index[slug] || index[slug].source === 'github-project'; // never replace a real icon
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return null; } };

const todo = readdirSync(join(ROOT, 'data', 'apps')).filter((f) => f.endsWith('.json')).sort()
  .map((f) => JSON.parse(readFileSync(join(ROOT, 'data', 'apps', f), 'utf8')))
  .filter((r) => (!only.length || only.includes(r.slug)) && needsIcon(r.slug));
const tally = { saved: 0, skipped: 0, none: 0, failed: 0 };
const work = mkdtempSync(join(tmpdir(), 'ev-favicons-'));
const say = (slug, kind, text) => { tally[kind]++; console.log(`${slug.padEnd(36)} ${text}`); };

try {
  for (const r of todo) {
    const c = conf[r.ids?.winget] || {};
    if (c.off) { say(r.slug, 'skipped', 'skipped (favicon=none)'); continue; }
    const domain = c.domain || hostOf(r.urls?.homepage) || hostOf(r.urls?.publisher);
    if (!domain || HOSTING.test(domain)) { say(r.slug, 'skipped', `skipped (${domain ? `${domain} is a code host` : 'no website'})`); continue; }
    try {
      const res = await fetch(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=${SIZE}`, { signal: AbortSignal.timeout(30000) });
      if (res.status === 404) { say(r.slug, 'none', `${domain}: no favicon`); continue; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = Buffer.from(await res.arrayBuffer());
      if (raw.length > MAX_BYTES) throw new Error(`too large (${raw.length} bytes)`);
      const png = raw.toString('latin1', 1, 4) === 'PNG', jpg = raw[0] === 0xff && raw[1] === 0xd8;
      if (!png && !jpg) throw new Error('not a PNG or JPEG image');
      const src = join(work, `${r.slug}.${png ? 'png' : 'jpg'}`), out = join(work, `${r.slug}.out.png`);
      writeFileSync(src, raw);
      const [w, h] = execFileSync('magick', ['identify', '-format', '%w %h', src]).toString().split(' ').map(Number);
      if (Math.max(w, h) < MIN_SIZE) { say(r.slug, 'none', `${domain}: only ${w}x${h}, too small`); continue; }
      if (DRY) { say(r.slug, 'saved', `${domain}: would save (${w}x${h})`); continue; }
      const side = Math.max(w, h); // a square canvas, so a wide icon is not stretched
      execFileSync('magick', [src, '-strip', '-background', 'none', '-gravity', 'center', '-extent', `${side}x${side}`, `png32:${out}`]);
      const buf = readFileSync(out);
      const file = `${r.slug}.png`;
      writeFileSync(join(ICONS, file), buf);
      index[r.slug] = {
        file, source: 'favicon', domain, url: `https://${domain}/`,
        sha256: createHash('sha256').update(buf).digest('hex'), ext: 'png', bytes: buf.length, size: `${side}x${side}`,
        fetched_at: new Date().toISOString().slice(0, 10),
      };
      say(r.slug, 'saved', `${domain}: saved ${file} (${w}x${h})`);
    } catch (e) {
      say(r.slug, 'failed', `${domain}: error: ${e.message}`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (!DRY && tally.saved) writeFileSync(INDEX, JSON.stringify(index, null, 2) + '\n');
console.log(`\nfavicons: ${DRY ? 'would save' : 'saved'} ${tally.saved}, skipped ${tally.skipped}, none usable ${tally.none}, failed ${tally.failed}`);
