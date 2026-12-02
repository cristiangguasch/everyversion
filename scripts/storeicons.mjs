#!/usr/bin/env node
// Icons from the Microsoft Store, for the apps listed in config/msstore.json (slug -> Store product ID).
//
//   node scripts/storeicons.mjs --missing             every listed app with no icon or only the GitHub mark
//   node scripts/storeicons.mjs --missing slug ...    only those apps (when listed and still missing an icon)
//   node scripts/storeicons.mjs --force slug ...      fetch again, even over an existing Store icon
//   add --dry-run to print what it would pick without saving
//
// Data: the Store's public product feed, https://storeedgefd.dsx.mp.microsoft.com/v9.0/products/<id> (the same data as
// apps.microsoft.com/detail/<id>). It lists square "tile" and "logo" images; the largest square one is taken, preferring
// one with a transparent background. Before saving, the listing's website domain or publisher name must still agree with
// the app's record, or nothing is saved. A transparent border is trimmed and a small even margin put back, so the icon
// fills its square like the others. Saved as PNG (at most 256 px) in data/icons/<slug>.png, provenance in data/icons.json
// with source "microsoft-store". It never replaces a winget, Flathub, Mac app or hand-picked icon (only none or the
// GitHub mark), and icons.mjs keeps it over the GitHub mark.
// A solid white background around the icon (JPEG box art) is cleared from the corners inward first. An entry in
// config/msstore.json can be { "id": ..., "keep_top": 0.7 } when the Store image writes the app name under the icon.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = join(ROOT, 'data', 'icons.json');
const OUT = join(ROOT, 'data', 'icons');
const FEED = 'https://storeedgefd.dsx.mp.microsoft.com/v9.0/products';
const SIZE = 256;
const MARGIN = 0.06; // of the final size, on each side, after trimming a transparent border

const args = process.argv.slice(2);
const flag = (f) => args.includes(`--${f}`);
const only = args.filter((a) => !a.startsWith('--'));
const ids = JSON.parse(readFileSync(join(ROOT, 'config', 'msstore.json'), 'utf8')).apps;
const index = existsSync(INDEX) ? JSON.parse(readFileSync(INDEX, 'utf8')) : {};
const needsIcon = (slug) => !index[slug] || index[slug].source === 'github-project';

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const domain = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').split('.').slice(-2).join('.'); } catch { return ''; } };
const CODE_HOSTS = new Set(['github.com', 'gitlab.com', 'sourceforge.net', 'github.io', 'codeberg.org']);
const magick = (a) => execFileSync('magick', a, { encoding: 'utf8' }).trim();

/** Does the Store listing belong to the same publisher as our record? Returns the reason, or null. */
function sameApp(rec, p) {
  const ours = [rec.urls?.homepage, rec.urls?.publisher, rec.urls?.support].filter(Boolean);
  const theirs = [p.AppWebsiteUrl, p.PrivacyUrl, ...(p.SupportUris || []).map((x) => x.Uri)].filter(Boolean);
  const od = new Set(ours.map(domain).filter((d) => d && !CODE_HOSTS.has(d)));
  const d = theirs.map(domain).find((x) => od.has(x));
  if (d) return `website ${d}`;
  // On a code host, the project path must agree (github.com/owner/repo), not just the host.
  const path = (u) => u.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').split('/').slice(0, 3).join('/').replace(/\/$/, '');
  const op = new Set(ours.filter((u) => CODE_HOSTS.has(domain(u))).map(path));
  const tp = theirs.find((u) => op.has(path(u)));
  if (tp) return `project ${path(tp)}`;
  if (norm(p.PublisherName) === norm(rec.publisher) || norm(p.DeveloperName) === norm(rec.publisher)) return `publisher ${p.PublisherName}`;
  return null;
}

mkdirSync(OUT, { recursive: true });
const work = join(tmpdir(), `storeicons-${process.pid}`);
mkdirSync(work, { recursive: true });
let saved = 0;

for (const [slug, entry] of Object.entries(ids)) {
  const { id, keep_top: keepTop } = typeof entry === 'string' ? { id: entry } : entry;
  if (only.length && !only.includes(slug)) continue;
  const label = slug.padEnd(30);
  const recPath = join(ROOT, 'data', 'apps', `${slug}.json`);
  if (!existsSync(recPath)) { console.log(`${label} no record`); continue; }
  if (!flag('force') && !needsIcon(slug)) { if (only.length || !flag('missing')) console.log(`${label} kept ${index[slug].source} icon`); continue; }
  if (flag('force') && index[slug] && !['github-project', 'microsoft-store'].includes(index[slug].source)) { console.log(`${label} kept ${index[slug].source} icon`); continue; }
  const rec = JSON.parse(readFileSync(recPath, 'utf8'));
  try {
    const res = await fetch(`${FEED}/${id}?market=US&locale=en-us&deviceFamily=Windows.Desktop`);
    const p = (await res.json()).Payload;
    if (!p) throw new Error(`no product ${id} (${res.status})`);
    const why = sameApp(rec, p);
    if (!why) { console.log(`${label} skipped: Store listing ${id} (${p.Title}, ${p.PublisherName}) does not match the record`); continue; }
    const square = (p.Images || []).filter((i) => ['tile', 'logo', 'BoxArt'].includes(i.ImageType) && i.Width && i.Width === i.Height && i.Width >= 64);
    if (!square.length) { console.log(`${label} no square image`); continue; }
    // Download each candidate, note whether its corners are transparent, then take the largest transparent one (else the largest).
    const cands = [];
    for (const img of square.sort((a, b) => b.Width - a.Width)) {
      const r = await fetch(img.Url);
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      const f = join(work, `${slug}-${cands.length}`);
      writeFileSync(f, buf);
      const corners = (expr) => Number(magick([f, '-alpha', 'on', '-format', `%[fx:(${['p{0,0}', 'p{w-1,0}', 'p{0,h-1}', 'p{w-1,h-1}'].map((q) => q + expr).join('+')})/4]`, 'info:']));
      let clear = false, white = false;
      try { clear = corners('.a') < 0.05; white = !clear && corners('.intensity') > 0.97; } catch { continue; }
      cands.push({ img, f, buf, clear, white });
    }
    const pick = cands.find((c) => c.clear) || cands.find((c) => c.white) || cands[0];
    if (!pick) { console.log(`${label} no image could be read`); continue; }
    const inner = Math.round(SIZE * (1 - 2 * MARGIN));
    const outFile = join(OUT, `${slug}.png`);
    const tmpOut = join(work, `${slug}.png`);
    const pre = [pick.f, '-alpha', 'on'];
    if (keepTop) pre.push('-gravity', 'north', '-crop', `100%x${Math.round(keepTop * 100)}%+0+0`, '+repage', '-gravity', 'northwest');
    if (pick.white) {
      // Flood-fill the white background from each corner, so white inside the icon stays.
      const [w, h] = magick([pick.f, '-format', '%w %h', 'info:']).split(' ').map(Number);
      const x = w - 1, y = Math.round(h * (keepTop || 1)) - 1;
      pre.push('-fill', 'none', '-fuzz', '4%', ...[[0, 0], [x, 0], [0, y], [x, y]].flatMap(([cx, cy]) => ['-draw', `color ${cx},${cy} floodfill`]), '-fuzz', '0');
    }
    const trimmed = pick.clear || pick.white;
    const steps = trimmed
      ? [...pre, '-trim', '+repage', '-resize', `${inner}x${inner}`, '-background', 'none', '-gravity', 'center', '-extent', `${SIZE}x${SIZE}`]
      : [...pre, '-resize', `${SIZE}x${SIZE}>`];
    magick([...steps, '-strip', `PNG32:${tmpOut}`]);
    const png = readFileSync(tmpOut);
    const dims = magick([tmpOut, '-format', '%wx%h', 'info:']);
    console.log(`${label} ${p.Title} (${id}, ${why}) ${pick.img.ImageType} ${pick.img.Width}px${pick.white ? ', white background cleared' : ''}${trimmed ? ', trimmed' : ''}${keepTop ? `, top ${keepTop * 100}% kept` : ''} -> ${dims}${flag('dry-run') ? ' [dry run]' : ''}`);
    if (flag('dry-run')) continue;
    writeFileSync(outFile, png);
    index[slug] = {
      file: `${slug}.png`, source: 'microsoft-store', product_id: id, page: `https://apps.microsoft.com/detail/${id.toLowerCase()}`,
      title: p.Title, publisher: p.PublisherName, matched_by: why, image_type: pick.img.ImageType, url: pick.img.Url,
      source_sha256: createHash('sha256').update(pick.buf).digest('hex'), how: [keepTop && `top ${keepTop * 100}% kept`, pick.white && 'white background cleared from the corners', trimmed ? 'border trimmed, 6% margin' : 'resized', 'PNG'].filter(Boolean).join(', '),
      sha256: createHash('sha256').update(png).digest('hex'), ext: 'png', bytes: png.length, size: dims, fetched_at: new Date().toISOString().slice(0, 10),
    };
    saved++;
  } catch (e) {
    console.log(`${label} error: ${e.message}`);
  }
}
rmSync(work, { recursive: true, force: true });
if (saved) writeFileSync(INDEX, JSON.stringify(index, null, 2) + '\n');
console.log(`${saved} Store icon(s) saved`);
