// Release notes in English. Some publishers write their notes in Chinese, or in Chinese and English one after the other. The
// record in data/apps keeps the original text; the pages show English:
//   - notes in both languages: the publisher's own English part (englishPart, below)
//   - notes only in Chinese, Japanese or Korean: our translation from config/notes-en/<slug>.json, labeled as a translation
//   - no translation yet, or the publisher changed the text since: the original, and `npm run validate` lists it
//
// File shape (see README, "Translated release notes"):
//   { "slug", "language": "Chinese", "reviewed": "YYYY-MM-DD",
//     "notes": { "<platform>/<version>": { "source_hash": "<noteHash of the original>", "text": "…" } },
//     "phrases": { "<text in the original>": "<English>" } }      for single foreign lines in notes that are otherwise English

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const NOTES_EN_DIR = join(ROOT, 'config', 'notes-en');

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g;
const cjk = (s) => (s.match(CJK) || []).length;
const words = (s) => (s.replace(/https?:\/\/\S+/g, ' ').match(/[A-Za-z][A-Za-z'’-]+/g) || []).length;
// A line is foreign when it has more CJK characters than Latin words: "Switch to 日本語 in Settings" stays English.
const foreign = (s) => cjk(s) >= 2 && cjk(s) > words(s);
// A line, or a part of one, that only names a language: the switch at the top of notes written in two.
const LANGUAGE = /^[\s>🌐#*]*(English|Chinese|中文|简体中文|繁體中文|日本語|한국어)[\s*]*$/u;
// Headings worth keeping, because the lines under them have no language.
const HEADINGS = new Map([['国内可下载链接', 'Download links'], ['国内可下载地址', 'Download links']]);

export const noteHash = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 16);

/** True when a good part of the text is Chinese, Japanese or Korean (a name or a single line does not count). */
export function hasForeign(text) {
  const t = String(text || '');
  const letters = (t.replace(/https?:\/\/\S+/g, ' ').match(/\p{L}/gu) || []).length;
  return cjk(t) >= 5 && (cjk(t) / letters > 0.1 || t.split('\n').filter(foreign).length >= 3);
}

// "安装包 · Installer" -> "Installer". Text without a foreign part comes back unchanged.
function englishSegments(s) {
  const parts = s.split(/(\s+[·|]\s+|\s+\/\s+)/);
  if (parts.length < 3 || !cjk(s)) return s;
  const keep = [];
  for (let i = 0; i < parts.length; i += 2) if (!cjk(parts[i]) && !LANGUAGE.test(parts[i]) && words(parts[i])) keep.push(parts[i].trim());
  return keep.length ? keep.join(' · ') : s;
}

function englishLine(raw) {
  const l = raw.trim();
  if (!l) return '';
  if (LANGUAGE.test(l)) return null;
  if (HEADINGS.has(l)) return HEADINGS.get(l);
  if (!cjk(l)) return raw;
  if (l.startsWith('|')) {
    let row = l.split('|').map((c) => englishSegments(c.trim()));
    if (row.some((c) => !cjk(c) && words(c) >= 2)) row = row.filter((c) => !foreign(c)); // one column per language
    return row.some(foreign) ? null : row.join(' | ').trim();
  }
  if (!/^([-*•]|\d+[.)])\s/.test(l)) {
    const kept = englishSegments(l);
    if (!cjk(kept)) return kept;
    const label = /^([A-Za-z][A-Za-z ]*?)\s*[\u3400-\u9fff]+\s*([:：].*)$/.exec(l); // "Download下载: https://…"
    if (label && !cjk(label[2])) return label[1] + label[2];
  }
  const after = /^.*[\u3400-\u9fff][^。]*。\s*([A-Z][^\u3400-\u9fff]+)$/.exec(l); // a foreign sentence, then the same in English
  if (after && words(after[1]) >= 4) return after[1];
  return foreign(l) ? null : raw;
}

/** The English part of notes written in two languages; null when there is none worth showing. */
export function englishPart(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n').map((raw) => ({ raw, en: englishLine(raw) }));
  const solid = lines.filter((l) => l.raw.trim() && !/^-{3,}$/.test(l.raw.trim()));
  // A mostly technical line ("支持 ppc64le Linux") counts as foreign when it sits next to one that is.
  for (let again = true; again;) {
    again = false;
    solid.forEach((l, i) => {
      if (l.en !== l.raw || !cjk(l.raw)) return;
      if ([solid[i - 1], solid[i + 1]].some((n) => n && n.en === null && foreign(n.raw) && !n.raw.trim().startsWith('|'))) { l.en = null; again = true; }
    });
  }
  // Short lines without a language of their own ("image", "Bug Fixes") go with the foreign lines around them.
  const short = (l) => l.en !== null && l.en === l.raw && words(l.raw) <= 4 && !cjk(l.raw);
  for (let i = 0; i < solid.length; i++) {
    if (!short(solid[i])) continue;
    let j = i;
    while (j + 1 < solid.length && short(solid[j + 1])) j++;
    const before = solid[i - 1], after = solid[j + 1];
    const isForeign = (l) => !!l && l.en === null && !LANGUAGE.test(l.raw.trim());
    if (isForeign(after)) {
      if (isForeign(before) && j - i < 3) for (let k = i; k <= j; k++) solid[k].en = null;
      else if (!/^\s*([-*•]|\d+[.)])\s/.test(solid[j].raw)) solid[j].en = null; // the heading of a foreign block
    }
    i = j;
  }
  const out = lines.filter((l) => l.en !== null).map((l) => l.en).join('\n')
    .replace(/\n{3,}/g, '\n\n').replace(/^(\s*-{3,}\s*\n|\s*\n)+/, '').replace(/(\n\s*-{3,}\s*|\n\s*)+$/, '').trim();
  const prose = out.split('\n').filter((l) => words(l) >= 4).reduce((n, l) => n + words(l), 0);
  return prose >= 8 && prose >= cjk(String(text)) * 0.12 ? out : null;
}

export function loadNotesEn() {
  const out = new Map();
  if (!existsSync(NOTES_EN_DIR)) return out;
  for (const f of readdirSync(NOTES_EN_DIR).filter((x) => x.endsWith('.json')).sort()) out.set(f.replace(/\.json$/, ''), JSON.parse(readFileSync(join(NOTES_EN_DIR, f), 'utf8')));
  return out;
}

// Single foreign lines in notes that are otherwise English: the file's "phrases", longest first.
function withPhrases(text, file) {
  let out = text;
  for (const k of Object.keys(file?.phrases || {}).sort((a, b) => b.length - a.length)) out = out.replaceAll(k, () => file.phrases[k]);
  return out;
}

/** What the page shows for one version: { text, translated_from?, partly? }, or { text, missing: true } when it still needs translating. */
export function englishNotes(v, file) {
  const text = v.release_notes;
  if (!text) return { text };
  const phrased = withPhrases(text, file);
  if (phrased !== text && !hasForeign(phrased)) return { text: phrased, translated_from: file.language, partly: true };
  if (!hasForeign(text)) return { text };
  const own = englishPart(text);
  if (own) return { text: own };
  const t = file?.notes?.[`${v.platform}/${v.version}`];
  return t && t.source_hash === noteHash(text) ? { text: t.text, translated_from: file.language } : { text, missing: true };
}

/** Puts the English notes in place on records loaded for the build (never written back to data/apps). */
export function applyNotesEn(recs, files = loadNotesEn()) {
  for (const rec of recs) for (const v of rec.versions) {
    if (!v.release_notes) continue;
    const n = englishNotes(v, files.get(rec.slug));
    v.release_notes = n.text;
    if (n.translated_from) v.release_notes_translated_from = n.translated_from;
    if (n.partly) v.release_notes_partly_translated = true;
  }
}

/** Problems with one file ([] when fine). */
export function notesEnProblems(slug, file, rec) {
  const bad = [];
  if (!rec) bad.push('no app with this slug');
  if (file.slug !== slug) bad.push(`"slug" must equal the file name (${slug})`);
  if (!['Chinese', 'Japanese', 'Korean'].includes(file.language)) bad.push('"language" must be Chinese, Japanese or Korean');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(file.reviewed || '')) bad.push('"reviewed" must be YYYY-MM-DD');
  for (const [key, n] of Object.entries(file.notes || {})) {
    if (!/^(windows|macos|linux)\/.+/.test(key)) bad.push(`"${key}" must be <platform>/<version>`);
    if (!/^[0-9a-f]{16}$/.test(n.source_hash || '')) bad.push(`${key}: "source_hash" is missing`);
    if (!n.text?.trim()) bad.push(`${key}: "text" is empty`);
    else if (hasForeign(n.text)) bad.push(`${key}: the translation still has untranslated text`);
  }
  for (const [k, t] of Object.entries(file.phrases || {})) if (cjk(k) < 2 || !t?.trim() || cjk(t)) bad.push(`phrase "${k}": needs foreign text and an English translation`);
  if (!file.notes && !file.phrases) bad.push('needs "notes" or "phrases"');
  return bad;
}
