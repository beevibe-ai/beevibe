# Abstraction police — 2026-12-28

**No PR was opened this run.** Every near-duplicate cluster worth unifying is
already sitting in an open PR, and none of them can merge: CI's test job has
been failing on every branch since August because the OpenAI key it uses has
no credits left. The bottleneck is the merge queue, not discovery.

---

## 1. The blocker

`beevibe-ai/beevibe` has **100 open PRs**, the oldest from 2026-11-09 — seven
weeks. **38** of them are "unify near-duplicate abstractions" PRs from this
routine. All are `mergeable: true` (no conflicts) but `mergeable_state:
blocked`, with **0 reviews** each.

What blocks them is the required **"Unit + Integration Tests"** check:

```
Error: 429 You have no credits remaining. Add credits to continue using
the API at https://platform.openai.com/settings/organization/billing/.
  code: 'credit_balance_exhausted', type: 'insufficient_quota'
```

It fails in `packages/core/src/adapters/openai/{llm-provider,embeddings}.test.ts`
— the suites CLAUDE.md documents as making live provider calls. Four tests,
two files. Confirmed identical on PR #587 (Dec 23), #592 (Dec 25) and #593
(today).

The green check on `main` is from **2026-08-10**. Every CI run in the last 30
(Dec 24–28) is `failure` or `cancelled`. `Build, Typecheck, Lint` passes
throughout — only the provider-backed test job is red.

**Secondary blocker:** a required "Sign-off check" rejects commits with no
`Signed-off-by` trailer. It is failing on PR #594 and on branch
`claude/clever-fermat-37pfdu-route-error-mapping`.

### What would unblock it

1. **Add credits** to the OpenAI account behind the CI `OPENAI_API_KEY` secret.
   That is the fix that matches the current design — `.github/workflows/ci.yml`
   states the keys "gate the live embedding + LLM integration tests (no
   `describe.skipIf` — missing keys fail the suite loudly, per design)".
   Only the OpenAI suites are failing; the Anthropic one passes, so only that
   one account is out of credits.
2. **Or** decide CI should stop calling live providers. PR **#580** already
   supplies mocked `*.unit.test.ts` coverage for all three adapters, but it
   leaves the live-calling tests in place (it deletes 10 lines and adds none to
   `openai/llm-provider.test.ts`), so **#580 alone does not unblock CI** —
   the live tests would still need deleting or gating. That reverses a
   documented policy, so it is your call, not a mechanical fix.
3. Add the `Signed-off-by` trailer to the branches failing the DCO check.
4. Then review the refactor queue oldest-first and close the duplicates.

---

## 2. Duplication scan — every cluster is already claimed

A fresh sweep (normalized 7-line sliding-window hash across all `.ts`/`.tsx`
in `packages/`, plus a repeated-symbol-name pass) found four clusters worth
unifying. I implemented all four, verified them green, then found each was
already in flight and reverted the work rather than add a 101st PR.

| Cluster | What is duplicated | Already in |
| --- | --- | --- |
| **CLI runtime `execute()` skeleton** | `claude-code` / `codex` / `opencode` runtimes each hand-roll the same spawn → buffer NDJSON lines → relay steps → flush → truncation warn → abort check → finalize sequence (~35 lines × 3) | **15 PRs**: #498 #500 #502 #512 #514 #522 #526 #529 #535 #541 #546 #566 #574 #587 #590 |
| **"Save as capability" modal** | `tasks/[id]/task-detail-client.tsx` and `capabilities/runs/[id]/run-detail-client.tsx` each carry a ~115-line copy, ~90% identical | **5 PRs**: #502 #512 #524 #579 #592 |
| **Runtimes-panel + work-product wire types** | `RuntimePanelEntry` / `DaemonPanelEntry` / `RuntimesListResponse` declared 4× and `WorkProductDetail` 2×, with drifted nullability (server sends `cli_version: string \| null`, web declared `cli_version?: string`) | **2 PRs**: #524 #526 |
| **MCP tool input coercion** | ~30 hand-rolled `typeof input.x === "string" ? … : ""` narrowings across 9 tool modules, with inconsistent trim-then-test order | **#592** (`tools/input-args.ts`) |

Lower-priority clusters, also already claimed:

| Cluster | Already in |
| --- | --- |
| `err instanceof Error ? err.message : String(err)` — ~40 inline copies plus two private `errMsg` helpers | #500, #590 (`core/src/errors.ts`) |
| MCP tool error envelope (`{ content: { error }, isError: true }` written inline) | 10 PRs incl. #542, #558, #592 |
| `StatusDot` declared 3× with divergent props | #563, #582 |
| Per-page loading skeletons | #502, #560 |
| `rowToWorkProduct` in both `views/tasks.ts` and `postgres/work-product-repo.ts` | #555 |

Two earlier runs had already hit this wall and said so in their titles — #571
("the two clusters the open-PR queue does not already cover", Dec 16) and #572
("the only new cluster left", Dec 17). Runs after those still produced
overlapping work, because a closed loop needs merges to make progress visible.

---

## 3. Genuinely unclaimed (small)

Nothing structural. The only unclaimed hits are cosmetic and not worth a PR
against this backlog:

- `truncate(s, n)` in `packages/web/components/toast/memory-toast-host.tsx:55`
  duplicates the exported `truncate` in `@beevibe/core` (`domain/format.ts:70`).
- `repoName(url)` is defined identically in
  `packages/web/app/(authed)/capabilities/capabilities-client.tsx:64` and
  `.../capabilities/run-card.tsx:7` — belongs in `lib/capabilities.ts`, which
  already exists for exactly this.
- `d.device_name ?? d.external_id` appears 4× in web, but `device_name` is
  `TEXT NOT NULL` (migration `1779100000000`) and typed `string`, so the
  fallback is unreachable.

---

## 4. Recommendation

Pause this routine until the queue drains. It is currently re-deriving the
same four clusters every run and converting them into PRs that cannot merge,
which adds review load instead of removing duplication. Restart it once CI is
green and the backlog is under control.
