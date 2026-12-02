// The public /statistics/ page: a static shell; assets/stats.js fills it from /stats-data.php.
export function statsPage({ statsV }) {
  const section = (id, title, note = '') => `<section class="st-card"><h2 id="h-${id}">${title}</h2>${note ? `<p class="muted">${note}</p>` : ''}<div id="${id}"></div></section>`;
  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › Stats</nav>
<article class="stats" id="stats">
<h1>Stats</h1>
<p class="lead">How Everyversion is used: pageviews, visitors, and clicks on the Download and Install buttons and the Copy for AI menu. These numbers are public.</p>
<p class="muted">We count with our own small script and keep the data on our own server. No cookies, no third-party tools, and no IP addresses are stored. Visitors are counted per day from a one-way hash that cannot be followed from one day to the next, so a person who returns tomorrow counts as a new visitor. See the <a href="/legal/privacy/">privacy policy</a>.</p>

<div class="st-range" role="group" aria-label="Time range">
<button type="button" class="chip" data-range="7" aria-pressed="false">7 days</button>
<button type="button" class="chip" data-range="30" aria-pressed="true">30 days</button>
<button type="button" class="chip" data-range="90" aria-pressed="false">90 days</button>
<button type="button" class="chip" data-range="365" aria-pressed="false">1 year</button>
</div>
<p class="st-msg" id="error" role="status" hidden>The statistics could not be loaded. Try again in a moment.</p>
<p class="st-msg" id="empty" role="status" hidden>No visits have been recorded in this period yet.</p>
<noscript><p class="st-msg">The charts need JavaScript. The numbers are also available at <a href="/stats-data.php?days=30">/stats-data.php?days=30</a>.</p></noscript>

<div class="tiles" id="tiles" aria-live="polite"></div>

<section class="st-card"><h2 id="h-daily">Pageviews, visitors and downloads per day</h2><p class="muted" id="n-daily">Visitors are counted each day on their own: someone who visits on two days counts once on each. Downloads and installs are clicks on a Download button or the Linux Install button; the file itself comes from the publisher.</p>
<div class="st-range st-view" role="group" aria-label="What the chart shows"><button type="button" class="chip" data-view="totals" aria-pressed="true">Totals</button><button type="button" class="chip" data-view="channels" aria-pressed="false">Channels</button></div>
<div id="c-main"></div></section>

<details class="st-table"><summary>View the chart’s numbers as a table</summary>
<div class="scroll"><table><thead id="t-head"><tr><th scope="col">Day (UTC)</th><th scope="col">Pageviews</th><th scope="col">Visitors</th><th scope="col">Downloads and installs</th></tr></thead><tbody id="t-body"></tbody></table></div>
</details>

<section class="st-card st-channels"><h2 id="h-l-channels">Channels</h2>
<p class="muted">Visitors by how they arrived. Each visitor counts once a day, under the first outside source they came from. Select a channel to see its sources.</p>
<div id="l-channels"></div>
<details class="st-note"><summary>How channels are counted</summary>
<p class="muted">The channels are Direct, Organic Search, AI Organic Search (ChatGPT, Perplexity, Claude, Gemini and others), Social, Referral, Email, Paid Search, Paid Social and Other campaigns. A source is the site that linked to us, or the utm_source tag when the link has one. Paid and email visits are recognized from ad click markers and utm tags. Answers from search engines’ own AI features (Google’s AI Overviews, Bing Copilot) arrive as normal search and count as Organic Search.</p>
<p class="muted">Direct visits have no source, so they are split by their first page: an app page, the homepage, or any other page. Few people type or bookmark the address of an app page, so Direct visitors who landed on one most likely followed a link shared in a chat, email app or document that passes no referrer: they are listed as “Dark social”. Direct visitors who landed on any other page except the homepage are listed as “No referrer”. That split is an estimate. Days counted before sources were recorded show in a channel’s total but not under its sources.</p>
</details>
</section>

<div class="st-grid">
${section('l-apps', 'Most downloaded and installed', 'Clicks on Download and Install, by app.')}
${section('l-views', 'Most viewed', 'Pageviews, by app.')}
${section('l-slots', 'Which button', 'Every kind of click we measure, and where it was.')}
${section('l-platforms', 'Downloads by platform')}
${section('l-ai', 'Copy for AI', 'Clicks on the Copy for AI button next to each app’s safety badge, and on each item of its menu.')}
${section('l-hosts', 'Where downloads go', 'The publisher or package host of the Download buttons that were clicked.')}
${section('l-countries', 'Countries', 'Pageviews, with downloads and installs beneath each name. Country comes from the network the request passes through, not from an IP address we keep.')}
${section('l-browsers', 'Browsers')}
${section('l-os', 'Operating systems')}
${section('l-devices', 'Devices')}
${section('l-referrers', 'Where visitors come from', 'Websites that link to us. Visits with no referrer are not listed.')}
${section('l-pages', 'Page types')}
${section('l-langs', 'Browser languages')}
</div>
<p class="muted" id="updated"></p>
<p class="muted">Bots and crawlers are left out, and so is anyone who has Do Not Track or Global Privacy Control switched on. Since December 2, 2026 a page counts only once it has been on screen for 2 seconds or someone scrolls, points, touches or types, and browsers that report they are run by automation are left out; earlier days include some automated visits.</p>
</article>
<script src="/stats.js?v=${statsV}" defer></script>
`;
  return {
    noindex: true, // public, but not meant to show up in search results
    path: '/statistics/',
    title: 'Stats',
    description: 'Public usage statistics for Everyversion: pageviews, daily visitors, and clicks on Download and Install buttons. No cookies, no third parties.',
    body,
  };
}
