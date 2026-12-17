// What the version history of an app shows, worked out by fixed rules from the package data (data/apps/<slug>.json) and
// from our own checks (data/integrity.json, written by scripts/integrity.mjs). Nothing here is written by hand.
//   compatibility(rec)      the last version that runs on an older system or processor, and the first native ARM build
//   packageChanges(rec, p)  for each version, what its package lists differently from the version before it
//   noteFlags(v)            lines of the publisher's release notes that say something was removed, dropped or broken
//   hostChanges(rec, p)     versions whose downloads moved to a different website

// ---------------------------------------------------------------------------------------------------------------- systems

// Windows releases by their NT version. The minimum is the one the winget manifest declares (MinimumOSVersion).
// Windows 11 is NT 10.0 from build 22000. A value that is not a real Windows version (7.0.0.0, 1.0) means nothing.
const WIN = [
  { rank: 1, name: 'Windows XP', test: (a, b) => a === 5 && (b === 1 || b === 2) },
  { rank: 2, name: 'Windows Vista', test: (a, b) => a === 6 && b === 0 },
  { rank: 3, name: 'Windows 7', test: (a, b) => a === 6 && b === 1 },
  { rank: 4, name: 'Windows 8', test: (a, b) => a === 6 && b === 2 },
  { rank: 5, name: 'Windows 8.1', test: (a, b) => a === 6 && b === 3 },
  { rank: 6, name: 'Windows 10', test: (a, b, c) => a === 10 && b === 0 && c < 22000 },
  { rank: 7, name: 'Windows 11', test: (a, b, c) => a === 10 && b === 0 && c >= 22000 },
];
const winRelease = (s) => {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(s || '').trim());
  if (!m) return null;
  const [a, b, c] = [+m[1], +m[2], +(m[3] || 0)];
  return WIN.find((w) => w.test(a, b, c)) || null;
};

// macOS releases by their version number (the Homebrew cask's depends_on macos, or the publisher's feed).
const MAC_NAMES = { '10.9': 'Mavericks', '10.10': 'Yosemite', '10.11': 'El Capitan', '10.12': 'Sierra', '10.13': 'High Sierra', '10.14': 'Mojave', '10.15': 'Catalina', 11: 'Big Sur', 12: 'Monterey', 13: 'Ventura', 14: 'Sonoma', 15: 'Sequoia', 26: 'Tahoe' };
const macRelease = (s) => {
  const m = /^(\d+)(?:\.(\d+))?/.exec(String(s || '').trim());
  if (!m) return null;
  const major = +m[1];
  if (major === 10) {
    const minor = +(m[2] || 0);
    if (minor < 9 || minor > 15) return null;
    const key = `10.${minor}`;
    return { rank: minor, name: `macOS ${key} ${MAC_NAMES[key]}`, short: `macOS ${key}` };
  }
  if (major < 11 || major > 40) return null;
  return { rank: 100 + major, name: `macOS ${major}${MAC_NAMES[major] ? ` ${MAC_NAMES[major]}` : ''}`, short: `macOS ${major}` };
};
const releaseOf = (p, s) => (p === 'windows' ? winRelease(s) : p === 'macos' ? macRelease(s) : null);

// The oldest system a version declares it runs on: the lowest minimum among its installers. null when none declares one.
function minimumOf(p, v) {
  const rs = v.installers.map((i) => releaseOf(p, i.min_os_version)).filter(Boolean);
  return rs.length ? rs.reduce((a, b) => (b.rank < a.rank ? b : a)) : null;
}

const archsOf = (v) => new Set(v.installers.map((i) => i.architecture).filter(Boolean));
const versionsOf = (rec, p) => rec.versions.filter((v) => v.platform === p);

// ---------------------------------------------------------------------------------------------------------- compatibility

// Rows of "the last version that runs on ...". Each row: { platform, label, kind, v, basis }.
//   kind 'os'     the newest listed version whose package data still declares that system (or an older one) as its minimum
//   kind 'arch'   the newest listed version with a 32-bit Windows installer, or with an Intel Mac download
//   kind 'first'  the first listed version with a native ARM64 Windows installer, or a native Apple silicon Mac download
// Only a system older than the newest version's own minimum gets a row, so every row is a real cut-off.
export function compatibility(rec) {
  const rows = [];
  for (const p of ['windows', 'macos']) {
    const vs = versionsOf(rec, p);
    if (vs.length < 2) continue;
    const newest = vs[0];

    // Systems. Rows that land on the same version are merged ("Windows 7 and 8.1").
    const cur = minimumOf(p, newest);
    if (cur) {
      const declared = vs.map((v) => ({ v, r: minimumOf(p, v) })).filter((x) => x.r);
      const older = [...new Map(declared.filter((x) => x.r.rank < cur.rank).map((x) => [x.r.rank, x.r])).values()].sort((a, b) => b.rank - a.rank);
      const osRows = [];
      for (const sys of older) {
        const hit = declared.find((x) => x.r.rank <= sys.rank); // newest first
        if (!hit) continue;
        const same = osRows.find((r) => r.v === hit.v);
        if (same) same.systems.unshift(sys);
        else osRows.push({ v: hit.v, systems: [sys] });
      }
      for (const r of osRows) {
        rows.push({ platform: p, kind: 'os', v: r.v, label: listNames(r.systems.map((s) => (p === 'macos' ? s.short : s.name)), p), basis: r.systems[0].name, now: cur.name });
      }
    }

    // Processors. A "neutral" download (a ZIP or a script) runs anywhere, so it says nothing about 32-bit or Intel.
    const a0 = archsOf(newest);
    if (!a0.has('neutral')) {
      if (p === 'windows' && !a0.has('x86') && !a0.has('arm')) {
        const hit = vs.find((v) => archsOf(v).has('x86'));
        if (hit) rows.push({ platform: p, kind: 'arch', v: hit, label: '32-bit Windows' });
      }
      if (p === 'macos' && !a0.has('x64') && !a0.has('universal') && !a0.has('x86')) {
        const hit = vs.find((v) => { const a = archsOf(v); return a.has('x64') || a.has('universal') || a.has('x86'); });
        if (hit) rows.push({ platform: p, kind: 'arch', v: hit, label: 'An Intel Mac' });
      }
    }
    const native = p === 'windows' ? (a) => a.has('arm64') : (a) => a.has('arm64') || a.has('universal');
    if (native(a0)) {
      const firstWithout = vs.findIndex((v) => !native(archsOf(v)));
      if (firstWithout > 0) rows.push({ platform: p, kind: 'first', v: vs[firstWithout - 1], label: p === 'windows' ? 'A native build for Windows on ARM' : 'A native build for Apple silicon' });
    }
  }
  return rows;
}

const listNames = (names, p) => {
  if (names.length === 1) return names[0];
  // "Windows 7, 8 and 8.1": drop the repeated "Windows " / "macOS " after the first name.
  const pre = p === 'windows' ? 'Windows ' : 'macOS ';
  const rest = names.slice(1).map((n) => n.replace(pre, ''));
  return `${names[0]}${rest.length > 1 ? `, ${rest.slice(0, -1).join(', ')}` : ''} and ${rest.at(-1)}`;
};

// ------------------------------------------------------------------------------------------------- changes per version

const ARCH_NAME = { windows: { x64: '64-bit (x64)', x86: '32-bit (x86)', arm64: 'ARM64', arm: 'ARM' }, macos: { x64: 'Intel', x86: 'Intel (32-bit)', arm64: 'Apple silicon', universal: 'Universal' }, linux: { x64: 'x64', arm64: 'ARM64' } };
const FORMAT_NAME = { exe: 'EXE', nullsoft: 'NSIS installer', inno: 'Inno Setup installer', wix: 'MSI', msi: 'MSI', burn: 'Burn bundle', msix: 'MSIX', appx: 'APPX', zip: 'ZIP', portable: 'portable EXE', dmg: 'DMG', pkg: 'PKG', tar: 'TAR', flatpak: 'Flatpak', pwa: 'PWA' };
const SCOPE_NAME = { user: 'for the current user only', machine: 'for all users' };
const set = (v, f) => new Set(v.installers.map(f).filter(Boolean));
const diff = (a, b) => [[...b].filter((x) => !a.has(x)), [...a].filter((x) => !b.has(x))];
// The site a download comes from: its registrable domain, so download.x.org and downloadarchive.x.org count as one site.
const hostOf = (i) => {
  let h;
  try { h = new URL(i.url).hostname.toLowerCase(); } catch { return null; }
  const parts = h.split('.');
  const n = parts.length > 2 && /^(co|com|org|net|ac|gov|edu)$/.test(parts.at(-2)) && parts.at(-1).length === 2 ? 3 : 2;
  return parts.slice(-n).join('.');
};
const join2 = (a) => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);

// Map of version -> [{ kind, text }] for every listed version of platform p that differs from the one listed before it.
// kinds: arch, format, minimum, scope, host. Texts are plain sentences.
export function packageChanges(rec, p) {
  const vs = versionsOf(rec, p);
  const out = new Map();
  const names = ARCH_NAME[p] || {};
  for (let k = 0; k < vs.length - 1; k++) {
    const v = vs[k], prev = vs[k + 1];
    const items = [];
    // Processors. Mac Universal replacing separate Intel and Apple silicon builds (or the reverse) is a format change, not a lost platform.
    const [archAdd, archDel] = diff(set(prev, (i) => (i.architecture === 'neutral' ? null : i.architecture)), set(v, (i) => (i.architecture === 'neutral' ? null : i.architecture)));
    const nm = (a) => names[a] || a;
    if (archAdd.length) items.push({ kind: 'arch', text: `New: ${join2(archAdd.map(nm))} download${archAdd.length > 1 ? 's' : ''}.` });
    if (archDel.length) items.push({ kind: 'arch', text: `No ${join2(archDel.map(nm))} download${archDel.length > 1 ? 's' : ''} any more.`, drop: true });
    // Package formats.
    const [fAdd, fDel] = diff(set(prev, (i) => FORMAT_NAME[i.type] || null), set(v, (i) => FORMAT_NAME[i.type] || null));
    if (fAdd.length && fDel.length) items.push({ kind: 'format', text: `Packaged as ${join2(fAdd)} instead of ${join2(fDel)}.` });
    else if (fAdd.length) items.push({ kind: 'format', text: `Also offered as ${join2(fAdd)}.` });
    else if (fDel.length) items.push({ kind: 'format', text: `No longer offered as ${join2(fDel)}.` });
    // Minimum system, when both versions declare one.
    const m0 = minimumOf(p, prev), m1 = minimumOf(p, v);
    if (m0 && m1 && m0.rank !== m1.rank) items.push({ kind: 'minimum', text: m1.rank > m0.rank ? `Needs ${m1.name} or later (the version before ran on ${m0.name}).` : `Runs on ${m1.name} again (the version before needed ${m0.name}).`, drop: m1.rank > m0.rank });
    // Install scope (Windows).
    const [sAdd, sDel] = diff(set(prev, (i) => i.scope), set(v, (i) => i.scope));
    if (sAdd.length && sDel.length && sAdd.length === 1 && sDel.length === 1) items.push({ kind: 'scope', text: `Installs ${SCOPE_NAME[sAdd[0]] || sAdd[0]} (the version before installed ${SCOPE_NAME[sDel[0]] || sDel[0]}).` });
    // Website the files come from.
    const [hAdd, hDel] = diff(set(prev, hostOf), set(v, hostOf));
    if (hAdd.length && hDel.length) items.push({ kind: 'host', text: `Downloads moved from ${join2(hDel)} to ${join2(hAdd)}.` });
    if (items.length) out.set(v.version, { prev: prev.version, items });
  }
  return out;
}

// Versions whose downloads moved to a different website, newest first: [{ v, prev, from, to }].
export function hostChanges(rec, p) {
  const vs = versionsOf(rec, p);
  const out = [];
  for (let k = 0; k < vs.length - 1; k++) {
    const [add, del] = diff(set(vs[k + 1], hostOf), set(vs[k], hostOf));
    if (add.length && del.length) out.push({ v: vs[k], prev: vs[k + 1], from: del, to: add });
  }
  return out;
}

// -------------------------------------------------------------------------------------------------- release-note flags

// Lines of the publisher's own release notes that announce something taken away or broken: removed features, dropped
// systems, deprecations, breaking changes, known issues. Quoted as written (cut to about 200 characters), at most `max`.
const FLAG = new RegExp([
  String.raw`\b(removed|dropped|ended|discontinued) support\b`,
  String.raw`\bsupport for .{1,60}\b(has been|have been|was|were|is|is being) (removed|dropped|discontinued|deprecated)\b`,
  String.raw`\bno longer (supports?|supported|works?|runs?|available|included|ships?|compatible)\b`,
  String.raw`\b(has been|have been|was|were|is now|are now) (removed|deprecated|discontinued)\b`,
  String.raw`\b(deprecated|breaking change|end of (support|life)|known (issue|problem)s?)\b`,
  String.raw`\b(requires|now requires|minimum( system)? requirements?( is| are)?) (windows|macos|os x)\b`,
].join('|'), 'i');
// A fix is not a loss: "Fixed a regression where…", "Fixed text breaking…".
// Nor is code clean-up written for developers: "Replace deprecated API", "refactor: …".
const NOT = new RegExp([
  String.raw`^(fix(ed|es)?|resolved|corrected|bug ?fix(es)?)\b`,
  String.raw`\bknown (issue|problem)s?\b.*\b(fix(ed|es)?|resolved|addressed)\b`,
  String.raw`\b(fix(ed|es)?|resolved|addressed)\b.*\bknown (issue|problem)`,
  String.raw`^(refactor|chore|build|ci|test|deps?)(\(.*?\))?:`,
  String.raw`\b(replace[sd]?|instead of|migrate[sd]? (away )?from|move[sd]?|remove[sd]?|update[sd]?) (the |a |all )?deprecated\b`,
].join('|'), 'i');
const clean = (raw) => String(raw || '')
  .split(/\r?\n/)
  .map((l) => l.replace(/^[#>*\-•\s]+/, '').replace(/^\d{1,2}[.)]\s*/, '').replace(/\s+/g, ' ').trim())
  .filter((l) => l.length > 12 && l.length < 600);
// prev: the version listed before it, whose identical lines are left out (some manifests repeat the same notes for months).
export function noteFlags(v, prev = null, max = 3) {
  if (!v.release_notes) return [];
  const seen = new Set(clean(prev?.release_notes));
  const out = [];
  for (const l of clean(v.release_notes)) {
    if (seen.has(l) || !FLAG.test(l) || NOT.test(l)) continue;
    out.push(l.length > 200 ? `${l.slice(0, 199).replace(/\s+\S*$/, '')}…` : l);
    if (out.length >= max) break;
  }
  return out;
}

export { releaseOf, minimumOf };
