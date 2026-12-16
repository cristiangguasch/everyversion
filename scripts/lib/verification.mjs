// When does a stored check (data/verification.json, written by scripts/verify.mjs) still describe the file listed now?
// The URL alone is not enough: some publishers replace the file behind a fixed address (AnyDesk, Spotify, Termius, ...).
// So a check only counts while the URL AND the published SHA-256 are the same. When the source publishes no SHA-256
// (most fixed Mac addresses), the version number has to be the same instead.
// Used by daily.mjs, verify.mjs, build.mjs, virustotal.mjs and hashfeeds.mjs, so they all agree on what is stale.

const sha = (s) => (s || '').toLowerCase() || null;

export function isCurrentCheck(item, version, installer) {
  if (item.url !== installer.url) return false;
  const expected = sha(installer.sha256);
  if (sha(item.expected_sha256) !== expected) return false;
  return expected !== null || item.version === version;
}

// The newest installers of every platform, one entry per URL. Flatpaks have no file to hash, so they are never checked.
export function latestTargets(rec) {
  const targets = new Map();
  for (const p of rec.platforms) {
    const v = rec.versions.find((x) => x.platform === p);
    for (const i of v.installers) if (i.type !== 'flatpak' && !targets.has(i.url)) targets.set(i.url, { p, v, i });
  }
  return [...targets.values()];
}

// The stored check for each of the newest installers that still applies: Map of url -> item. Stale checks are left out.
export function currentChecks(rec, entry) {
  const out = new Map();
  for (const { v, i } of latestTargets(rec)) {
    const item = (entry?.installers || []).find((x) => isCurrentCheck(x, v.version, i));
    if (item) out.set(i.url, item);
  }
  return out;
}

// True when every one of the newest installers has a check that still applies.
export const isFullyChecked = (rec, entry) => currentChecks(rec, entry).size === latestTargets(rec).length;
