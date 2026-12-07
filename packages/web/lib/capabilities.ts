/**
 * Shared helpers for the capability-network surfaces (chat repo_cards,
 * /capabilities trending + search rows, /capabilities/runs playground,
 * /tasks save-as-capability flow).
 *
 * Lives in /lib because all of capabilities-client, chat-client,
 * run-detail-client, and task-detail-client import these — keeping
 * one copy avoids the drift bugs we kept hitting when each surface
 * had its own slightly-different `defaultTryGoal` / `formatStars`.
 */

/** Stars formatter: 1234 → "1.2k", 18500 → "19k". */
export function formatStars(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 64);
}

/**
 * Strip leading emoji and gemoji shortcodes (`:books:`) from a repo
 * description before showing it in a UI row. Trending JSON sometimes
 * ships emoji-decorated descriptions ("🤖 Your AI assistant"); we
 * drop the leader so rows align on text.
 */
export function cleanRepoDescription(desc: string | null | undefined): string | undefined {
  if (!desc) return undefined;
  const out = desc
    .replace(/^[\s\p{Extended_Pictographic}]+/u, "")
    .replace(/^:[a-z_]+:\s*/i, "")
    .trim();
  return out || undefined;
}

/**
 * Build the default `use_repo` goal for a one-click Try. The chat
 * repo_card variant has no `goal_pattern`; the /capabilities search
 * variant uses the learned-skill's curated pattern when present.
 */
export function defaultTryGoal(opts: {
  owner: string;
  name: string;
  description?: string | null;
  goal_pattern?: string;
}): string {
  const head = `Show me what ${opts.owner}/${opts.name} does and how to use it.`;
  if (opts.goal_pattern) return `${head} Match: ${opts.goal_pattern}`;
  const desc = opts.description?.trim();
  if (!desc) return head;
  const trimmed = desc.length > 160 ? desc.slice(0, 157) + "…" : desc;
  return `${head} Context: ${trimmed}`;
}

/**
 * The `owner`, repo `name` and `owner/name` slug of a repo URL, parsed once.
 *
 * Every capability surface stores repos as a full
 * `https://github.com/<owner>/<name>` URL but renders a shortened label, and
 * each one used to strip the prefix and split by hand. Three copies of that
 * two-line parse had already drifted into disagreement: `capabilities-client`
 * and `run-card` both called their helper `repoName` while returning
 * different things — the bare repo (`pdfplumber`) in one and the full slug
 * (`jsvine/pdfplumber`) in the other — and `CandidateRow` re-ran the same
 * `replace().split()` a third time just to recover the owner.
 *
 * Returning all three fields from one parse lets each call site name the part
 * it actually wants, so "which label does `repoName` mean here?" stops being
 * a question you answer by reading the file.
 *
 * Shape-tolerant on purpose: these URLs arrive from trending JSON and from
 * model-authored `find_repo` output, so a value missing the prefix or the
 * second segment still has to render something rather than throw. A URL with
 * no repo segment (`https://github.com/jsvine`) reports that owner as the
 * `name` too, which is what the previous `parts[1] ?? parts[0]` did.
 */
export interface RepoUrlParts {
  owner: string;
  name: string;
  /** `owner/name` — the two-segment label, not a canonical URL. */
  slug: string;
}

export function parseRepoUrl(url: string): RepoUrlParts {
  const parts = url.replace("https://github.com/", "").split("/");
  // `String.split` always yields at least one element, so `parts[0]` is only
  // ever `undefined` to the type checker — never at runtime.
  const owner = parts[0] ?? "";
  return { owner, name: parts[1] ?? owner, slug: parts.slice(0, 2).join("/") };
}
