<?php
// Public, aggregated statistics for the /statistics/ page, built from the NDJSON files (through per-day rollups).
// Nothing in the output can identify a visitor: only counts per day, app, button, country, browser, OS and so on.
//
//   /stats-data.php?days=30     the last N days ending today (UTC); N is 1 to 730
//   /stats-data.php?counts=1    every app's download and install clicks since counting began, for the count on app
//                               pages; only apps with at least EV_COUNT_MIN are listed. Worked out at most once an hour.
//
// Cache-Control is "private, max-age=60": the visitor's browser may reuse it for a minute, shared caches (Cloudflare) must not store it.

ini_set('display_errors', '0'); // never print PHP errors into the public JSON
define('EV_ENTRY', true);
require __DIR__ . '/analytics-lib.php';

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');

const EV_COUNT_MIN = 10; // below this an app page shows no count: "Downloaded 3 times" reads as unused

if (isset($_GET['counts'])) {
    // Browsers keep it for an hour; the server keeps the result in a file for an hour too, so the daily rollups are
    // read once an hour, not on every app page view.
    header('Cache-Control: public, max-age=3600');
    try {
        $cache = ev_data_dir() . '/app-counts.json';
        if (is_file($cache) && time() - filemtime($cache) < 3600) {
            readfile($cache);
            exit;
        }
        // Every day with a rollup or raw events, plus today.
        $days = [ev_today() => true];
        foreach (glob(ev_data_dir() . '/{rollup,events}-*.{json,ndjson}', GLOB_BRACE) ?: [] as $f) {
            if (preg_match('/-(\d{4}-\d{2}-\d{2})\.n?d?json$/', $f, $m)) {
                $days[$m[1]] = true;
            }
        }
        ksort($days);
        $apps = [];
        foreach (array_keys($days) as $day) {
            foreach (ev_rollup($day)['apps'] ?? [] as $slug => $v) {
                $apps[$slug] = ($apps[$slug] ?? 0) + $v[1];
            }
        }
        $apps = array_filter($apps, static fn ($n) => $n >= EV_COUNT_MIN);
        arsort($apps);
        $out = json_encode(['updated' => gmdate('c'), 'since' => array_key_first($days), 'min' => EV_COUNT_MIN, 'apps' => (object) $apps], JSON_UNESCAPED_SLASHES);
        @file_put_contents($cache, $out, LOCK_EX);
        echo $out;
    } catch (Throwable $e) {
        http_response_code(503);
        echo json_encode(['error' => 'counts are not available yet']);
    }
    exit;
}

header('Cache-Control: private, max-age=60');

$days = max(1, min(730, (int) ($_GET['days'] ?? 30))); // 1 to 730 days

try {
    $series = [];
    $now = time();
    for ($i = $days - 1; $i >= 0; $i--) {
        $series[] = ev_rollup(gmdate('Y-m-d', $now - $i * 86400));
    }
} catch (Throwable $e) {
    http_response_code(503);
    echo json_encode(['error' => 'statistics are not available yet']);
    exit;
}

// Merge the per-day maps into totals. Visitors are counted per day, so the server reports them per day only; the page adds the daily counts for its Visitors tile (they are not de-duplicated across days).
$sumPairs = static function (string $key) use ($series): array {
    $out = [];
    foreach ($series as $d) {
        foreach ($d[$key] ?? [] as $k => $v) {
            $out[$k] ??= [0, 0];
            $out[$k][0] += $v[0];
            $out[$k][1] += $v[1];
        }
    }
    return $out;
};
$sumOne = static function (string $key) use ($series): array {
    $out = [];
    foreach ($series as $d) {
        foreach ($d[$key] ?? [] as $k => $v) {
            $out[$k] = ($out[$k] ?? 0) + $v;
        }
    }
    arsort($out);
    return $out;
};
$top = static function (array $a, int $n = 12): array {
    return array_slice($a, 0, $n, true);
};
$sortPairs = static function (array $a, int $by): array {
    uasort($a, static fn ($x, $y) => ($y[$by] <=> $x[$by]) ?: ($y[1 - $by] <=> $x[1 - $by]));
    return $a;
};

// Channels: channel => [visitors, pageviews, downloads & installs], each visitor counted once per day under one channel.
$channels = [];
foreach ($series as $d) {
    foreach ($d['channels'] ?? [] as $k => $v) {
        $channels[$k] ??= [0, 0, 0];
        for ($i = 0; $i < 3; $i++) {
            $channels[$k][$i] += $v[$i];
        }
    }
}
uasort($channels, static fn ($x, $y) => $y[0] <=> $x[0]);
// Of the Direct visitors, those whose first page was an app page (likely shared links): [visitors, pageviews, downloads].
$directDeep = [0, 0, 0];
foreach ($series as $d) {
    for ($i = 0; $i < 3; $i++) {
        $directDeep[$i] += $d['direct_deep'][$i] ?? 0;
    }
}

// Sources within each channel: channel => [source => [visitors, pageviews, downloads]], the top 15 by visitors and
// the rest added up under "(other sources)". Days rolled up before sources were counted have none, so a channel's
// sources can add up to less than the channel.
$chSrc = [];
foreach ($series as $d) {
    foreach ($d['ch_src'] ?? [] as $ch => $list) {
        foreach ($list as $src => $v) {
            $chSrc[$ch][$src] ??= [0, 0, 0];
            for ($i = 0; $i < 3; $i++) {
                $chSrc[$ch][$src][$i] += $v[$i];
            }
        }
    }
}
foreach ($chSrc as $ch => $list) {
    uasort($list, static fn ($x, $y) => ($y[0] <=> $x[0]) ?: ($y[1] <=> $x[1]));
    if (count($list) > 15) {
        $rest = [0, 0, 0];
        foreach (array_slice($list, 15, null, true) as $v) {
            for ($i = 0; $i < 3; $i++) {
                $rest[$i] += $v[$i];
            }
        }
        $list = array_slice($list, 0, 15, true) + ['(other sources)' => $rest];
    }
    $chSrc[$ch] = $list;
}

$apps = $sortPairs($sumPairs('apps'), 1);
$countries = $sortPairs($sumPairs('countries'), 0);

echo json_encode([
    'generated' => gmdate('c'),
    'days' => $days,
    // ch: visitors per channel that day (each visitor under one channel)
    'series' => array_map(static fn ($d) => ['d' => $d['d'], 'pv' => $d['pv'], 'uv' => $d['uv'], 'dl' => $d['dl'], 'ch' => (object) array_map(static fn ($v) => $v[0], $d['channels'] ?? [])], $series),
    'apps' => $top($apps, 15),          // slug => [pageviews, downloads & installs]
    'countries' => $top($countries, 15), // country code => [pageviews, downloads & installs]
    'slots' => $sumOne('slots'),         // "platform|button" => clicks
    'platforms' => $sumOne('platforms'),
    'hosts' => $top($sumOne('hosts'), 10),
    'browsers' => $top($sumOne('browsers'), 10),
    'os' => $top($sumOne('os'), 10),
    'devices' => $sumOne('devices'),
    'channels' => $channels,             // channel => [visitors, pageviews, downloads & installs]
    'direct_deep' => $directDeep,        // part of Direct that landed straight on an app page
    'channel_sources' => (object) $chSrc, // channel => [source => [visitors, pageviews, downloads & installs]]
    'ai' => $sumOne('ai'),               // Copy for AI menu clicks, by item
    'referrers' => $top($sumOne('referrers'), 10),
    'pages' => $sumOne('pages'),
    'langs' => $top($sumOne('langs'), 10),
], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
