#!/usr/bin/env node
// Monthly maintainer activity check: applies "Removal Due to Inactivity" in GOVERNANCE.md.
// See README.md in this folder. Any failed read stops the run before it writes anything.
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ACTIVITY_REPOS = ['finos/architecture-as-code', 'finos/calm-schema', 'finos/calm-governance'];
const INACTIVE_MONTHS = 3;
const NOTICE_DAYS = 28;
const VOTE_DAYS = 7;
const MIN_ROSTER = 5;
const NOTICE_LABEL = { name: 'maintainer-inactivity', color: 'd93f0b', description: 'Maintainer removal proposal: inactivity' };
const RECORD_LABEL = { name: 'maintainer-activity-check', color: 'c5def5', description: 'Monthly maintainer activity check' };
const NOTICE_TITLE = /^Maintainer Removal \(Inactivity\): @([A-Za-z0-9-]+)\s*$/i;
const API = 'https://api.github.com';
const GOVERNANCE = 'https://github.com/finos/calm-governance/blob/main/GOVERNANCE.md#removal-due-to-inactivity';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function addMonths(day, months) {
    const [y, m, d] = day.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
    return new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

function addDays(day, days) {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

const isDay = (value) => typeof value === 'string' && DAY.test(value) && addDays(value, 0) === value;

export function parseRoster(markdown) {
    const section = markdown.split(/^## /m).find((part) => part.startsWith('Current maintainers'));
    if (!section) throw new Error('MAINTAINERS.md has no "## Current maintainers" section');
    const roster = [];
    for (const line of section.split('\n')) {
        const row = line.match(/^\|\s*@([A-Za-z0-9-]+)\s*\|\s*([^|]*?)\s*\|/);
        if (row) roster.push({ login: row[1], name: row[2] });
    }
    if (roster.length < MIN_ROSTER) {
        throw new Error(`Read ${roster.length} maintainers from MAINTAINERS.md. Expected at least ${MIN_ROSTER}`);
    }
    return roster;
}

export function parseExemptions(json, today) {
    const list = JSON.parse(json);
    if (!Array.isArray(list)) throw new Error('exemptions.json must hold an array');
    const active = new Map();
    for (const entry of list) {
        const valid =
            typeof entry?.login === 'string' &&
            /^[A-Za-z0-9-]+$/.test(entry.login) &&
            isDay(entry.until) &&
            typeof entry.reason === 'string' &&
            entry.reason.trim() !== '';
        if (!valid) throw new Error(`Invalid exemption: ${JSON.stringify(entry)}`);
        if (entry.until >= today) active.set(entry.login.toLowerCase(), entry);
    }
    return active;
}

function createApi(token, fetchImpl) {
    async function request(method, path, body) {
        const url = path.startsWith('https://') ? path : `${API}${path}`;
        const response = await fetchImpl(url, {
            method,
            headers: {
                accept: 'application/vnd.github+json',
                authorization: `Bearer ${token}`,
                'x-github-api-version': '2022-11-28',
                ...(body ? { 'content-type': 'application/json' } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        return response;
    }

    async function ok(method, path, body) {
        const response = await request(method, path, body);
        if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
        return response;
    }

    return {
        async paginate(path) {
            const items = [];
            let next = path;
            while (next) {
                const response = await ok('GET', next);
                items.push(...(await response.json()));
                next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
            }
            return items;
        },
        async graphql(query, variables) {
            const result = await (await ok('POST', '/graphql', { query, variables })).json();
            if (result.errors) throw new Error(`GraphQL: ${JSON.stringify(result.errors)}`);
            return result.data;
        },
        async exists(path) {
            const response = await request('GET', path);
            if (response.status === 404) return false;
            if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${await response.text()}`);
            return true;
        },
        post: async (path, body) => (await ok('POST', path, body)).json(),
        patch: async (path, body) => (await ok('PATCH', path, body)).json(),
    };
}

const REVIEW_FIELDS = 'author { login } submittedAt url';
const COMMIT_FIELDS = 'commit { authoredDate committedDate author { user { login } } committer { user { login } } }';

const PULL_REQUESTS = `query($o: String!, $n: String!, $c: String) {
  repository(owner: $o, name: $n) {
    pullRequests(first: 25, after: $c, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number url updatedAt mergedAt mergedBy { login }
        reviews(last: 100) { pageInfo { hasPreviousPage startCursor } nodes { ${REVIEW_FIELDS} } }
        commits(last: 100) { pageInfo { hasPreviousPage startCursor } nodes { ${COMMIT_FIELDS} } }
      }
    }
  }
}`;

// The older pages of one pull request's reviews or commits, for a pull request with more than 100.
const OLDER = Object.fromEntries(
    Object.entries({ reviews: REVIEW_FIELDS, commits: COMMIT_FIELDS }).map(([field, fields]) => [
        field,
        `query($o: String!, $n: String!, $num: Int!, $c: String) {
  repository(owner: $o, name: $n) { pullRequest(number: $num) {
    connection: ${field}(last: 100, before: $c) { pageInfo { hasPreviousPage startCursor } nodes { ${fields} } }
  } }
}`,
    ]),
);

const latestDate = (...dates) => dates.filter(Boolean).sort().at(-1) ?? '';
const NODE_DATE = {
    reviews: (node) => latestDate(node.submittedAt),
    commits: (node) => latestDate(node.commit.authoredDate, node.commit.committedDate),
};

// Yields the nodes of a review or commit connection, and reads older pages while the oldest node
// read is still after the cutoff. Nodes come oldest first.
async function* inWindow(api, owner, name, number, field, connection, cutoff) {
    for (;;) {
        yield* connection.nodes;
        const oldest = connection.nodes[0];
        if (!connection.pageInfo.hasPreviousPage || !oldest || NODE_DATE[field](oldest).slice(0, 10) < cutoff) return;
        const variables = { o: owner, n: name, num: number, c: connection.pageInfo.startCursor };
        connection = (await api.graphql(OLDER[field], variables)).repository.pullRequest.connection;
    }
}

// Every source in GOVERNANCE.md's definition: commits (default branch and pull request
// branches), issue and pull request comments, review comments, reviews, merges, and authored
// issues and pull requests. Not `involves:` search (mentions and review requests inflate it)
// and not contributionsCollection (0 for private profiles).
async function collectActivity(api, repos, cutoff) {
    const latest = new Map();
    const since = `${cutoff}T00:00:00Z`;
    for (const repo of repos) {
        let rows = 0;
        const add = (login, date, kind, url) => {
            if (!login || !date || date.slice(0, 10) < cutoff) return;
            rows += 1;
            const key = login.toLowerCase();
            const current = latest.get(key);
            if (!current || date > current.date) latest.set(key, { date, kind, url });
        };

        for (const c of await api.paginate(`/repos/${repo}/issues/comments?since=${since}&per_page=100`)) {
            add(c.user?.login, c.created_at, 'comment', c.html_url);
        }
        for (const c of await api.paginate(`/repos/${repo}/pulls/comments?since=${since}&per_page=100`)) {
            add(c.user?.login, c.created_at, 'review comment', c.html_url);
        }
        for (const c of await api.paginate(`/repos/${repo}/commits?since=${since}&per_page=100`)) {
            add(c.author?.login, c.commit?.author?.date, 'commit', c.html_url);
            if (c.committer?.login !== 'web-flow') add(c.committer?.login, c.commit?.committer?.date, 'commit', c.html_url);
        }
        for (const i of await api.paginate(`/repos/${repo}/issues?state=all&since=${since}&per_page=100`)) {
            add(i.user?.login, i.created_at, i.pull_request ? 'pull request' : 'issue', i.html_url);
        }

        const [owner, name] = repo.split('/');
        let cursor = null;
        for (;;) {
            const { pullRequests } = (await api.graphql(PULL_REQUESTS, { o: owner, n: name, c: cursor })).repository;
            for (const pr of pullRequests.nodes) {
                add(pr.mergedBy?.login, pr.mergedAt, 'merge', pr.url);
                for await (const r of inWindow(api, owner, name, pr.number, 'reviews', pr.reviews, cutoff)) {
                    add(r.author?.login, r.submittedAt, 'review', r.url ?? pr.url);
                }
                for await (const { commit } of inWindow(api, owner, name, pr.number, 'commits', pr.commits, cutoff)) {
                    add(commit.author?.user?.login, commit.authoredDate, 'commit', pr.url);
                    add(commit.committer?.user?.login, commit.committedDate, 'commit', pr.url);
                }
            }
            const last = pullRequests.nodes.at(-1);
            if (!pullRequests.pageInfo.hasNextPage || !last || last.updatedAt.slice(0, 10) < cutoff) break;
            cursor = pullRequests.pageInfo.endCursor;
        }

        if (rows === 0) throw new Error(`No activity at all in ${repo} since ${cutoff}. A read probably failed`);
    }
    return latest;
}

function findNotices(issues) {
    const byLogin = new Map();
    for (const issue of issues) {
        // Only users with triage access can add the label. Anybody can open an issue with the notice title.
        if (issue.pull_request || !issue.labels?.some((l) => (l.name ?? l) === NOTICE_LABEL.name)) continue;
        const login = issue.title.match(NOTICE_TITLE)?.[1]?.toLowerCase();
        if (!login) continue;
        const entry = byLogin.get(login) ?? { open: null, lastClosed: null };
        if (issue.state === 'open') entry.open = issue;
        else if (!entry.lastClosed || issue.closed_at > entry.lastClosed.closed_at) entry.lastClosed = issue;
        byLogin.set(login, entry);
    }
    return byLogin;
}

function classify({ roster, activity, notices, exemptions, today }) {
    return roster.map((maintainer) => {
        const key = maintainer.login.toLowerCase();
        const notice = notices.get(key);
        const last = activity.get(key);
        if (last) return { ...maintainer, status: 'active', last, openNotice: notice?.open };
        if (notice?.open) return { ...maintainer, status: 'notice-open', openNotice: notice.open };
        const exemption = exemptions.get(key);
        if (exemption) return { ...maintainer, status: 'exempt', exemption };
        if (notice?.lastClosed) {
            const eligibleFrom = addMonths(notice.lastClosed.closed_at.slice(0, 10), INACTIVE_MONTHS);
            if (eligibleFrom > today) return { ...maintainer, status: 'waiting', closedNotice: notice.lastClosed, eligibleFrom };
        }
        return { ...maintainer, status: 'inactive' };
    });
}

const repoList = (repos) => repos.map((r) => `\`${r}\``).join(', ');
const plain = (text) => text.replaceAll('@', '');

function renderNotice({ login, name }, { today, cutoff, repos, runUrl }) {
    const noticeEnds = addDays(today, NOTICE_DAYS);
    return `## Maintainer Update Proposal

### Type of Update:

- [ ] **Add New Maintainer** - Proposing to add a new maintainer to the project
- [x] **Remove Maintainer** - Proposing to remove an existing maintainer from the project

---

### Maintainer Details:

**Name:** ${plain(name)}

**GitHub Handle:** @${login}

---

## For Maintainer Removals

### Reason for Removal:

- [ ] **Voluntary** - The maintainer has requested to be removed
- [x] **Inactivity** - The maintainer has been inactive (see criteria below)

### Rationale:

The monthly maintainer activity check raised this issue, as set out in [GOVERNANCE.md](${GOVERNANCE}) ([workflow run](${runUrl})).

- The check found no commits and no involvement in any issue or pull request discussions since **${cutoff}** in ${repoList(repos)}. It counts commits, issue and pull request comments, review comments, reviews, merges, and authored issues and pull requests.
- This removal proposal does **NOT** reflect negatively on the individual. It acknowledges a change in their ability to contribute at this time.

### Notice Period:

**Issue Created:** ${today}

**Notice Period Ends:** ${noticeEnds} (4 weeks)

**Vote May Proceed After:** ${noticeEnds}

### Maintainer Notification:

- [x] Maintainer tagged in this issue
- [ ] Issue discussed at the next Office Hours
- [ ] Maintainer contacted by email after that Office Hours (if contact information is available)

@${login}: if you want to remain a maintainer, comment on this issue or resume activity during the notice period. This issue will then be closed without a vote.

---

## Voting Process

As set out in [GOVERNANCE.md](${GOVERNANCE}):

- All members of the \`finos/architecture-as-code-maintainers\` team can vote. Comment \`+1\` to approve, \`-1\` to reject or \`+0\` to abstain.
- If the maintainer responds or resumes activity during the notice period, close this issue without a vote.
- After the notice period, the vote is held if the maintainer has not responded or resumed activity. Unless consensus is reached earlier, the vote closes **on or after ${addDays(noticeEnds, VOTE_DAYS)}**.

---

## Implementation Checklist

**If the vote approves the removal:**
- [ ] Remove the maintainer from the \`finos/architecture-as-code-maintainers\` GitHub team
- [ ] Raise a PR against [MAINTAINERS.md](https://github.com/finos/calm-governance/blob/main/MAINTAINERS.md) to remove them from the roster, linking this issue as the vote record
- [ ] Reassign their entries in \`.github/CODEOWNERS\` and the README Projects table of each repository
- [ ] Email **help@finos.org** to notify FINOS of the maintainership change
- [ ] Thank the maintainer for their contributions in the project channels (if appropriate)
`;
}

function describeResult(result, raised, dryRun) {
    switch (result.status) {
        case 'active':
            return result.openNotice ? `Active. Removal notice #${result.openNotice.number} is still open` : 'Active';
        case 'notice-open':
            return `Removal notice #${result.openNotice.number} is open`;
        case 'exempt':
            return `Exempt until ${result.exemption.until}: ${plain(result.exemption.reason)}`;
        case 'waiting':
            return `Removal notice #${result.closedNotice.number} closed on ${result.closedNotice.closed_at.slice(0, 10)}. Checked again from ${result.eligibleFrom}`;
        default: {
            if (dryRun) return 'Inactive. A live run raises a removal notice';
            const issue = raised.get(result.login.toLowerCase());
            return `Inactive. Removal notice #${issue.number} raised`;
        }
    }
}

function renderRecord(results, { cutoff, repos, runUrl, raised, dryRun }) {
    const rows = results
        .toSorted((a, b) => a.login.localeCompare(b.login, 'en', { sensitivity: 'base' }))
        .map((r) => {
            const last = r.last ? `[${r.last.date.slice(0, 10)}](${r.last.url}) (${r.last.kind})` : 'None';
            return `| \`${r.login}\` | ${plain(r.name)} | ${last} | ${describeResult(r, raised, dryRun)} |`;
        });
    return `The monthly maintainer activity check, as set out in [GOVERNANCE.md](${GOVERNANCE}) ([workflow run](${runUrl})).

Activity counted since **${cutoff}** in ${repoList(repos)}: commits, issue and pull request comments, review comments, reviews, merges, and authored issues and pull requests. The table shows the latest activity of each maintainer in [MAINTAINERS.md](https://github.com/finos/calm-governance/blob/main/MAINTAINERS.md).

| Maintainer | Name | Latest activity | Result |
|---|---|---|---|
${rows.join('\n')}
`;
}

async function ensureLabel(api, repo, label) {
    if (await api.exists(`/repos/${repo}/labels/${encodeURIComponent(label.name)}`)) return;
    await api.post(`/repos/${repo}/labels`, label);
}

export async function run({ env, fetchImpl = fetch, rosterMarkdown, exemptionsJson }) {
    const today = env.TODAY ?? new Date().toISOString().slice(0, 10);
    if (!isDay(today)) throw new Error(`TODAY must be YYYY-MM-DD, not ${today}`);
    const cutoff = addMonths(today, -INACTIVE_MONTHS);
    const dryRun = env.DRY_RUN !== 'false';
    const repo = env.NOTICE_REPO ?? env.GITHUB_REPOSITORY;
    const repos = env.ACTIVITY_REPOS ? env.ACTIVITY_REPOS.split(',').map((r) => r.trim()) : ACTIVITY_REPOS;
    const runUrl = `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;

    const roster = parseRoster(rosterMarkdown);
    const exemptions = parseExemptions(exemptionsJson, today);
    const api = createApi(env.GITHUB_TOKEN, fetchImpl);

    const activity = await collectActivity(api, repos, cutoff);
    const issues = await api.paginate(`/repos/${repo}/issues?state=all&per_page=100`);
    const results = classify({ roster, activity, notices: findNotices(issues), exemptions, today });

    const inactive = results.filter((r) => r.status === 'inactive');
    if (inactive.length > Math.floor(roster.length / 3)) {
        throw new Error(
            `${inactive.length} of ${roster.length} maintainers have no activity since ${cutoff}. ` +
                'More than a third usually means the data is wrong, so the check raised no issues. ' +
                'Check the data, then run the workflow by hand',
        );
    }

    const raised = new Map();
    const recordTitle = `Maintainer activity check: ${today.slice(0, 7)}`;
    const recordExists = issues.some((i) => !i.pull_request && i.title === recordTitle);
    if (!dryRun) {
        if (inactive.length > 0) await ensureLabel(api, repo, NOTICE_LABEL);
        if (!recordExists) await ensureLabel(api, repo, RECORD_LABEL);
        for (const maintainer of inactive) {
            const issue = await api.post(`/repos/${repo}/issues`, {
                title: `Maintainer Removal (Inactivity): @${maintainer.login}`,
                body: renderNotice(maintainer, { today, cutoff, repos, runUrl }),
                labels: [NOTICE_LABEL.name],
            });
            raised.set(maintainer.login.toLowerCase(), issue);
        }
    }

    const record = renderRecord(results, { cutoff, repos, runUrl, raised, dryRun });
    if (!dryRun && !recordExists) {
        const issue = await api.post(`/repos/${repo}/issues`, { title: recordTitle, body: record, labels: [RECORD_LABEL.name] });
        await api.patch(`/repos/${repo}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    }

    const heading = dryRun ? '## Maintainer activity check (dry run: no issues raised)' : `## ${recordTitle}`;
    return { results, raised, summary: `${heading}\n\n${record}` };
}

async function main() {
    const here = (file) => new URL(file, import.meta.url);
    const { summary } = await run({
        env: process.env,
        rosterMarkdown: readFileSync(process.env.ROSTER_FILE ?? here('../../MAINTAINERS.md'), 'utf8'),
        exemptionsJson: readFileSync(process.env.EXEMPTIONS_FILE ?? here('./exemptions.json'), 'utf8'),
    });
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
