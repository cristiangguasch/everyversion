#!/usr/bin/env node
// Draw the "Verified on everyversion.net" README badges into brand/badges/ (the build copies them to the site root, /verified-light.svg and so on).
//
//   node scripts/badges.mjs
//
// verified-light.svg and verified-dark.svg (236x56, for a "Featured in" section), verified-small.svg (20 px tall,
// for the row of badges at the top of a README). Satori turns the text into outlines, so the badges need no font
// wherever they are shown. Run again only when the design changes; the files are kept in the repo.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import satori from 'satori';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'brand', 'badges');
const fonts = [
  { name: 'Geist', data: readFileSync(join(ROOT, 'brand', 'fonts', 'Geist-Bold.ttf')), weight: 700, style: 'normal' },
  { name: 'Geist', data: readFileSync(join(ROOT, 'brand', 'fonts', 'Geist-Regular.ttf')), weight: 400, style: 'normal' },
];
const MARK = `data:image/svg+xml;base64,${readFileSync(join(ROOT, 'brand', 'mark.svg')).toString('base64')}`;
const h = (type, style, ...children) => ({ type, props: { style: { display: 'flex', ...style }, children: children.length === 1 ? children[0] : children } });
const mark = (size) => ({ type: 'img', props: { src: MARK, width: size, height: size, style: { width: size, height: size } } });
const THEME = { light: { bg: '#ffffff', line: '#dfe3e8', text: '#15181d', muted: '#5b6470' }, dark: { bg: '#171b21', line: '#2a313a', text: '#e8ebef', muted: '#9aa4b0' } };

const large = (c) => h('div', { width: 236, height: 56, boxSizing: 'border-box', alignItems: 'center', background: c.bg, border: `1px solid ${c.line}`, borderRadius: 10, padding: '0 14px 0 11px', fontFamily: 'Geist' },
  mark(34),
  h('div', { flexDirection: 'column', marginLeft: 10 },
    h('div', { fontSize: 9.5, fontWeight: 700, letterSpacing: '0.08em', color: c.muted, lineHeight: 1.1 }, 'VERIFIED ON'),
    h('div', { fontSize: 20, fontWeight: 700, letterSpacing: '-0.035em', color: c.text, lineHeight: 1.15 }, 'everyversion', h('span', { fontWeight: 400, color: c.muted }, '.net'))));

const small = h('div', { width: 152, height: 20, borderRadius: 3, overflow: 'hidden', whiteSpace: 'nowrap', fontFamily: 'Geist', fontSize: 11 },
  h('div', { alignItems: 'center', background: '#2b3138', color: '#fff', padding: '0 6px 0 4px', fontWeight: 700, letterSpacing: '-0.02em' }, mark(13), h('span', { marginLeft: 4 }, 'everyversion')),
  h('div', { flexGrow: 1, alignItems: 'center', justifyContent: 'center', background: '#1d4fe0', color: '#fff', fontWeight: 700, padding: '0 7px' }, 'verified'));

mkdirSync(OUT, { recursive: true });
const title = (svg, t) => svg.replace(/^<svg /, `<svg role="img" aria-label="${t}" `).replace(/^(<svg[^>]*>)/, `$1<title>${t}</title>`);
for (const [file, el, w, hgt] of [['verified-light.svg', large(THEME.light), 236, 56], ['verified-dark.svg', large(THEME.dark), 236, 56], ['verified-small.svg', small, 152, 20]]) {
  const svg = title(await satori(el, { width: w, height: hgt, fonts }), 'Verified on everyversion.net');
  writeFileSync(join(OUT, file), svg + '\n');
  console.log(`${file} ${(svg.length / 1024).toFixed(1)} KB`);
}
