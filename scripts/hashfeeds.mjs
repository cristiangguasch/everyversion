#!/usr/bin/env node
// Look every installer hash (all versions, not just the latest) up in two public hash databases.
// Nothing is downloaded or uploaded: only the SHA-256 is sent.
//
//   MalwareBazaar (abuse.ch)  known-malware samples. Needs a free Auth-Key from https://auth.abuse.ch/
//                             (ABUSECH_AUTH_KEY in the environment or in .env). Without it this source is skipped.
//   CIRCL hashlookup          known files (mostly NIST NSRL). A hit is evidence a file is known; a miss means nothing.
//
//   node scripts/hashfeeds.mjs                     look up every hash that has no result yet (resumable)
//   node scripts/hashfeeds.mjs --dry-run           print what would be stored, write nothing
//   options: --older (only versions that are not the latest)  --apps=slug1,slug2  --limit=N (hashes this run)
//            --sample=N (at most N hashes per app)  --no-mb  --no-circl  --recheck-days=30 (MalwareBazaar re-check age)
//            --max-rechecks=N (at most N repeat look-ups of files that already have a result; new files are always looked up)
//            --jobs=6 (hashes looked up in parallel; MalwareBazaar and CIRCL are asked at the same time for each)
//
// Output: data/scans.json  { "<sha256>": { malwarebazaar?: {...}, circl?: {...} } }  (other scanners can add their own keys)
//   malwarebazaar: { checked_at, found, signature?, tags?, first_seen?, file_name? }
//   circl:         { checked_at, found, nsrl?, trust?, file_name?, also_listed_by? }  (also_listed_by is informational only)
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentChecks } from './lib/verification.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data', 'scans.json');
const OPT = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));
const DRY = 'dry-run' in OPT;
const LIMIT = Number(OPT.limit || Infinity);
const SAMPLE = Number(OPT.sample || Infinity);
const APPS = OPT.apps ? new Set(OPT.apps.split(',')) : null;
const RECHECK_DAYS = Number(OPT['recheck-days'] || 30);
const MAX_RECHECKS = Number(OPT['max-rechecks'] ?? Infinity);
const JOBS = Math.max(1, Number(OPT.jobs || 6));
const today = new Date().toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!process.env.ABUSECH_AUTH_KEY && existsSync(join(ROOT, '.env'))) {
  for (const line of readFileSync(join(ROOT, '.env'), 'utf8').split('\n')) {
    const m = /^\s*ABUSECH_AUTH_KEY\s*=\s*(.+?)\s*$/.exec(line);
    if (m) process.env.ABUSECH_AUTH_KEY = m[1].replace(/^["']|["']$/g, '');
  }
}
const MB_KEY = process.env.ABUSECH_AUTH_KEY;
const useMB = !('no-mb' in OPT) && !!MB_KEY;
const useCIRCL = !('no-circl' in OPT);
if (!('no-mb' in OPT) && !MB_KEY) console.log('MalwareBazaar: skipped (no ABUSECH_AUTH_KEY; get a free key at https://auth.abuse.ch/)');

// ---- every hash in the catalog, with where it is used (for the report)
// Prefer the hash we re-computed ourselves (latest installers); fall back to the upstream manifest value.
const verification = existsSync(join(ROOT, 'data', 'verification.json')) ? JSON.parse(readFileSync(join(ROOT, 'data', 'verification.json'), 'utf8')) : {};

const uses = new Map(); // sha -> [{ slug, version, platform, filename, latest }]
for (const f of readdirSync(join(ROOT, 'data', 'apps')).filter((n) => n.endsWith('.json')).sort()) {
  const rec = JSON.parse(readFileSync(join(ROOT, 'data', 'apps', f), 'utf8'));
  if (APPS && !APPS.has(rec.slug)) continue;
  const latest = new Set(rec.platforms.map((p) => rec.versions.find((v) => v.platform === p)));
  const checks = currentChecks(rec, verification[rec.slug]);
  let taken = 0;
  for (const v of rec.versions) {
    const isLatest = latest.has(v);
    if ('older' in OPT && isLatest) continue;
    for (const i of v.installers) {
      if (i.type === 'flatpak') continue;
      const h = ((isLatest && checks.get(i.url)?.computed_sha256) || i.sha256 || '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(h)) continue;
      if (!uses.has(h)) {
        if (taken >= SAMPLE) continue;
        uses.set(h, []);
        taken++;
      }
      uses.get(h).push({ slug: rec.slug, version: v.version, platform: v.platform, filename: i.filename, latest: isLatest });
    }
  }
}

const results = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {};
const age = (d) => (d ? (Date.parse(today) - Date.parse(d)) / 86400000 : Infinity);
const needMB = (h) => useMB && !(age(results[h]?.malwarebazaar?.checked_at) < RECHECK_DAYS);
const needCIRCL = (h) => useCIRCL && !(age(results[h]?.circl?.checked_at) < 180); // NSRL changes rarely
// Files without a result come first and are never held back. Repeat look-ups follow (newest versions first, then the ones checked
// longest ago), up to --max-rechecks, so a big batch that falls due on one day is spread over several runs.
const due = [...uses.keys()].filter((h) => needMB(h) || needCIRCL(h));
const isNew = (h) => (useMB && !results[h]?.malwarebazaar) || (useCIRCL && !results[h]?.circl);
const isLatestFile = (h) => uses.get(h).some((u) => u.latest);
const lastCheck = (h) => results[h]?.malwarebazaar?.checked_at || '';
const repeats = due.filter((h) => !isNew(h)).sort((a, b) => isLatestFile(b) - isLatestFile(a) || lastCheck(a).localeCompare(lastCheck(b)));
if (repeats.length > MAX_RECHECKS) console.log(`${repeats.length} repeat look-ups are due; doing ${MAX_RECHECKS} now, the rest on later runs`);
const todo = [...due.filter(isNew), ...repeats.slice(0, MAX_RECHECKS)].slice(0, LIMIT);
console.log(`${uses.size} unique hashes${'older' in OPT ? ' (older versions only)' : ''}, ${todo.length} to look up now${DRY ? ' (dry run: nothing is written)' : ''}`);

// ---- lookups
async function get(url, init = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
      if (res.status === 429 || res.status >= 500) {
        await sleep(15000 * (attempt + 1));
        continue;
      }
      return res;
    } catch (e) {
      if (attempt === 3) throw e;
      await sleep(5000);
    }
  }
  throw new Error(`${url}: gave up after retries`);
}

async function malwarebazaar(h) {
  const res = await get('https://mb-api.abuse.ch/api/v1/', {
    method: 'POST',
    headers: { 'Auth-Key': MB_KEY, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ query: 'get_info', hash: h }),
  });
  if (res.status === 401 || res.status === 403) throw new Error(`MalwareBazaar refused the Auth-Key (HTTP ${res.status})`);
  const j = await res.json();
  if (j.query_status === 'hash_not_found' || j.query_status === 'no_results') return { checked_at: today, found: false };
  if (j.query_status !== 'ok') throw new Error(`MalwareBazaar: ${j.query_status || j.error || 'unexpected answer'}`);
  const d = j.data?.[0] || {};
  return { checked_at: today, found: true, signature: d.signature || null, tags: d.tags || [], first_seen: d.first_seen || null, file_name: d.file_name || null };
}

async function circl(h) {
  const res = await get(`https://hashlookup.circl.lu/lookup/sha256/${h}`, { headers: { accept: 'application/json' } });
  if (res.status === 404) return { checked_at: today, found: false };
  if (!res.ok) throw new Error(`CIRCL: HTTP ${res.status}`);
  const j = await res.json();
  // KnownMalicious only says which sharing site also holds the file (e.g. "malshare.com", which takes any upload):
  // official 7-Zip and PuTTY installers carry it. It is stored for reference and never used as a flag.
  return {
    checked_at: today,
    found: true,
    nsrl: !!(j.ProductCode || j.OpSystemCode),
    trust: j['hashlookup:trust'] ?? null,
    file_name: j.FileName || null,
    ...(j.KnownMalicious ? { also_listed_by: j.KnownMalicious } : {}),
  };
}

// Atomic save (write a temp file, then rename), so stopping the run mid-write never leaves a broken file.
const save = () => {
  if (DRY) return;
  writeFileSync(OUT + '.tmp', JSON.stringify(results, null, 1) + '\n');
  renameSync(OUT + '.tmp', OUT);
};
const hits = [];
let n = 0;
let errors = 0;

// One hash: MalwareBazaar and CIRCL are asked at the same time. A failure in one keeps the other's answer
// (the missing source is simply asked again on the next run).
async function lookup(h) {
  const entry = { ...(results[h] || {}) };
  const notes = [];
  const [mb, ci] = await Promise.allSettled([needMB(h) ? malwarebazaar(h) : null, needCIRCL(h) ? circl(h) : null]);
  if (mb.status === 'fulfilled' && mb.value) {
    entry.malwarebazaar = mb.value;
    notes.push(`MB ${mb.value.found ? `FOUND (${mb.value.signature || 'no family'})` : 'not found'}`);
  }
  if (ci.status === 'fulfilled' && ci.value) {
    entry.circl = ci.value;
    notes.push(`CIRCL ${ci.value.found ? `known${ci.value.nsrl ? ' (NSRL)' : ''}, trust ${ci.value.trust}${ci.value.also_listed_by ? `, also on ${ci.value.also_listed_by}` : ''}` : 'not found'}`);
  }
  for (const r of [mb, ci]) {
    if (r.status !== 'rejected') continue;
    errors++;
    notes.push(`error: ${r.reason.message}`);
    if (/Auth-Key/.test(r.reason.message)) {
      save();
      console.error(r.reason.message);
      process.exit(1);
    }
  }
  results[h] = entry;
  if (entry.malwarebazaar?.found) hits.push(h); // only MalwareBazaar flags a file
  const u = uses.get(h)[0];
  console.log(`${++n}/${todo.length} ${h.slice(0, 12)} ${u.slug} ${u.version} ${u.platform} ${u.filename}${u.latest ? ' [latest]' : ''} … ${notes.join(', ')}`);
  if (DRY) console.log(`    would store: ${JSON.stringify(entry)}`);
  if (n % 25 === 0) save();
}

// JOBS workers share the queue; each pauses briefly between hashes so neither free service gets hammered.
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => (save(), process.exit(130)));
const queue = [...todo];
await Promise.all(Array.from({ length: JOBS }, async () => {
  while (queue.length) {
    await lookup(queue.shift());
    await sleep(250);
  }
}));
save();

const known = todo.filter((h) => results[h]?.circl?.found).length;
console.log(`\ndone: ${todo.length} looked up, ${known} known to CIRCL, ${hits.length} flagged, ${errors} errors${DRY ? ' (dry run: data/scans.json untouched)' : ` -> ${OUT}`}`);
for (const h of hits) {
  const r = results[h];
  console.log(`  FLAGGED ${h}\n    ${uses.get(h).map((u) => `${u.slug} ${u.version} ${u.platform} ${u.filename}`).join('\n    ')}\n    ${JSON.stringify({ malwarebazaar: r.malwarebazaar, circl: r.circl })}`);
}
