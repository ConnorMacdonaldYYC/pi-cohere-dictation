# Issue tracker: GitHub

Issues and specs live in GitHub Issues. Use `gh` for tracker operations. Before the first write, run `gh repo view --json nameWithOwner` to confirm `ConnorMacdonaldYYC/pi-cohere-dictation`. In a fork, pass `-R` with the intended repository explicitly.

## Conventions

- Create: `gh issue create --title "…" --body-file -` with a heredoc; check `gh issue list --state all` first for duplicates.
- Read: `gh issue view <number> --json number,title,body,labels,comments`.
- List: `gh issue list --state open --json number,title,body,labels,comments`; narrow with `--label` as needed.
- Parent and blockers: use native GitHub relationships (`gh issue create --parent <number> --blocked-by <number>` on gh 2.94+). Older clients can use `gh api` on `repos/{owner}/{repo}/issues/<number>/sub_issues` and `repos/{owner}/{repo}/issues/<number>/dependencies/blocked_by`; those take the related issue's numeric database ID (`gh api repos/{owner}/{repo}/issues/<number> --jq .id`), not its issue number. If unavailable, put `Part of #<number>` or `Blocked by: #<number>` in the body.
- Check open blockers: `gh issue view <number> --json blockedBy --jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`.
- Comment or change labels: `gh issue comment <number> --body "…"` and `gh issue edit <number> --add-label "…"` / `--remove-label "…"`.
- Close: post the outcome and verification with `gh issue comment <number>`, then run `gh issue close <number>`.

## Pull requests as a triage surface

**PRs as a request surface: no.** Keep PRs out of the request queue. Issues and PRs share numbers; use `gh pr view` to disambiguate if needed.

## Skill operations

- Publish to the tracker: create a GitHub issue. Fetch a ticket: read that issue and its comments.
- Wayfinding: use a `wayfinder:map` issue for Notes, Decisions so far, and Fog; put tickets in sub-issues (or a task list if unavailable). Label ticket kind with `wayfinder:<type>`. Start with an unassigned, open, unblocked ticket and claim it with `gh issue edit <number> --add-assignee @me`. On resolution, comment, close, and link the decision from the map.
