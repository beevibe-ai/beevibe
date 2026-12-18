# Near-duplicate abstraction sweep — 2026-12-18

Scanned `packages/{core,api,daemon,scheduler,sandbox,web}` (268 source
files, ~39k lines) with a sliding-window duplicate-block detector plus
targeted reads. The codebase has already been through several
deduplication passes (`runtime-common.ts`, `pg-helpers.ts`,
`routes/http-errors.ts`, `tools/errors.ts`, `views/agent-display.ts`),
so most of what is left is either **the last piece those abstractions
didn't claim** or **deliberate divergence** that should stay.

## Unified — PRs opened

| # | PR | Cluster | Scale |
| --- | --- | --- | --- |
| 1 | [#574](https://github.com/beevibe-ai/beevibe/pull/574) | CLI runtime event-collection loop | 3 copies, 36 → 15 lines |
| 2 | [#575](https://github.com/beevibe-ai/beevibe/pull/575) | Route catch blocks | 3 domain-error chains + 11 per-op 500s |
| 3 | [#577](https://github.com/beevibe-ai/beevibe/pull/577) | Web control tone classes | 46 class strings, 16 files |
| 4 | [#578](https://github.com/beevibe-ai/beevibe/pull/578) | Agent-display SQL fragments | 4 queries, ~40 SQL lines |

### 1. CLI runtime event collection — `packages/core/src/adapters/*/runtime.ts`

`claude-code`, `codex` and `opencode` each ran the same loop in
`execute`: declare an events array, build a `handleLine` that parses,
drops unparseable lines, pushes, and — only when `context.onStep` is
attached — fans the event through `extract*StepEvents`, then wrap it in
`createStdoutLineReader`. Only three function references differed.

→ `collectCliEvents(context, parseLine, extractSteps)` in
`runtime-common.ts`, where the rest of that file's shared helpers
already live.

### 2. Route catch blocks — `packages/api/src/routes/`

Two clusters.

`task.ts`, `escalation.ts`, `negotiation.ts` each hand-rolled an
`instanceof` chain followed by a log-and-500 tail **byte-identical to
`makeErrorHandler`'s body** — a third copy of what that factory exists
to remove. → `makeDomainErrorHandler(tag, mappings)`, rows as data.

`capabilities.ts`, `find-repo.ts`, `learned-skills.ts`, `repo-runs.ts`
have **11** catch blocks between them, all
`console.error("[<resource>/<op>]", err)` +
`res.status(500).json({ error: "<op>_failed" })`. →
`makeFailureHandler(resource)`.

### 3. Web control tones — `packages/web/`

No `<Button>` / `<Input>` component exists; the controls are plain
elements carrying a full Tailwind string. Layout is per-call-site, tone
was copy-pasted:

| fragment | copies |
| --- | --- |
| `bg-primary text-primary-foreground hover:opacity-90 transition-opacity cursor-pointer` | 16 |
| `border border-border hover:bg-secondary transition-colors cursor-pointer` | 15 |
| `rounded border border-border bg-background focus:outline-none focus:ring-1 focus:ring-ring` | 13 |
| `disabled:opacity-50 disabled:cursor-not-allowed` | 19 |

→ `lib/control-classes.ts`, composed with `cn`. Each of the 46
rewritten strings was checked by re-running the app's own
clsx + tailwind-merge and comparing class *sets*: 0 mismatches.

### 4. Agent-display SQL — `packages/api/src/views/`

`agent-display.ts` already owned the agent row type and mapper; the SQL
producing those columns stayed duplicated across `agents.ts`
(`LIST_SQL`, `DETAIL_SQL_AGENT`), `agent-network.ts` (`SELF_SQL`,
`PEERS_SQL`) and `mesh.ts` (`nodesSql`, order clause only). → four SQL
fragments beside the type they feed, each composed query verified
token-identical (or same-columns-reordered) against its original text.

---

## Found, not unified — ranked

### A. `err instanceof Error ? err.message : String(err)` — 38 sites

The single most-repeated expression in the repo, in every package, with
**two existing private extractions** of it already:
`web/lib/api/http.ts:46` (`describeError`) and
`api/src/tools/find-repo.ts:704`. PR #575 claims the four copies in the
files it already touches and adds `errorMessage` to
`routes/http-errors.ts`.

Why it's not swept: the remaining ~34 need a home importable by `core`,
`api`, `daemon`, `sandbox` and `web` — i.e. a new `@beevibe/core`
subpath export (the 27 existing ones are a curated surface) — and about
a third of the sites are daemon/sandbox **log formatting**, where
collapsing them changes operator-visible strings. Worth its own PR and
its own decision, not a mechanical sweep.

### B. Integer clamping — 3 private helpers + 5 inline copies

| Location | Shape |
| --- | --- |
| `api/src/views/memory-activity.ts:411` | `clampInt(v, min, max, fallback)` |
| `core/.../postgres/session-search-repo.ts:459` | `clamp(v, min, max)` |
| `web/lib/hooks/use-pan-zoom.ts:246` | `clamp(v, lo, hi)` (float) |
| `api/src/views/inbox.ts:123`, `memory.ts:55`, `promotions.ts:68` | inline `Math.min(Math.max(1, x ?? d), MAX)` |
| `api/src/routes/find-repo.ts:41`, `tools/find-repo.ts:321` | inline `Math.min(10, Math.max(1, Math.floor(r)))` |

**Deliberately left alone.** The three named helpers have *divergent*
out-of-range semantics — `memory-activity` returns a `fallback` below
min, `session-search-repo` returns `min`, and the inline view copies do
no `Number.isFinite` check at all. Unifying them is a behavior change
dressed as a refactor; it needs someone to pick the semantics first.
The three *view* copies (identical to each other) are a safe
sub-cluster if you want a small win.

### C. Web JSX clusters — 5 pairs

Not covered by PR #577, which only touched class strings.

1. **Share-link + copy row** — `components/user-widget.tsx:178-195` vs
   `app/(authed)/rooms/[id]/room-detail-client.tsx:339-356`. ~18 lines
   of identical JSX; only the caption text differs. → `<CopyLinkBox
   label link />`. The cleanest of the five.
2. **Expandable markdown ("Show more")** —
   `components/agents/core-block-card.tsx:440` vs
   `components/tasks/task-detail-panel.tsx:246`.
3. **"Save as capability" form** —
   `app/(authed)/tasks/[id]/task-detail-client.tsx:644` vs
   `app/(authed)/capabilities/runs/[id]/run-detail-client.tsx:878`.
4. **Detail-panel loading/error gate** —
   `components/agents/agent-detail-panel.tsx:64` vs
   `components/tasks/task-detail-panel.tsx:76`. Note
   `components/detail/detail-gate.tsx` already exists and these two
   don't use it — likely just needs adopting rather than a new
   abstraction.
5. **Auth form body** — `app/sign-up/sign-up-client.tsx:130-160` vs
   `app/sign-in/sign-in-client.tsx:151-200`.

### D. MCP tool / route duplication — 4 small pairs

- `proposals` JSON-schema block: `tools/mesh.ts:371` vs
  `tools/hierarchy.ts:953` (~10 lines, identical).
- `const agent = await services.agentRepo.findById(ctx.agentId); if
  (!agent) return { content: { error: "agent_not_found", … } }` —
  `tools/use-repo.ts:154` and `tools/find-repo.ts:324`.
- `findTopLevelForOwner` + 404 `no_agent` — `routes/capabilities.ts:110`
  vs `routes/find-repo.ts:43`.
- Services-dependency interface overlap: `tools/assemble.ts:34` vs
  `routes/mcp.ts:49` (6 identical fields; `mcp.ts`'s is plausibly
  derivable from `assemble.ts`'s).

### E. LLM provider constructors — 2 sites

`adapters/anthropic/llm-provider.ts:41-50` and
`adapters/openai/llm-provider.ts:31-40` share the same
api-key-or-env-or-throw + `timeout` + `defaultModel` preamble, down to
the `30_000` default. ~8 lines × 2 — real but small; a
`resolveApiKey(label, envVar, override)` helper is about all it earns.

---

## Checked and correctly *not* duplicates

Leave these be; each has a documented reason, and a future sweep will
flag them again.

| Thing | Why it stays |
| --- | --- |
| The three `stream-json.ts` parsers | Genuinely different event schemas. `runtime-common.ts` already extracted everything that wasn't. |
| `claude-code`'s private `describeToolInput` | A documented superset of `runtime-common`'s (extra `name`/`persona` and single-key branches). |
| `routes/chat.ts`'s own error handler | Deliberately returns a generic message + `request_id` instead of reflecting `err.message`. Not a drifted copy. |
| `agents.ts:DETAIL_SQL_AGENT`'s correlated subqueries | Single-row fetch; correlated subqueries beat grouping both tables. PR #578 makes this explicit rather than unifying it. |
| `app/error.tsx`, `app/not-found.tsx` primary buttons | `active:scale-[0.98] transition-all` — a different interaction recipe. |
| Postgres repos' `findById` / `update` | Already unified via `pg-helpers.ts`; 13 of 15 repos use it. |

---

## Two CI notes

1. **DCO.** `.github/workflows/dco.yml` requires a `Signed-off-by:`
   trailer on every commit. All four PRs were pushed without it and
   fail "Sign-off check". The fix is one command per branch:
   `git rebase --signoff origin/main && git push --force-with-lease`.
2. **OpenAI credits.** "Unit + Integration Tests" fails on all four
   PRs with `429 You have no credits remaining` from
   `adapters/openai/{llm-provider,embeddings}.test.ts`. That is the
   CI account's billing, not these changes — it will fail every PR on
   this repo until credits are added. "Build, Typecheck, Lint" is green
   on the three PRs that have finished it.
