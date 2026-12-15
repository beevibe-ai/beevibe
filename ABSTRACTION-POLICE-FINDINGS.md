# Abstraction police — findings, 2026-12-15

**Short version: I did not open a PR this run.** The scan found essentially no
unclaimed near-duplicate abstractions left, and the pipeline that would carry a
PR is broken. Both are evidenced below.

---

## 1. Blocking issue: CI has been red for six weeks (OpenAI credits)

This is the thing worth fixing, and it blocks everything else.

| | |
| --- | --- |
| Last green CI run | **2026-10-30** |
| Every run since | **2026-11-02 → today: 89 consecutive failures, 0 successes** |
| Root cause | OpenAI API key used by CI has **no credits** |
| Error | `429 You have no credits remaining` / `credit_balance_exhausted` / `insufficient_quota` |

Four tests make **live OpenAI calls** and fail on billing, not on code:

- `packages/core/src/adapters/openai/embeddings.test.ts` (2 tests)
- `packages/core/src/adapters/openai/llm-provider.test.ts` (2 tests)

Everything else is green: **891 tests pass, 4 fail**, and `Build, Typecheck, Lint`
succeeds on every PR. The failure is identical on branches from every routine
(verified on `clever-fermat` and `busy-fermat` branches), so it is not caused by
any PR's content.

`main` still displays a green check only because **it has not been re-run since
2026-08-10**. It would fail today for the same reason.

**Consequence:** all **290** open PRs sit at `mergeable_state = blocked` with
**zero reviews**. Nothing can land until this is fixed.

**Two fixes, either works:**
1. Add credits to the OpenAI account CI uses.
2. Better: gate those four live-provider tests behind a key/credit check so CI
   stops depending on a billing balance. `CLAUDE.md` already documents that
   "the adapter tests make live provider calls" and that there is deliberately
   no `describe.skipIf` — that design decision is what turned an expired card
   into a six-week outage of the whole merge pipeline.

## 2. The PR backlog is saturated and self-overlapping

| Branch prefix (routine) | Open PRs |
| --- | --- |
| `claude/busy-fermat-*` (test coverage) | 92 |
| `claude/clever-fermat-*` (**this routine**) | 87 |
| `claude/intelligent-fermat-*` | 47 |
| `claude/amazing-fermi-*` (dead code) | 47 |
| human / other | 17 |
| **total open** | **290** |

This routine's 87 open PRs go back to **2026-08-06**. None has been reviewed.

They also **overlap each other heavily**. Among just 25 of them, counting how
many separately edit the same file:

| File | PRs editing it |
| --- | --- |
| `packages/core/src/adapters/runtime-common.ts` | 12 |
| `packages/core/src/adapters/{claude-code,codex,opencode}/runtime.ts` | 12 each |
| `packages/web/components/tasks/task-detail-panel.tsx` | 10 |
| `packages/web/components/detail/detail-gate.tsx` | 8 |
| `packages/api/src/tools/{mesh,hierarchy}.ts` | 7 each |

Twelve different PRs are twelve separate attempts at the *same* CLI-runtime
unification. They are mutually exclusive — the first to merge conflicts the
other eleven. Later runs were already working around earlier ones; several PR
bodies say they scoped themselves to "areas the open refactor PRs don't already
touch."

## 3. The scan itself: no unclaimed duplicates left

A monorepo sweep (268 source files, ~39k lines) for exported symbols declared in
more than one file returned, after discarding framework conventions:

| Candidate | Verdict |
| --- | --- |
| `metadata` (27 files), `dynamic` (8) | **Not duplication** — required per-page Next.js exports |
| `bootstrap` in `api/` and `scheduler/` | **Not duplication** — distinct composition roots |
| `TERMINAL_TASK_STATUSES` in `core/src/domain/task.ts` + `web/lib/task-status.ts` | Genuine duplicate — **already claimed by five open PRs** |

That last one was the only real find, and it is already unified in **#341, #358,
#371, #404** and relatedly **#556**. An eighty-eighth PR would be the sixth
attempt at the same three-element constant.

This matches what the open PRs report about themselves: "literal copy-paste is
gone from this tree", "jscpd reports 0.03% on the backend at a 10-line
threshold", "a structural scan finds no 14-line clone anywhere under
`packages/*/src`". The earlier sweeps (#257–#283) took the real duplication;
`runtime-common.ts`, `pg-helpers.ts`, `routes/http-errors.ts`, `tools/errors.ts`,
`views/format.ts` and `detail-gate.tsx` are all prior extractions that landed.

## Recommendation

1. **Fix CI** (§1) — nothing merges until then, and it is a one-line gate or a
   billing top-up.
2. **Drain or close the backlog** before generating more. 290 open PRs with zero
   reviews is not a queue, and the 12-way overlap means most of them can never
   merge as-is.
3. **Retire or re-scope this routine.** It is finding nothing new, because
   there is nothing left to find — by its own repeated measurement. Running it
   daily now produces conflicting duplicates of already-open work.

---

### What I could not run

`npx jscpd` (token-level clone detection) was **blocked by auto mode** this run,
so §3's measurement uses built-in text tooling rather than a clone detector. The
conclusion is corroborated by the jscpd figures recorded in earlier PR bodies,
but if you want a fresh token-level number, that command needs approval.
