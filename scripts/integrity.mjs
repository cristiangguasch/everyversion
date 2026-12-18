#!/usr/bin/env node
// Integrity history: what changed about an app's files over time, as seen by our own checks.
//
// data/verification.json only keeps the latest check of each app's newest files; every check before it survives only in
// git history. This script replays every committed version of that file (oldest first), then the working copy, and records:
//   signer       the Windows Authenticode signer (or macOS Developer ID) of the newest files changed between two checks
//   signature    the same download, in a newer file, is now unsigned or fails validation where it was signed (or the other way round)
//   replaced     the file behind the same address changed while its version stayed the same: same URL, same version, new SHA-256
//   mismatch     the file we downloaded did not match the SHA-256 the package data lists
// It also keeps, per app, when we first and last checked its files, on how many days, and who signs its newest files now.
// It rebuilds data/integrity.json from scratch every time, so it is safe to run as often as you like.
//
// Usage: node scripts/integrity.mjs

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILE = 'data/verification.json';
const OUT = join(ROOT, 'data', 'integrity.json');
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 30 });

// Every committed version of verification.json, oldest first, then the working copy if it differs from HEAD.
const commits = git('log', '--format=%H %cs', '--reverse', '--', FILE).trim().split('\n').filter(Boolean).map((l) => l.split(' '));
const snapshots = commits.map(([hash, day]) => ({ day, read: () => JSON.parse(git('show', `${hash}:${FILE}`)) }));
const work = readFileSync(join(ROOT, FILE), 'utf8');
if (!commits.length || work !== git('show', `HEAD:${FILE}`)) snapshots.push({ day: new Date().toISOString().slice(0, 10), read: () => JSON.parse(work) });

// The signer named by a valid signature: Windows "signed by X"; macOS "signed by X" once verify.mjs records the Authority.
const signerOf = (sig) => (sig?.status === 'valid' ? (sig.signer || /^signed by (.+)$/.exec(sig.detail || '')?.[1] || null)?.replace(/\\,/g, ',').replace(/\\$/, '').trim() || null : null);
// Two names for the same signer: an older check cut "Automattic\, Inc." at the comma, and company suffixes come and go.
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\b(inc|llc|ltd|limited|corp|corporation|co|gmbh|ag|sa|bv|oy|ab|pty|plc|sas|srl|kk)\b/g, '').replace(/\s+/g, ' ').trim();
const sameSigner = (a, b) => { const x = norm(a), y = norm(b); return x === y || x.startsWith(y) || y.startsWith(x); };
// A file's place in the download list, the same from one version to the next: its file name with the version numbers taken out.
const slot = (i) => `${i.platform}|${String(i.filename || '').replace(/\d+([._-]\d+)*/g, '#').toLowerCase()}`;
// Until 2026-12-18 verify.mjs asked codesign about .pkg files, and codesign calls every .pkg unsigned; those results say nothing.
const sigState = (sig, name) => (sig?.tool === 'codesign' && sig.status === 'unsigned' && /\.pkg$/i.test(name || '') ? null : ['valid', 'unsigned', 'invalid'].includes(sig?.status) ? sig.status : null);
const sha = (s) => (s || '').toLowerCase() || null;

const state = new Map(); // slug -> { signers: Map(platform -> {set, version}), urls: Map(url -> file), slots: Map(slot -> file) }
const events = {};
const summary = {}; // slug -> when we first and last checked its files, on how many days, how many versions and files
const add = (slug, e) => {
  const list = (events[slug] ??= []);
  const key = JSON.stringify({ ...e, date: undefined });
  if (!list.some((x) => JSON.stringify({ ...x, date: undefined }) === key)) list.push(e);
};

for (const snap of snapshots) {
  const data = snap.read();
  for (const [slug, entry] of Object.entries(data)) {
    const day = entry.checked_at || snap.day;
    const st = state.get(slug) || { signers: new Map(), urls: new Map(), slots: new Map() };
    state.set(slug, st);
    const items = (entry.installers || []).filter((i) => i.hash && i.hash !== 'not-checked');
    if (items.length) {
      const sum = (summary[slug] ??= { first_checked: day, last_checked: day, dates: new Set(), versions: new Set(), files: new Set() });
      if (day < sum.first_checked) sum.first_checked = day;
      if (day > sum.last_checked) sum.last_checked = day;
      sum.dates.add(day);
      for (const i of items) { sum.versions.add(`${i.platform} ${i.version}`); sum.files.add(sha(i.computed_sha256) || i.url); }
    }

    // Signers of the newest files, per platform. Only files we could read count, so a failed download changes nothing.
    const byPlat = new Map();
    for (const i of items) {
      const s = signerOf(i.signature);
      if (!s) continue;
      const cur = byPlat.get(i.platform) || { set: new Set(), version: i.version };
      cur.set.add(s);
      byPlat.set(i.platform, cur);
    }
    for (const [p, cur] of byPlat) {
      const prev = st.signers.get(p);
      const a = prev ? [...prev.set].sort() : null;
      const b = [...cur.set].sort();
      if (a && !b.every((x) => a.some((y) => sameSigner(x, y)))) {
        add(slug, { date: day, platform: p, kind: 'signer', version: cur.version, prev_version: prev.version, from: a, to: b });
      }
      st.signers.set(p, { set: cur.set, version: cur.version });
    }

    for (const i of items) {
      const now = { sha: sha(i.computed_sha256) || sha(i.expected_sha256), version: i.version, sig: sigState(i.signature, i.filename), filename: i.filename };
      // The same version at the same address, but a different file: the publisher rebuilt or re-uploaded it.
      // (A fixed address that serves the next version is normal and is not recorded.)
      const was = st.urls.get(i.url);
      const rebuilt = was && now.sha && was.sha && now.sha !== was.sha && now.version === was.version;
      if (rebuilt) {
        add(slug, { date: day, platform: i.platform, kind: 'replaced', url: i.url, filename: i.filename, version: i.version, from: was.sha, to: now.sha, ...(was.sig && now.sig && was.sig !== now.sig ? { sig_from: was.sig, sig_to: now.sig } : {}) });
      }
      // The same download in a newer file (next version, or a rebuild) is signed when the earlier one was not, or the other way
      // round. Only a different file counts, so a change in our own checking tools is never reported as a change in the file.
      const prev = st.slots.get(slot(i));
      // (A rebuild of the same version already says so in its own event.)
      if (!rebuilt && prev && prev.sha !== now.sha && prev.sig && now.sig && prev.sig !== now.sig && (prev.sig === 'valid' || now.sig === 'valid')) {
        add(slug, { date: day, platform: i.platform, kind: 'signature', filename: i.filename, version: i.version, prev_version: prev.version, from: prev.sig, to: now.sig, ...(now.sig === 'invalid' ? { detail: String(i.signature.detail || '').slice(0, 300) } : {}) });
      }
      if (i.hash === 'mismatch') {
        add(slug, { date: day, platform: i.platform, kind: 'mismatch', url: i.url, filename: i.filename, version: i.version, expected: sha(i.expected_sha256), computed: sha(i.computed_sha256) });
      }
      st.urls.set(i.url, now);
      st.slots.set(slot(i), now);
    }
  }
}

// One entry per app we have ever checked: the summary, the signers of its newest files now, and its events, newest first.
const sorted = Object.fromEntries(
  Object.keys(summary)
    .sort()
    .map((slug) => {
      const sum = summary[slug];
      const signers = Object.fromEntries([...(state.get(slug)?.signers || new Map())].map(([p, x]) => [p, [...x.set].sort()]));
      return [slug, {
        first_checked: sum.first_checked,
        last_checked: sum.last_checked,
        check_days: sum.dates.size,
        versions_checked: sum.versions.size,
        files_checked: sum.files.size,
        ...(Object.keys(signers).length ? { signers } : {}),
        events: (events[slug] || []).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)),
      }];
    }),
);
const before = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
const text = JSON.stringify(sorted, null, 2) + '\n';
if (text !== before) writeFileSync(OUT, text);
const all = Object.values(sorted).flatMap((x) => x.events);
const count = (k) => all.filter((e) => e.kind === k).length;
console.log(`integrity: ${snapshots.length} snapshots, ${Object.keys(sorted).length} apps checked, ${Object.values(sorted).filter((x) => x.events.length).length} with events (signer ${count('signer')}, signature ${count('signature')}, replaced ${count('replaced')}, mismatch ${count('mismatch')})${text === before ? ', unchanged' : ''}`);
