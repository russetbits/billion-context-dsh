# Contributing — billion-context-dsh

> The full development specification lives in [AGENTS.md](AGENTS.md) (highest priority). This file covers the collaboration workflow only.

## Getting started

```bash
npm install
npm run typecheck   # strict TypeScript check
npm test            # unit tests (node --import tsx --test)
npm run build       # tsup bundle
npm run test:e2e   # end-to-end host regression (scripts/e2e/)
```

- No `as any`, no `@ts-ignore`; tests use ESM static imports.
- Every bug fix ships with a regression test (AGENTS.md §4).
- There is no kernel package to upgrade: the compression core is vendored source in
  `src/kernel/` (AGENTS.md §4b). A kernel fix is an ordinary edit to that directory, run
  through the same three gates — `npm run typecheck && npm test && npm run build`.

## Reading a real session (dev-only)

`scripts/lib/replay-session.mjs` rebuilds a session's durable surface from its on-disk log
without starting the host — the quickest way to see what the model actually looks at:

```bash
# what is on the surface: nodes, seq range, gaps
node --import tsx scripts/lib/replay-session.mjs ~/.dsh/sessions/<slug>/<id>/session.v4.jsonl.zstd --count
# which block summaries are still visible, plus their refs
node --import tsx scripts/lib/replay-session.mjs <file> --carriers [--json]
```

`--carriers` reports the number that matters when studying barrier growth: active blocks whose
summary node is still on the surface. `blockRegistry` counts every active block, but the model
only sees the ones whose summary survived — and the count of surface nodes carrying
`surfaceOp: 'replace'` is not carriers at all (on a real session that set held 16 nodes while
only 8 were block summaries; the rest were a system-prompt replacement, developer injections
and superseded nudges).

### Census over every session (dev-only, aggregates only)

`npm run census` scans all session logs on the machine and prints **counts only** — never
event bodies, tool arguments, message text, session ids, or paths. That boundary is what makes
the tool safe to keep in a public repository while still reading real logs, and
`tests/session-census.test.ts` fails if a fixture's body text or directory name reaches
stdout. Point it elsewhere with `--root <dir>` or `DSH_SESSIONS_DIR`.

```bash
npm run census                       # both views, human-readable
npm run census -- --view ptc --json  # code-mode wrapped compress calls
npm run census -- --view tools       # call/result distribution and error rate
```

The `ptc` view answers a build decision that used to be answered by a throwaway script nobody
could re-run: among `run_code` blocks that call `tools.compress`, how many are compress-ONLY
(so the whole call/result pair can be hidden) versus mixed with sibling tools (hiding one would
delete the sibling call and make the model re-read the file). Measured on 75 sessions: 154
blocks, 74% exclusive, ~324K characters of call text reclaimable, and only 27 blocks whose
summary is a plain literal a stub could shrink — which is why the two-state shape (hide
exclusive, leave mixed alone) is the right one and an argument-patching mechanism is not.
A wrapped call reached through an alias (`const t = tools; t.compress(…)`) is deliberately not
matched: the census under-counts rather than guesses.

## Writing for readers

Assume the reader sees your PR title, description, and commit message for the first time — no internal jargon, no abbreviations. PR title = one sentence on what changed and what problem it fixes; PR description = problem → cause → fix → verification. Plain, however, never means lossy: keep the precise anchors (function names, parameter names, file paths) verbatim — they are the grep-able evidence. The one exception is `path:line`: a doc that describes current behavior cites the SYMBOL instead, because a line number survives neither a rename nor an insertion above it; line numbers belong in dated records — `docs/dsh-porting-analysis.md` and its siblings, where the number is evidence about the tree as it was that day. See AGENTS.md §4 (Plain-language writing).

## Commit convention

`main` only accepts **squash merges**: the commit landed on main IS the **PR title**, which must match one of the formats below. **Commits inside a PR are intentionally unconstrained** — the squash subject is what matters.

| Kind | Format | Use |
|---|---|---|
| Feature | `(feat) <summary>` | new functionality (e.g. `(feat) tier-2/3 block distillation — …`) |
| Fix | `(fix) <summary>` | bug fixes |
| Refactor | `(refactor) <summary>` | internal restructuring, no behavior change |
| Test | `(test) <summary>` | tests only |
| Chore | `(chore) <summary>` | tooling / process (CI, deps, scripts) |
| Docs | `docs: <summary>` | docs only (README / docs/ / AGENTS.md) |
| Release | `release vX.Y.Z` | the release commit (strictly per AGENTS.md §5) |

`<summary>` is a single informative sentence without a trailing period.

PR titles are enforced by CI (`.github/workflows/pr-lint.yml`, rule in `scripts/check-pr-title.mjs`); a PR whose title doesn't match cannot be merged.

## Opening a PR

1. Branch off `main` (`git switch -c <your-branch> main`).
2. Commit freely inside the branch.
3. Open the PR with a **title** following the convention above — it becomes the main-branch commit message.
4. CI must be green: `ci` (typecheck + test + build) and `pr-title` (title check) are required to merge. The `e2e` job (end-to-end host harness, `.github/workflows/e2e.yml`) also reports on every PR; it is not yet in main's branch protection — the maintainer can add it as a third required check.
5. Merging is **human-only**. Per AGENTS.md §5, an Agent must never merge any PR.

## `dist/` build artifacts (you never touch them)

`dist/` is committed so git-source installs work with zero build steps (AGENTS.md §5, issue #92) — but it is invisible to your workflow:

- PR branches never carry `dist/` and you never rebuild or commit it. Push freely — the CI dist check does not gate PRs.
- `dist/` has no automated refresh: the workflow that used to do it was removed when the fork switched to shipping `dist/` inside the release commit. After a merge that changes the build output, the maintainer rebuilds (`npm run build`) and pushes the fresh `dist/` straight to main with their admin credential. Your branch is never touched and you never commit `dist/`.
- Local `npm run build` is optional (typecheck and tests run off `src/`). Its output may show as a tracked modification of the `dist/` you inherited from main — just don't commit it (`git checkout -- dist` restores).
- Releases: the release commit carries the built `dist/`, so main and the npm version are already identical once it merges — `gh release create` can run immediately.

## Branch protection on main (enabled)

`main` is branch-protected:

- PRs must pass the `ci` and `pr-title` status checks;
- Force pushes and branch deletion are disabled;
- `enforce_admins` is **disabled** — the maintainer's admin credential may push directly, which is how the `dist/` refresh commit lands on main outside the PR flow;
- By convention ALL human changes land via PRs; no reviewer approval required (solo maintainer can't approve their own PR).

## Releasing

See AGENTS.md §5: `npm version` bump → sync version refs in docs → `npm run build` → `npm publish` → release PR (carrying the built `dist/`) → `gh release create` → Pages rebuilds automatically.

## Issue triage (labels → Roadmap project)

> The automation that used to sit here, `.github/workflows/issue-triage.yml`, was removed in the 0.2.28 publish commit — nothing syncs labels to the project any more, and the repository secret it needed (**GH_PROJECT_TOKEN**, a fine-grained PAT with Projects → Read and write) is unused. Triage is manual; the mapping below is the convention to apply by hand, and the reference `docs/upstream-tracker.md` points at.

- Label → Roadmap project #1 field: `priority: P0/P1/P2/backlog` → the Priority single-select; `upstream-pending` → a pointer in the Upstream text field.
- Upstream cross-checks are manual too. The previous fork's `watch-upstream` cron compared `acp-kernel/pull/<n>` links found in `docs/upstream-tracker.md` and issue bodies; there is no replacement, because the kernel is our own source now (AGENTS.md §4b) and there is no upstream to watch.
