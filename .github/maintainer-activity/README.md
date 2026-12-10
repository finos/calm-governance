# Maintainer activity check

The workflow [`maintainer-activity-check.yml`](../workflows/maintainer-activity-check.yml) runs
`check.mjs` at 06:00 UTC on the first day of each month, before the daily Office Hours agenda job in
`finos/architecture-as-code` at 07:00 UTC. It applies "Removal Due to Inactivity" in
[GOVERNANCE.md](../../GOVERNANCE.md#removal-due-to-inactivity).

## What it does

1. Reads the roster from [MAINTAINERS.md](../../MAINTAINERS.md) and the exemptions from
   `exemptions.json`.
2. Finds the latest activity of each Maintainer in the last 3 months in `finos/architecture-as-code`,
   `finos/calm-schema` and `finos/calm-governance`. It counts commits (on the default branch and on
   pull request branches), issue and pull request comments, review comments, reviews, merges, and
   authored issues and pull requests.
3. Raises a removal notice for each inactive Maintainer: an issue titled
   `Maintainer Removal (Inactivity): @<login>`, with the label `maintainer-inactivity`.
4. Records the result for every Maintainer in an issue titled `Maintainer activity check: <YYYY-MM>`,
   with the label `maintainer-activity-check`, and closes it. This issue mentions nobody.

A workflow in `finos/architecture-as-code` adds each open notice to the agenda of the next Office Hours.

## When it raises no notice

| The Maintainer | Reason |
|---|---|
| Has an open removal notice, with the label `maintainer-inactivity` | One notice at a time. The check ignores an issue without the label. Add the label to a notice that you raise by hand |
| Had a removal notice closed less than 3 months ago | The Maintainers closed it. The next check is 3 months after that date |
| Is in `exemptions.json`, with `until` on or after today | Activity that GitHub does not record, for example in project meetings |

## When it stops without writing

The check raises no issue and the run fails when:

- a GitHub API request fails;
- `MAINTAINERS.md` has fewer than 5 Maintainer rows;
- a repository has no activity at all in the last 3 months;
- more than a third of the Maintainers have no activity. This usually means that the data is wrong.

Correct the cause, then run the workflow by hand.

## Exemptions

Add an entry by pull request. A Maintainer must approve it.

```json
[{ "login": "octocat", "until": "2027-03-31", "reason": "Attends Office Hours every week" }]
```

## Run it by hand

In the Actions tab, select **Maintainer Activity Check**, then **Run workflow**. **Dry run** is on by
default: the run writes the result to the run summary and raises no issues. A second live run in the
same month raises no second notice and no second record.

On your computer (dry run unless `DRY_RUN=false`):

```bash
GITHUB_TOKEN=$(gh auth token) GITHUB_REPOSITORY=finos/calm-governance node .github/maintainer-activity/check.mjs
node --test '.github/maintainer-activity/*.test.mjs'
```
