// Custom source adapter: GitHub releases, for apps that ship only as files on a project's GitHub Releases page
// (no winget manifest, no Homebrew cask). One request per 100 releases to the public REST API:
//   https://api.github.com/repos/<owner>/<repo>/releases?per_page=100&page=N
// Set GITHUB_TOKEN (or GH_TOKEN) to raise the API limit from 60 to 5,000 requests an hour; it is optional.
//
// Config (config/custom-sources.json):
//   "repo": "owner/name"
//   "assets": [ { "match": ["^App-[\\d.]+\\.dmg$", "^App\\.dmg$"], "platform": "macos", "architecture": "arm64", "type": "dmg", "min_os_version": "15" } ]
//       one rule per download; each rule takes the first release file whose name matches one of its patterns, in order
//       (so a versioned file name wins over a "latest" alias of the same file)
//   "tag_pattern": "^v?(.+)$"      optional: the version is the first group of the tag name
//   "prerelease": false            optional: also list releases marked pre-release
//   "max_versions": 50             newest versions listed per platform; older ones count in versions_total
//
// Hashes: the SHA-256 digest GitHub computes for every release file it stores (the API's `digest`, set on files uploaded
// since mid-2025). A file without one is listed with no_checksum and verification computes the hash.
// When the release also has the publisher's own "<file>.sha256", its address is kept as publisher_checksum_url, so the page says so.
// Release notes: the release's own text, with Markdown markup reduced to plain text, and its release page as the notes URL.

import { GITHUB_DIGEST } from '../lib/summary.mjs';
import { compareVersions } from '../lib/version.mjs';

const PLATFORM_ORDER = ['windows', 'macos', 'linux'];
const ARCH_ORDER = ['x64', 'arm64', 'universal', 'x86', 'arm', 'neutral'];
const API = 'https://api.github.com';

async function getJson(url) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'everyversion.net-custom-sources', accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}${res.headers.get('x-ratelimit-remaining') === '0' ? ' (API rate limit reached; set GITHUB_TOKEN)' : ''}`);
      return await res.json();
    } catch (e) {
      last = e;
      if (/HTTP 4\d\d/.test(e.message)) break;
    }
  }
  throw last;
}

/** GitHub release text (Markdown) -> plain text in the shape winget release notes have. */
export function plainNotes(md) {
  const text = String(md || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[ \t]*```[^\n]*\n?/gm, '')
    .replace(/!\[[^\[\]\n]*\]\([^)\s]*\)/g, '')
    .replace(/\[([^\[\]\n]+)\]\([^)\s]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^(\s*)[*+] /gm, '$1- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || undefined;
}

export function versionOf(cfg, tag) {
  const m = new RegExp(cfg.tag_pattern || '^v?(.+)$').exec(tag);
  return m ? (m[1] ?? m[0]) : null;
}

/** For each asset rule, the first release file that matches one of its patterns (in pattern order). */
export function pickAssets(cfg, assets) {
  const picked = [];
  for (const rule of cfg.assets) {
    const patterns = [].concat(rule.match).map((p) => new RegExp(p));
    const hit = patterns.map((re) => assets.find((a) => re.test(a.name))).find(Boolean);
    if (hit) picked.push({ rule, asset: hit });
  }
  return picked;
}

/** Releases that have at least one file matching the asset rules, newest first. */
async function eligibleReleases(cfg) {
  if (!cfg.repo || !/^[\w.-]+\/[\w.-]+$/.test(cfg.repo)) throw new Error('"repo" must be "owner/name"');
  if (!Array.isArray(cfg.assets) || !cfg.assets.length) throw new Error('"assets" needs at least one rule');

  const releases = [];
  for (let page = 1; page <= (cfg.max_pages || 10); page++) {
    const batch = await getJson(`${API}/repos/${cfg.repo}/releases?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error('the releases API did not return a list');
    releases.push(...batch);
    if (batch.length < 100) break;
  }

  return releases
    .filter((r) => !r.draft && (cfg.prerelease || !r.prerelease) && versionOf(cfg, r.tag_name))
    .map((r) => ({ r, version: versionOf(cfg, r.tag_name), picked: pickAssets(cfg, r.assets || []) }))
    .filter((x) => x.picked.length)
    .sort((a, b) => compareVersions(b.version, a.version));
}

/** One version entry for `plat` from an eligible release; counts files without a GitHub digest in tally.noDigest. */
function versionEntry({ r, version, picked }, plat, tally) {
  const installers = picked
    .filter((p) => p.rule.platform === plat)
    .map(({ rule, asset }) => {
      const url = asset.browser_download_url;
      const sha = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest || '')?.[1]?.toLowerCase();
      if (!sha) tally.noDigest++;
      const shaFile = (r.assets || []).find((a) => a.name === `${asset.name}.sha256`);
      return {
        platform: plat,
        architecture: rule.architecture,
        type: rule.type,
        url,
        host: new URL(url).hostname,
        filename: url.split('/').pop(),
        ...(sha ? { sha256: sha, checksum_source: GITHUB_DIGEST } : { no_checksum: true }),
        ...(shaFile ? { publisher_checksum_url: shaFile.browser_download_url } : {}),
        ...(rule.min_os_version ? { min_os_version: String(rule.min_os_version) } : {}),
        ...(rule.variant ? { variant: rule.variant } : {}),
      };
    })
    .sort((a, b) => ARCH_ORDER.indexOf(a.architecture) - ARCH_ORDER.indexOf(b.architecture));
  return {
    platform: plat,
    version,
    release_date: (r.published_at || r.created_at || '').slice(0, 10) || undefined,
    release_notes: plainNotes(r.body),
    release_notes_url: r.html_url,
    installers,
  };
}

export async function fetchSource(cfg, ctx) {
  const eligible = await eligibleReleases(cfg);
  const versions = [];
  const versions_total = {};
  const tally = { noDigest: 0 };
  for (const plat of PLATFORM_ORDER) {
    const rels = eligible.filter((x) => x.picked.some((p) => p.rule.platform === plat));
    if (!rels.length) continue;
    versions_total[plat] = rels.length;
    for (const x of rels.slice(0, cfg.max_versions || 50)) versions.push(versionEntry(x, plat, tally));
  }
  if (tally.noDigest) ctx.log(`  ${tally.noDigest} file(s) have no GitHub digest; listed without a hash`);

  return { versions, versions_total, stats: { eligible: eligible.length, fetched: 0, failed: 0 } };
}

/**
 * Supplement mode ("supplement": true in config/custom-sources.json): GitHub releases that fill gaps in a winget record.
 *   "products": { "<winget ID>": { "repo", "assets", "tag_pattern"?, "max_versions"?, "new_platforms"?: ["macos"] } }
 * Adds the versions the record lacks on the platforms it has, and on any platform listed in new_platforms (a build that
 * neither winget nor Homebrew carries, such as a Mac build published only on GitHub). See scripts/lib/supplement.mjs.
 */
export async function fetchSupplement(src, ctx, rec) {
  const cfg = src.products[rec.ids.winget];
  const eligible = await eligibleReleases(cfg);
  const max = cfg.max_versions || src.max_versions || 50;
  const tally = { noDigest: 0 };
  const byPlatform = {};
  for (const plat of PLATFORM_ORDER) {
    const isNew = !rec.platforms.includes(plat);
    if (isNew && !(cfg.new_platforms || []).includes(plat)) continue;
    const rels = eligible.filter((x) => x.picked.some((p) => p.rule.platform === plat));
    if (!rels.length) continue;
    const have = rec.versions.filter((v) => v.platform === plat).map((v) => v.version);
    const missing = rels.filter((x) => !have.some((h) => compareVersions(h, x.version) === 0));
    const merged = [...have.map((v) => ({ version: v })), ...missing].sort((a, b) => compareVersions(b.version, a.version));
    const listable = merged.slice(0, max).filter((x) => x.r);
    byPlatform[plat] = {
      versions: listable.map((x) => ({ ...versionEntry(x, plat, tally), from_feed: src.id })),
      unlisted: missing.length - listable.length,
      ...(isNew ? { new_platform: true } : {}),
    };
  }
  if (tally.noDigest) ctx.log(`  ${tally.noDigest} file(s) have no GitHub digest; listed without a hash`);
  return { byPlatform, stats: { fetched: 0, failed: 0 }, feedUrl: `https://github.com/${cfg.repo}/releases` };
}
