#!/usr/bin/env node
// Badge outreach on GitHub Discussions, posted from the signed-in gh account (Cristian's).
//
//   node scripts/outreach/discussions.mjs whoami
//   node scripts/outreach/discussions.mjs post  <plan.json> [--dry-run]
//   node scripts/outreach/discussions.mjs check <tracked.json>
//
// plan.json:    [{ "row": 39, "repo": "owner/name", "category": "show-and-tell", "title": "...", "body": "..." }]
// tracked.json: [{ "row": 39, "url": "https://github.com/owner/name/discussions/123", "repo": "owner/name" }]
//               ("repo" is required for organization discussions: github.com/orgs/<org>/discussions/N)
// Both commands print JSON to stdout. Nothing here reads or writes the outreach sheet:
// the /post-discussions command does that through the Sheets connector.

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const EXPECTED_LOGIN = 'cristiangguasch';
const OK_CATEGORIES = ['show-and-tell', 'general', 'general-discussion', 'community', 'discussions'];
const MAX_POSTS = 5;
const PAUSE_MS = 45_000; // between posts, so they do not land in the same minute

const gql = (query, vars = {}) => {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  // -f sends strings as written (-F would read a value starting with @ as a file); -F only for numbers
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`);
  try {
    return JSON.parse(execFileSync('gh', args, { maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'pipe'] }).toString());
  } catch (e) {
    const out = e.stdout?.toString();
    if (out) return JSON.parse(out);
    throw new Error(e.stderr?.toString() || e.message);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const login = () => execFileSync('gh', ['api', 'user', '--jq', '.login']).toString().trim();

function assertAccount() {
  const who = login();
  if (who !== EXPECTED_LOGIN) throw new Error(`gh is signed in as "${who}", not ${EXPECTED_LOGIN}. Stop: posts must come from Cristian's own account.`);
  return who;
}

// Posts go out in Cristian's name only: no Claude or AI attribution in the text.
function assertNoAttribution(item) {
  const text = `${item.title}\n${item.body}`;
  if (/claude|anthropic|co-authored-by|generated with|🤖/i.test(text)) throw new Error(`row ${item.row}: the text mentions Claude or carries an attribution line. Remove it before posting.`);
}

async function post(planFile, dryRun) {
  const plan = JSON.parse(readFileSync(planFile, 'utf8'));
  if (plan.length > MAX_POSTS) throw new Error(`plan has ${plan.length} posts; the limit is ${MAX_POSTS} per run`);
  const who = assertAccount();
  const results = [];
  for (const [i, item] of plan.entries()) {
    const res = { row: item.row, repo: item.repo };
    try {
      assertNoAttribution(item);
      if (!OK_CATEGORIES.includes(item.category)) throw new Error(`category "${item.category}" is not one we post in`);
      const [owner, name] = item.repo.split('/');
      const q = gql(
        `query($owner:String!,$name:String!,$slug:String!,$s1:String!,$s2:String!){
          repository(owner:$owner,name:$name){ id hasDiscussionsEnabled isArchived discussionCategory(slug:$slug){ id name } }
          mention: search(type:DISCUSSION,first:1,query:$s1){ discussionCount }
          mine: search(type:DISCUSSION,first:1,query:$s2){ discussionCount }
        }`,
        { owner, name, slug: item.category, s1: `repo:${item.repo} everyversion`, s2: `repo:${item.repo} author:${who}` },
      );
      const r = q.data?.repository;
      if (!r) throw new Error('repository not found');
      if (r.isArchived) throw new Error('repository is archived');
      if (!r.hasDiscussionsEnabled) throw new Error('Discussions are turned off');
      if (!r.discussionCategory) throw new Error(`category "${item.category}" not found`);
      if (q.data.mention.discussionCount) throw new Error('a discussion already mentions everyversion');
      if (q.data.mine.discussionCount) throw new Error(`${who} already opened a discussion here`);
      res.category = r.discussionCategory.name;
      if (dryRun) {
        res.status = 'ready';
      } else {
        const m = gql(
          `mutation($repo:ID!,$cat:ID!,$title:String!,$body:String!){
            createDiscussion(input:{repositoryId:$repo,categoryId:$cat,title:$title,body:$body}){ discussion{ url createdAt } }
          }`,
          { repo: r.id, cat: r.discussionCategory.id, title: item.title, body: item.body },
        );
        const d = m.data?.createDiscussion?.discussion;
        if (!d) throw new Error(m.errors?.map((e) => e.message).join('; ') || 'createDiscussion returned nothing');
        Object.assign(res, { status: 'posted', url: d.url, created_at: d.createdAt });
        if (i < plan.length - 1) await sleep(PAUSE_MS);
      }
    } catch (e) {
      Object.assign(res, { status: 'skipped', reason: e.message.trim() });
    }
    results.push(res);
  }
  console.log(JSON.stringify(results, null, 1));
}

async function check(trackedFile) {
  const tracked = JSON.parse(readFileSync(trackedFile, 'utf8'));
  const who = login();
  const results = [];
  for (const t of tracked) {
    // Repo discussions: github.com/owner/repo/discussions/N.
    // Organization discussions: github.com/orgs/owner/discussions/N. They live in the repo the post was
    // made in, so the tracked item must carry "repo": "owner/name" (column N of the sheet).
    const m = t.url.match(/github\.com\/([^/]+)\/([^/]+)\/discussions\/(\d+)/);
    const org = t.url.match(/github\.com\/orgs\/[^/]+\/discussions\/(\d+)/);
    let owner, name, n;
    if (org && t.repo) { [owner, name] = t.repo.replace(/^https:\/\/github\.com\//, '').split('/'); n = Number(org[1]); }
    else if (m && m[1] !== 'orgs') { [owner, name, n] = [m[1], m[2], Number(m[3])]; }
    else { results.push({ row: t.row, url: t.url, status: 'bad-url', note: org ? 'organization discussion: add "repo" to the tracked item' : 'not a discussion URL' }); continue; }
    const q = gql(
      `query($owner:String!,$name:String!,$n:Int!){ repository(owner:$owner,name:$name){ discussion(number:$n){
        closed locked isAnswered upvoteCount
        reactions{ totalCount }
        comments(last:20){ totalCount nodes{ author{ login } authorAssociation createdAt body replies(last:10){ nodes{ author{ login } authorAssociation createdAt body } } } }
      } } }`,
      { owner, name, n },
    );
    const d = q.data?.repository?.discussion;
    if (!d) { results.push({ row: t.row, url: t.url, status: 'gone', note: 'Discussion deleted, moved or hidden' }); continue; }
    const all = d.comments.nodes.flatMap((c) => [c, ...c.replies.nodes]).filter((c) => c.author?.login !== who);
    all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const maintainer = all.filter((c) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.authorAssociation));
    const last = all.at(-1);
    results.push({
      row: t.row, url: t.url,
      status: all.length ? 'answered' : 'no-reply',
      replies: all.length,
      maintainer_replied: maintainer.length > 0,
      last_reply_at: last?.createdAt?.slice(0, 10) || null,
      last_reply_by: last ? `${last.author?.login || 'ghost'} (${last.authorAssociation.toLowerCase()})` : null,
      last_reply_excerpt: last ? last.body.replace(/\s+/g, ' ').slice(0, 280) : null,
      closed: d.closed, locked: d.locked, reactions: d.reactions.totalCount + d.upvoteCount,
    });
  }
  console.log(JSON.stringify(results, null, 1));
}

const [cmd, file, flag] = process.argv.slice(2);
try {
  if (cmd === 'whoami') console.log(assertAccount());
  else if (cmd === 'post' && file) await post(file, flag === '--dry-run');
  else if (cmd === 'check' && file) await check(file);
  else { console.error('usage: discussions.mjs whoami | post <plan.json> [--dry-run] | check <tracked.json>'); process.exit(2); }
} catch (e) { console.error(e.message); process.exit(1); }
