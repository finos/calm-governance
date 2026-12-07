import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { addMonths, parseExemptions, parseRoster, run } from './check.mjs';

const ROSTER = `# Maintainers

**Lead Maintainer:** @active-a

## Current maintainers

| GitHub Username | Name          | Organization | Email         |
|-----------------|---------------|--------------|---------------|
| @active-a       | Ann Active    | Org          | a@example.com |
| @active-b       | Bea Reviewer  | Org          | b@example.com |
| @active-c       | Cal Committer | Org          | c@example.com |
| @quiet-d        | Dee Quiet     | Org          | d@example.com |
| @notice-e       | Eve Noticed   | Org          | e@example.com |
| @closed-f       | Fay Closed    | Org          | f@example.com |
| @exempt-g       | Gil Exempt    | Org          | g@example.com |
| @review-h       | Hal Remarks   | Org          | h@example.com |
| @commit-i       | Ida Pusher    | Org          | i@example.com |
| @author-j       | Jo Writer     | Org          | j@example.com |
| @merge-k        | Kit Merger    | Org          | k@example.com |
| @early-l        | Lee Early     | Org          | l@example.com |

## Updating this file

- Ask @someone-else, who is not a maintainer.
`;

const EXEMPTIONS = JSON.stringify([
    { login: 'exempt-g', until: '2027-01-31', reason: 'Attends office hours' },
    { login: 'quiet-d', until: '2026-11-30', reason: 'Expired before today' },
]);

const ENV = {
    TODAY: '2026-12-04',
    DRY_RUN: 'false',
    GITHUB_TOKEN: 'test-token',
    GITHUB_REPOSITORY: 'finos/calm-governance',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '99',
};

const comment = (login, createdAt, url) => ({
    user: { login, type: 'User' },
    created_at: createdAt,
    updated_at: createdAt,
    html_url: url,
});

const notice = (number, login, state, createdAt, closedAt) => ({
    number,
    title: `Maintainer Removal (Inactivity): @${login}`,
    state,
    created_at: createdAt,
    closed_at: closedAt,
    user: { login: 'someone-else', type: 'User' },
    labels: [{ name: 'maintainer-inactivity' }],
    html_url: `https://github.com/finos/calm-governance/issues/${number}`,
});

const FIRST_PAGE = { hasPreviousPage: false, startCursor: null };

const pr = (number, updatedAt, { reviews = [], commits = [], mergedBy = null, mergedAt = null, olderCommits = null } = {}) => ({
    number,
    url: `https://github.com/finos/architecture-as-code/pull/${number}`,
    updatedAt,
    mergedAt,
    mergedBy,
    reviews: { pageInfo: FIRST_PAGE, nodes: reviews },
    commits: { pageInfo: olderCommits ? { hasPreviousPage: true, startCursor: olderCommits } : FIRST_PAGE, nodes: commits },
});

// GitHub as the check sees it on 2026-12-04 (cutoff 2026-09-04). Each active maintainer
// has activity from one source only, so a source the check stops reading raises a notice.
function world() {
    return {
        labels: new Set(),
        issues: [
            notice(11, 'closed-f', 'closed', '2026-10-03T09:00:00Z', '2026-10-15T12:00:00Z'),
            notice(20, 'notice-e', 'open', '2026-11-05T09:00:00Z', null),
            // The notice title without the label: not a notice.
            { ...notice(15, 'quiet-d', 'open', '2026-11-10T09:00:00Z', null), labels: [] },
        ],
        pages: {
            '/repos/finos/architecture-as-code/issues/comments': [
                [
                    comment('renovate[bot]', '2026-11-01T10:00:00Z', 'https://github.com/finos/architecture-as-code/issues/1#issuecomment-1'),
                    // Updated after the cutoff, but written before it.
                    comment('quiet-d', '2026-09-03T23:00:00Z', 'https://github.com/finos/architecture-as-code/issues/1#issuecomment-2'),
                ],
                [comment('active-a', '2026-11-20T10:00:00Z', 'https://github.com/finos/architecture-as-code/issues/1#issuecomment-3')],
            ],
            '/repos/finos/calm-schema/issues/comments': [
                [comment('renovate[bot]', '2026-10-01T10:00:00Z', 'https://github.com/finos/calm-schema/issues/2#issuecomment-4')],
            ],
            '/repos/finos/calm-governance/issues/comments': [
                [comment('renovate[bot]', '2026-10-02T10:00:00Z', 'https://github.com/finos/calm-governance/issues/3#issuecomment-5')],
            ],
            '/repos/finos/calm-schema/pulls/comments': [
                [comment('review-h', '2026-10-10T10:00:00Z', 'https://github.com/finos/calm-schema/pull/6#discussion_r1')],
            ],
            '/repos/finos/calm-schema/issues': [
                [{ ...comment('author-j', '2026-10-20T10:00:00Z', 'https://github.com/finos/calm-schema/issues/7'), number: 7 }],
            ],
            '/repos/finos/calm-governance/commits': [
                [
                    {
                        author: { login: 'commit-i' },
                        committer: { login: 'web-flow' },
                        commit: { author: { date: '2026-11-11T10:00:00Z' }, committer: { date: '2026-11-11T10:00:00Z' } },
                        html_url: 'https://github.com/finos/calm-governance/commit/abc',
                    },
                ],
            ],
        },
        graphql: {
            'calm-governance': {
                null: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [pr(9, '2026-11-02T10:00:00Z', { mergedBy: { login: 'merge-k' }, mergedAt: '2026-11-02T10:00:00Z' })],
                },
            },
            'architecture-as-code': {
                null: {
                    pageInfo: { hasNextPage: true, endCursor: 'c1' },
                    nodes: [
                        // More than 100 commits: the first page holds only the newest.
                        pr(5, '2026-11-30T10:00:00Z', {
                            olderCommits: 'p1',
                            commits: [
                                {
                                    commit: {
                                        authoredDate: '2026-11-29T10:00:00Z',
                                        committedDate: '2026-11-29T10:00:00Z',
                                        author: { user: { login: 'active-c' } },
                                        // An unlinked committer email: GitHub returns no user.
                                        committer: { user: null },
                                    },
                                },
                            ],
                        }),
                    ],
                },
                c1: {
                    pageInfo: { hasNextPage: false, endCursor: 'c2' },
                    nodes: [
                        pr(4, '2026-10-01T10:00:00Z', {
                            reviews: [
                                {
                                    author: { login: 'active-b' },
                                    submittedAt: '2026-10-01T10:00:00Z',
                                    url: 'https://github.com/finos/architecture-as-code/pull/4#pullrequestreview-1',
                                },
                            ],
                        }),
                    ],
                },
            },
        },
        olderPages: {
            'architecture-as-code#5 commits p1': {
                pageInfo: FIRST_PAGE,
                nodes: [
                    {
                        commit: {
                            authoredDate: '2026-09-20T10:00:00Z',
                            committedDate: '2026-09-20T10:00:00Z',
                            author: { user: { login: 'early-l' } },
                            committer: { user: null },
                        },
                    },
                ],
            },
        },
        fail: () => false,
    };
}

// A fetch that serves the world above and records every write. Writes change the world,
// so a second run sees the issues and labels that the first run made.
function fakeGitHub(state) {
    const writes = [];
    const json = (body, status = 200, headers = {}) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

    async function fetchImpl(url, init = {}) {
        const { pathname, searchParams } = new URL(url);
        const method = init.method ?? 'GET';
        const body = init.body ? JSON.parse(init.body) : undefined;
        if (state.fail(method, pathname)) return json({ message: 'API rate limit exceeded' }, 403);

        if (method === 'POST' && pathname === '/graphql' && body.query.includes('pullRequest(number')) {
            const field = body.query.includes('connection: commits') ? 'commits' : 'reviews';
            const page = state.olderPages[`${body.variables.n}#${body.variables.num} ${field} ${body.variables.c}`];
            if (!page) return json({ message: `Unexpected page ${JSON.stringify(body.variables)} ${field}` }, 500);
            return json({ data: { repository: { pullRequest: { connection: page } } } });
        }

        if (method === 'POST' && pathname === '/graphql') {
            const repo = state.graphql[body.variables.n] ?? {};
            const page = repo[body.variables.c ?? null] ?? { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
            return json({ data: { repository: { pullRequests: page } } });
        }

        if (method === 'GET') {
            const label = pathname.match(/^\/repos\/finos\/calm-governance\/labels\/(.+)$/);
            if (label) {
                const name = decodeURIComponent(label[1]);
                return state.labels.has(name) ? json({ name }) : json({ message: 'Not Found' }, 404);
            }
            if (pathname === '/repos/finos/calm-governance/issues') return json(state.issues);
            const pages = state.pages[pathname] ?? [[]];
            const page = Number(searchParams.get('page') ?? 1);
            const headers = {};
            if (page < pages.length) {
                const next = new URL(url);
                next.searchParams.set('page', String(page + 1));
                headers.link = `<${next}>; rel="next"`;
            }
            return json(pages[page - 1], 200, headers);
        }

        writes.push({ method, pathname, body });
        if (method === 'POST' && pathname === '/repos/finos/calm-governance/labels') {
            state.labels.add(body.name);
            return json({ name: body.name }, 201);
        }
        if (method === 'POST' && pathname === '/repos/finos/calm-governance/issues') {
            const number = Math.max(...state.issues.map((i) => i.number)) + 1;
            const issue = {
                number,
                title: body.title,
                state: 'open',
                created_at: '2026-12-04T09:00:00Z',
                closed_at: null,
                user: { login: 'github-actions[bot]', type: 'Bot' },
                labels: body.labels.map((name) => ({ name })),
                html_url: `https://github.com/finos/calm-governance/issues/${number}`,
            };
            state.issues.push(issue);
            return json(issue, 201);
        }
        const patch = pathname.match(/^\/repos\/finos\/calm-governance\/issues\/(\d+)$/);
        if (method === 'PATCH' && patch) {
            const issue = state.issues.find((i) => i.number === Number(patch[1]));
            Object.assign(issue, body, { closed_at: '2026-12-04T09:00:01Z' });
            return json(issue);
        }
        return json({ message: `Unexpected ${method} ${pathname}` }, 500);
    }

    return { fetchImpl, writes };
}

const runWith = (state, env = ENV, roster = ROSTER) => {
    const github = fakeGitHub(state);
    const result = run({ env, fetchImpl: github.fetchImpl, rosterMarkdown: roster, exemptionsJson: EXEMPTIONS });
    return { github, result };
};

describe('addMonths', () => {
    it('moves to the same day three months earlier', () => {
        assert.equal(addMonths('2026-12-04', -3), '2026-09-04');
    });

    it('uses the last day of a shorter month', () => {
        assert.equal(addMonths('2026-05-31', -3), '2026-02-28');
    });

    it('moves forward across a year end', () => {
        assert.equal(addMonths('2026-10-15', 3), '2027-01-15');
    });
});

describe('parseRoster', () => {
    it('reads every maintainer in MAINTAINERS.md', () => {
        const roster = readFileSync(new URL('../../MAINTAINERS.md', import.meta.url), 'utf8');
        assert.equal(parseRoster(roster).length, roster.match(/^\|\s*@/gm).length);
    });

    it('reads only the rows of the Current maintainers table', () => {
        assert.deepEqual(
            parseRoster(ROSTER).map((m) => m.login),
            ['active-a', 'active-b', 'active-c', 'quiet-d', 'notice-e', 'closed-f', 'exempt-g', 'review-h', 'commit-i', 'author-j', 'merge-k', 'early-l'],
        );
    });

    it('fails when the table has too few rows to be the roster', () => {
        const short = ROSTER.split('\n').filter((line) => !/^\| @(?!notice|closed|exempt)/.test(line)).join('\n');
        assert.throws(() => parseRoster(short), /3 maintainers/);
    });

    it('fails when the section is missing', () => {
        assert.throws(() => parseRoster(ROSTER.replace('## Current maintainers', '## Maintainers')), /Current maintainers/);
    });
});

describe('parseExemptions', () => {
    it('keeps exemptions that run to today or later', () => {
        assert.deepEqual([...parseExemptions(EXEMPTIONS, '2026-12-04').keys()], ['exempt-g']);
    });

    it('rejects a date that does not exist', () => {
        assert.throws(() => parseExemptions('[{"login":"x","until":"2026-02-30","reason":"r"}]', '2026-12-04'), /Invalid exemption/);
    });

    it('rejects an exemption without a reason', () => {
        assert.throws(() => parseExemptions('[{"login":"x","until":"2027-01-01","reason":" "}]', '2026-12-04'), /Invalid exemption/);
    });
});

describe('run', () => {
    it('raises one notice, for the maintainer with no activity since the cutoff', async () => {
        const state = world();
        const { github, result } = runWith(state);
        await result;

        const notices = github.writes.filter((w) => w.method === 'POST' && w.body.labels?.includes('maintainer-inactivity'));
        assert.deepEqual(
            notices.map((w) => w.body.title),
            ['Maintainer Removal (Inactivity): @quiet-d'],
        );
        const body = notices[0].body.body;
        assert.match(body, /2026-09-04/);
        assert.match(body, /\*\*Notice Period Ends:\*\* 2027-01-01/);
        // Only the maintainer in the notice is mentioned: no team or other maintainer.
        // An email address such as help@finos.org is not a mention.
        assert.deepEqual([...new Set(body.match(/(?<![\w.])@[\w/-]+/g))], ['@quiet-d']);
    });

    it('creates the labels it uses when they are missing', async () => {
        const state = world();
        const { github, result } = runWith(state);
        await result;

        assert.deepEqual(
            github.writes.filter((w) => w.pathname.endsWith('/labels')).map((w) => w.body.name),
            ['maintainer-inactivity', 'maintainer-activity-check'],
        );
    });

    it('records the month in a closed issue that mentions nobody', async () => {
        const state = world();
        const { github, result } = runWith(state);
        await result;

        const record = github.writes.find((w) => w.method === 'POST' && w.body.title === 'Maintainer activity check: 2026-12');
        assert.ok(record, 'record issue created');
        assert.doesNotMatch(record.body.body, /@/);
        assert.match(record.body.body, /#21/, 'links the notice raised in this run');
        assert.match(record.body.body, /2027-01-15/, 'says when closed-f is checked again');
        const created = state.issues.find((i) => i.title === 'Maintainer activity check: 2026-12');
        assert.equal(created.state, 'closed');
        assert.equal(created.state_reason, 'completed');
    });

    it('writes nothing in a dry run, and dry run is the default', async () => {
        const state = world();
        const { DRY_RUN, ...env } = ENV;
        const { github, result } = runWith(state, env);
        const { summary } = await result;

        assert.deepEqual(github.writes, []);
        assert.match(summary, /quiet-d/);
    });

    it('writes nothing when it runs again in the same month', async () => {
        const state = world();
        await runWith(state).result;
        const { github, result } = runWith(state);
        await result;

        assert.deepEqual(github.writes, []);
    });

    it('stops before any write when a read fails', async () => {
        const state = world();
        state.fail = (method, pathname) => pathname === '/repos/finos/calm-schema/pulls/comments';
        const { github, result } = runWith(state);

        await assert.rejects(result, /403/);
        assert.deepEqual(github.writes, []);
    });

    it('stops before any write when a repository returns no activity at all', async () => {
        const state = world();
        for (const path of Object.keys(state.pages)) if (path.startsWith('/repos/finos/calm-schema/')) delete state.pages[path];
        const { github, result } = runWith(state);

        await assert.rejects(result, /finos\/calm-schema/);
        assert.deepEqual(github.writes, []);
    });

    it('stops before any write when more than a third of the maintainers look inactive', async () => {
        const state = world();
        state.graphql = {};
        const { github, result } = runWith(state);

        await assert.rejects(result, /5 of 12/);
        assert.deepEqual(github.writes, []);
    });
});
