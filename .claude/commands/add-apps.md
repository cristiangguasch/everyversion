---
description: Add N new winget apps, match Homebrew/Flathub/custom sources, write their feature notes, run every check, then deploy changed files with rsync
argument-hint: <number of apps, e.g. 20>
allowed-tools: Bash(npm run *), Bash(node scripts/*), Bash(git status*), Bash(git diff*), Bash(git log*), Bash(curl -s *), Bash(rsync * --dry-run *), WebFetch, WebSearch, Edit(config/features/**), Edit(config/whatsnew/**), Edit(config/apps.txt)
---

Add $ARGUMENTS new apps to everyversion. If no number was given, add 20.

## 1. Pick the apps

- Choose well-known desktop apps that are not in `config/apps.txt` yet.
- Confirm each winget PackageIdentifier exists in winget-pkgs (the sparse clone in `.cache/winget-pkgs`: `git fetch --depth=1 origin`, then `git ls-tree FETCH_HEAD manifests/<letter>/<Publisher>/<Package>/`). Drop any ID that is not there.
- Read each manifest's PackageName, PackageUrl, PublisherUrl and License.

## 2. Match the other sources

- **Homebrew:** look the cask up at `https://formulae.brew.sh/api/cask/<token>.json`. Match only when the name AND the website (or download host) agree with the winget manifest. A third-party build of the same app is not a match. A disabled cask is still matched (the build shows a warning); skip deprecated-only and `@beta`/`@insiders` casks.
- **Flathub:** look the app up at `https://flathub.org/api/v2/appstream/<id>`, or search with `POST https://flathub.org/api/v2/search`. Same rule: the name and the homepage or developer must agree. Use `flathub=none` when it is not on Flathub.
- **Custom source:** only for software winget does not have (see `config/custom-sources.json`). Say so if none of the new apps needs one.
- **Supplement feed:** a new JetBrains app gets its winget ID and product code added to `products` in the `jetbrains` source of `config/custom-sources.json`, so the releases winget and Homebrew lack are filled in.
- **Microsoft Store (icon):** when neither the winget manifest, Flathub nor a Homebrew cask is likely to give an icon, look for the app on `https://apps.microsoft.com`. Add `"<slug>": "<product id>"` to `apps` in `config/msstore.json` only when the listing's website or publisher is the app's own; a repackager's listing never goes there. Do it before step 3, so the run picks it up. The script checks the match again before saving.
- Use `free-to-download` for proprietary apps that are free to download, `slug=` and `name=` when the manifest's PackageName makes a bad slug or name.
- **Renamed apps:** if a new app turns out to be a renamed one already listed (same publisher and product, new name, sometimes a new winget ID), do not add a second page. Tell me, and follow the rename rule: the URL never changes: keep the old slug (add `slug=<old-slug>` when the new name would make a different one), set `name=<New_Name> formerly=<Old_Name>` in `config/apps.txt` (`app.name` and `app.formerly` for a custom source), and the H1 and `<title>` of the app page and its old-versions page then read "New name (formerly Old name)". `npm run check` fails if they do not. When the rename came with a new winget ID, switch the line to the new ID and add `previous=<OldId>` so the old versions stay on the same page; then verify, link-check and look up the new installers on VirusTotal, and update the app's feature notes.
- Before running anything, show me the table of winget ID, cask, Flathub ID and the reason for every non-match.

## 3. Run the full process

- Run `npm run add -- "<Id> [label] cask=<token> flathub=<id>" ...` with all the apps in one call, in the background, logging to a file in the scratchpad. It ingests, reads custom sources and Flathub, validates, fetches icons, verifies installers (SHA-256 and signatures), checks links, looks hashes up on VirusTotal, runs the malware check (MalwareBazaar and CIRCL) on every version, new and old, builds and checks.
- **Resumed runs:** the icon step only covers apps that were not in `data/apps` when that run started. If the run fails after the ingest and you start it again, the apps from the failed run get no icon. List every new app without an entry in `data/icons.json` and run the icon scripts for them by hand (the five commands in 4c), then `npm run og`.
- Give me a short progress update at each stage (verify, link check, VirusTotal, malware check, build).
- Add every new app to `config/categories.json` (one primary category, the right group when the category has groups, `also` where it fits).

## 4. Write the feature notes

Every new app gets `config/features/<slug>.json` (format and rules in README, "Feature notes (editorial)"; checks in `scripts/lib/features.mjs`). Read two or three existing files first, such as `1password.json` and `7-zip.json`, to match the tone.

- **Research from official pages only:** the publisher's site, its pricing, system requirements, docs and FAQ pages, the project's own repo or release notes, and the Flathub or Homebrew listing. No review sites, no forums, no AI summaries. Every page you use goes in `sources`, and each `url` must load (check with `curl -s -o /dev/null -w '%{http_code}' -L <url>`). Flathub's `flathub.org/apps/<id>` pages return 404 to curl, so check those through `https://flathub.org/api/v2/appstream/<id>` and keep the `/apps/` link as the source.
- **Use our own data for listing facts:** platforms, installer types and architectures, how many versions each platform keeps, and the license come from `data/apps/<slug>.json`, so write the notes after the ingest has finished.
- **`description`:** our own text for the Overview section, in place of the publisher's (which is usually copied across the web). 1 or 2 paragraphs separated by a blank line, 350 to 750 characters. Open with what the app is and who makes it, then what the reader can do with it, in concrete terms. Repeat nothing from `best_for` or the points. Read `config/features/firefox.json` for the tone.
- **`best_for`:** one sentence about the reader (their system, their job, their problem), not a slogan for the app.
- **5 to 8 points,** titles of 70 characters or fewer, texts of 520 or fewer, titles unique. Pick what this app's reader needs to know; the titles are free, so the set differs from app to app. Cover where the app stops: price and plan limits, account or sign-in needs, what the free version lacks, platform gaps and differences between the Windows, Mac and Linux builds, minimum OS versions, and when only the latest version is listed for a platform. Mention silent-install switches or machine-wide installs when the manifest shows them.
- **Our own words, confirmed facts only.** Never copy a sentence. Leave out anything you could not confirm on a page; never write UNCONFIRMED, TODO or a guess. Prices and plans carry "at the time of reading" wording, since `reviewed` dates them.
- `"reviewed"` is today's date. `"slug"` equals the file name.
- For more than five apps, split the research across parallel subagents (about five apps each), giving each one these rules, the two example files and the app records. Read every file they write before keeping it.
- Then run `npm run tags`, `npm run categories`, `npm run validate`, `npm run build`, `npm run check` until the check passes with every app categorised and every new app showing its feature notes.

## 4b. Write the "What's new" summary

Every new app whose latest version has release notes gets `config/whatsnew/<slug>.json` (format and rules in README, "What's new summaries (editorial)"; checks in `scripts/lib/whatsnew.mjs`). Read `config/whatsnew/firefox.json` and `anaconda.json` first to match the tone.

- **Which version:** the latest version on the platform whose notes the page shows: the first of Windows, Mac and Linux whose latest version has `release_notes` text or a `release_notes_url` in `data/apps/<slug>.json`.
- **From the notes only:** the `release_notes` text, or the `release_notes_url` page when there is no text. The notes must be for that exact version. When they are empty, only a commit list, or for another version, write no file and say so in the report.
- **1 to 3 sentences, at most 380 characters.** First sentence: the main new thing, or "a bug-fix release with no new features". Fixes named by what users notice, no bug numbers, PRs or contributor names. Say which platform a change is for, and call out removed options and dropped OS versions.
- **Our own words.** Never copy a sentence, no hype, American English. `"reviewed"` is today's date, `"source"` is the notes URL when there is one.
- `npm run validate` and `npm run check` must pass with the summary showing on the page.

## 4c. Check each new app's icon and license

**Icon.** `data/icons.json` says where each new app's icon came from (`source`). The order is in README, "App icons": winget manifest, custom source, Flathub, the Mac app, the Microsoft Store, Logo.dev, the website's favicon, then the generic GitHub mark, else no icon. `npm run add` tries them all. To run them by hand, use this order, with the slugs as separate words (zsh does not split an unquoted variable):

```
node scripts/icons.mjs <slugs>
node scripts/macicons.mjs --missing <slugs>
node scripts/storeicons.mjs --missing <slugs>
node scripts/logodevicons.mjs --missing <slugs>
node scripts/favicons.mjs --missing <slugs>
```

`--missing` only fills apps with no icon or the GitHub mark. **To replace an icon,** first delete the app's entry from `data/icons.json` and its own file `data/icons/<slug>.png` (never the shared `github-mark.svg`), then run the five commands for it. After any icon change, run `npm run og`, `npm run build` and `npm run check`.

- **Logo.dev icons** (`source: "logo-dev"`) are brand logos, so look at each one (open `data/icons/<slug>.png`). Keep it when it is the app's own icon. When it is a company logo (the maker's, not the app's), a wordmark or a banner that cannot be read at icon size, add `logo=none` to the app's line in `config/apps.txt` and replace the icon as above, so it falls back to the favicon, the GitHub mark or no icon.
- **"Still being indexed"**: Logo.dev indexes a domain the first time it is asked about it, which is usual for new apps. By then the favicon step may have filled the gap, and `--missing` would skip the app. A few minutes later, replace the icon as above, and look at what Logo.dev saved.
- **No icon or only the GitHub mark** because the homepage is a code host or shared with other apps: when the app has its own website, set `logo_domain=<domain>` (Logo.dev) or `favicon_domain=<host>` (favicon) on its line and run those two scripts for it.
- **Favicons** (`source: "favicon"`): look at each one too. The maker's logo is accepted here, since the alternative is no icon. When it is wrong or unreadable, set `favicon_domain=<host>` to use another site, or `favicon=none` to turn it off (for example when the GitHub mark says more than the maker's logo), then replace the icon as above. `logo=none` does not turn favicons off.
- The app page credits Logo.dev in its footer by itself; `npm run check` fails if the credit is missing or misplaced.

**License.** The license comes from the winget manifest's License field, which is sometimes wrong or out of date. Compare it with the project's own LICENSE or COPYING file (and a source file header for "or later"), or the publisher's license page for closed source. When they differ, add `license=<SPDX>` (underscores for spaces, e.g. `GPL-2.0-only_OR_GPL-3.0-only`) and, when the link should change, `license_url=<url>` to the app's line in `config/apps.txt`, then re-read that app with `npm run daily -- --only=<WingetId>` (it runs the full pipeline for that app, Homebrew and Flathub included). The price label follows the license.

## 5. Report

- One line per new app: platforms, cask, Flathub ID, hash result, signatures, VirusTotal rating, malware check (files checked out of the total, and any listed on MalwareBazaar, old versions included), icon source, and the feature-note count with its `best_for` line.
- List the Logo.dev icons you kept and the ones you turned off with `logo=none`, the favicons you kept or turned off with `favicon=none`, any Microsoft Store IDs you added, any domains still being indexed, and every license you corrected with `license=` (old value, new value, the file that shows it).
- Name any app whose notes came out thin (few official pages, only five points) so I can review it.
- Call out anything MEDIUM or HIGH risk, with the engines and detection names, and do not change a rating by hand.
- List failed downloads, new dead links and other problems, saying which belong to existing apps.

## 6. Deploy only what changed

- Read `DEPLOY_HOST`, `DEPLOY_PORT`, `DEPLOY_USER` and `DEPLOY_PATH` (the web root on the server) from `.env`. If one is missing, stop and ask me for it; never write it into a tracked file. Never read, print or use `DEPLOY_PASS`: the upload must log in with an SSH key, and if it asks for a password, stop and tell me.
- Dry run first, comparing by checksum (the build rewrites every file, so time-based comparison would upload everything):

  `rsync -avzc --dry-run --itemize-changes --exclude='.DS_Store' --exclude='_data/' -e "ssh -p $DEPLOY_PORT" dist/ "$DEPLOY_USER@$DEPLOY_HOST:$DEPLOY_PATH/"`

- Show me how many files would be uploaded and the list (the new app pages, plus the shared pages that changed). Confirm `.htaccess` is included when it changed.
- Never use `--delete`. Never touch `_data/` on the server.
- Run the real upload (the same command without `--dry-run`) only after I say yes, then report how many files were sent.
- If rsync is not available on the server (`rsync: command not found`), stop and tell me; do not fall back to another tool on your own.

## 7. Commit

- After I confirm, commit `config/` (including the new `config/features/` files) and `data/` with a message listing the new apps. Leave out any files that were already modified before this run. Do not push.
