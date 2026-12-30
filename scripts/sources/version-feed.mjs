// Custom source adapter: a publisher's JSON feed that names only the current version, plus download addresses we know.
// Used for apps that update themselves from a small JSON file (Mercurial Tones Hub, a Tauri updater feed) or whose version
// is one entry in a shared list (Blink).
//
// Config (config/custom-sources.json):
//   "feeds": { "releases": "https://…/latest.json" }
//   "version_path": ["version"]           where the version is in the feed
//   "version_pattern": "\"v\": \"([\\d.]+)\""   instead of version_path, for a publisher without a feed: feeds.releases is then a web page,
//                                         and the first group of this pattern is the version (QueryOS)
//   "notes_path": ["notes"]               optional: release notes text
//   "date_path": ["pub_date"]             optional: release date; without it, the day the publisher uploaded the file (Last-Modified)
//   "downloads": [ { "platform", "architecture", "type", "url", "min_os_version"?, "variant"?, "filename"? } ]   "{version}" in a url or filename is filled in.
//                                         "filename" is for an address that does not end in the file's name; the name the server gives
//                                         must then be the same, so a page and a download that disagree on the version fail the run
//   "max_versions": 50
//
// Earlier versions: when every url has "{version}", each release keeps its own file, so the versions already in our record stay
// listed. A fixed "latest" address only ever serves the newest file, so then only the current version is listed.
// Every file is asked for (HEAD) before a new version is listed; if one is missing the run fails and the record stays as it is.
// Hashes: the feed has none, so files are listed with no_checksum and verification computes the SHA-256.

import { compareVersions } from '../lib/version.mjs';

const PLATFORM_ORDER = ['windows', 'macos', 'linux'];
const UA = { 'user-agent': 'everyversion.net-custom-sources' };

const at = (obj, path) => (path || []).reduce((o, k) => o?.[k], obj);
const day = (d) => {
  const t = Date.parse(d || '');
  return Number.isNaN(t) ? undefined : new Date(t).toISOString().slice(0, 10);
};

async function head(url) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { method: 'HEAD', headers: UA, redirect: 'follow', signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res.headers;
    } catch (e) {
      last = e;
      if (/HTTP 4\d\d/.test(e.message)) break;
    }
  }
  throw last;
}

export async function fetchSource(cfg, ctx) {
  if (!Array.isArray(cfg.downloads) || !cfg.downloads.length) throw new Error('"downloads" needs at least one entry');
  const page = cfg.version_pattern ? await ctx.getText(cfg.feeds.releases) : null;
  const feed = page === null ? await ctx.getJson(cfg.feeds.releases) : {};
  const version = page === null ? at(feed, cfg.version_path) : new RegExp(cfg.version_pattern).exec(page)?.[1];
  if (typeof version !== 'string' || !/^\d+(\.\d+)+([-+][\w.]+)?$/.test(version)) throw new Error(page === null ? `no usable version at ${(cfg.version_path || []).join('.')} in the feed` : `no usable version on ${cfg.feeds.releases} (version_pattern)`);
  const notes = at(feed, cfg.notes_path);
  const permanent = cfg.downloads.every((d) => d.url.includes('{version}'));

  const versions = [];
  const versions_total = {};
  for (const platform of PLATFORM_ORDER) {
    const rules = cfg.downloads.filter((d) => d.platform === platform);
    if (!rules.length) continue;
    const listed = (ctx.prev?.versions || []).filter((v) => v.platform === platform);
    const known = listed.find((v) => v.version === version);
    const uploaded = [];
    const installers = [];
    for (const d of rules) {
      const url = d.url.replaceAll('{version}', version);
      const headers = await head(url);
      const filename = d.filename?.replaceAll('{version}', version);
      const served = /filename="?([^";]+)"?/i.exec(headers.get('content-disposition') || '')?.[1];
      if (filename && served !== filename) throw new Error(`${url} serves ${served || 'a file without a name'}, expected ${filename}`);
      uploaded.push(day(headers.get('last-modified')));
      installers.push({
        platform,
        architecture: d.architecture,
        type: d.type,
        url,
        host: new URL(url).hostname,
        filename: filename || new URL(url).pathname.split('/').pop(),
        no_checksum: true,
        ...(d.min_os_version ? { min_os_version: String(d.min_os_version) } : {}),
        ...(d.variant ? { variant: d.variant } : {}),
      });
    }
    const current = {
      platform,
      version,
      // A re-upload of the same version does not move its date.
      release_date: day(at(feed, cfg.date_path)) || known?.release_date || uploaded.filter(Boolean).sort()[0],
      release_notes: typeof notes === 'string' && notes.trim() ? notes.trim() : undefined,
      installers,
    };
    const earlier = permanent ? listed.filter((v) => v.version !== version) : [];
    const all = [current, ...earlier].sort((a, b) => compareVersions(b.version, a.version));
    versions_total[platform] = all.length;
    versions.push(...all.slice(0, cfg.max_versions || 50));
  }
  return { versions, versions_total, stats: { eligible: new Set(versions.map((v) => v.version)).size, fetched: 0, failed: 0 } };
}
