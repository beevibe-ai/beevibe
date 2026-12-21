# Abstraction police — 2026-12-21

## Headline: the queue, not the duplication

**301 PRs are open. `main` is still at #291.** Every PR from #292 onward is
unmerged — roughly 290 of them, most opened by these scheduled routines.

Two things are blocking them, and neither is a code problem:

### 1. CI has been red on every PR since ~1 Nov 2026

`packages/core/src/adapters/openai/llm-provider.test.ts` and
`.../openai/embeddings.test.ts` make live OpenAI calls. The account has no
credits:

```
429 You have no credits remaining. Add credits to continue using the API
    at https://platform.openai.com/settings/organization/billing/
```

4 tests fail this way on every PR. `main` itself is green — its last run
predates the exhaustion. Bisected by CI date:

| PR | Unit + Integration Tests | Date |
| --- | --- | --- |
| #480 | success | 2026-10-28 |
| #490 | **failure** | 2026-11-04 |

So any new PR is red on arrival regardless of its contents. Per `CLAUDE.md`
these suites "fail loudly by design" when keys are missing — that design
turns a billing lapse into a permanent merge block.

### 2. Nothing has been reviewed

Every PR sampled has `reviews: 0` and `mergeable_state: blocked`. The older
ones (#184–#292) have additionally gone `dirty` — months of drift means
real merge conflicts now.

**The compounding effect:** because nothing merges, each run of this routine
re-scans the same `main` and re-finds the same duplication. ~99 of the 301
open PRs are refactor PRs, and they overlap heavily:

| Cluster | Open PRs that already fix it |
| --- | --- |
| CLI runtime adapters / turn loop | #574, #546, #529, #500, #493, #490, #468, #451, #412 |
| Route error → HTTP mapping | #575, #559, #542, #474, #468 |
| MCP tool error envelope | #558, #542, #505, #500, #420 |
| Web detail / load gate | #562, #560, #503, #493, #451, #443, #439 |

Prior runs already noticed: #571 is titled "the two clusters the open-PR
queue does not already cover" and #572 "the only new cluster left".

**Recommendation, in order:** top up the OpenAI billing (or gate those four
tests on key presence) → drain or close the queue → only then let this
routine keep opening PRs. Opening more right now adds to a pile nobody is
draining.

## Findings

Verified against `main` @ `81530cc`. A `jscpd` sweep (min 12 lines / 70
tokens, excluding tests and build output) reports only **5 exact clones,
0.14% of lines** — 4 of them intra-file. The substantial duplication is all
*near*-duplicate, which is why it needs reading rather than tooling.

### 1. "Save as capability" dialog — **fixed in #579**

The one cluster no open PR covered.

- `packages/web/app/(authed)/capabilities/runs/[id]/run-detail-client.tsx:819-952` (`SaveCapabilityModal`, 134 lines)
- `packages/web/app/(authed)/tasks/[id]/task-detail-client.tsx:593-704` (`SaveAsCapabilityModal`, 112 lines)

Same `name`/`goal`/`done` state machine, same `learnedSkills.create`
mutation, same success panel, same two-field form and `[a-z0-9-]{2,64}`
pattern. Differed only in copy, an optional "use the agent's summary"
shortcut, and **drifted Tailwind classes** — the task page kept the older
treatment (plain `border`, `focus:ring-2`, `green-600`), the run page the
newer (`border-border/40`, `focus:ring-1`, `emerald-600`). Neither had a
test.

Unified into `packages/web/components/save-capability-modal.tsx`,
parameterized by a `copy` bundle so each page keeps its own wording. 255
lines deleted / 52 added across the two pages; 6 new tests.

### 2–5. Already covered — no new PR opened

| # | Cluster | Evidence on `main` | Covered by |
| --- | --- | --- | --- |
| 2 | Three CLI runtimes share a byte-identical event-collection loop | `codex/runtime.ts` and `opencode/runtime.ts` differ only in three function names | **#574** |
| 3 | Per-router error handlers | `routes/escalation.ts:91` `handleEscalationError` and `routes/task.ts:118` `handleServiceError` are structurally identical (`instanceof` chain → status + code, then a 500 fallback); `routes/chat.ts:98` is a third variant; `routes/capabilities.ts:88,137` inlines it | **#575**, **#559** |
| 4 | MCP tool error envelopes | `tools/errors.ts` already exports `toolError`/`toolErrorFromThrown`, but **56 hand-rolled `isError: true` literals remain across 8 files** (`hierarchy.ts` alone has 28); only 3 files import the helper | **#558** |
| 5 | Web load/detail gates | `components/detail/detail-gate.tsx` exists; overview pages still hand-roll the three-branch gate | **#562**, **#560** |

Cluster 4 is the highest-impact one still unlanded: the shared abstraction
already exists and was simply never adopted, so it is pure mechanical
migration with a ready-made target.

### Not worth unifying

The other 4 `jscpd` hits are intra-file repetition inside one component
(`repo-runs.ts:76-89`/`113-123`, `hierarchy.ts:407-418`/`556-568`,
`eval-client.tsx:397-412`/`436-451`, `use-pan-zoom.ts:121-136`/`218-229`).
Each is a local pair a reader can see at once; extracting a helper for 12–16
lines inside a single file trades duplication for indirection. Leave them.
