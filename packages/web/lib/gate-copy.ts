/**
 * Canonical wording for the two states every page's load gate renders: "the
 * API isn't configured" and "the fetch failed".
 *
 * `DetailGate` exists because seven detail pages each worded these their own
 * way; its docstring records what that cost — the same condition variously
 * said "run the API server", "run the api server" and "run the MCP server",
 * three names for one process. The overview pages kept their hand-rolled
 * ladders, so they kept the drift: at the time this module was added, seven
 * of them said "run the MCP server", one said "run the api server" and one
 * "run the API server", and the fetch-failure hint was split between "Check
 * that the MCP server is reachable", "Check that the api server is
 * reachable" and nothing at all.
 *
 * Both gates read the strings from here, so a page can't word them a tenth
 * way. Pure string builders — no React, no imports — so either gate can use
 * them without a cycle.
 */

/** Title for the `!isApiConfigured` branch. */
export const NOT_CONFIGURED_TITLE = "API not configured";

/**
 * How to fix an unconfigured API. `what` completes "…to load ___" and reads
 * best as a noun phrase: "tasks", "the dashboard", "this agent".
 */
export function notConfiguredDescription(what: string): string {
  return `Set NEXT_PUBLIC_BV_API_URL and run the API server to load ${what}.`;
}

/** Title for the fetch-failed branch. `noun` is lowercase: "tasks", "memory". */
export function loadErrorTitle(noun: string): string {
  return `Couldn't load ${noun}`;
}

/**
 * Where to look when a fetch failed. The api and the MCP server are the same
 * process, so this names it once rather than guessing which half broke.
 */
export const LOAD_ERROR_HINT = "Check the API server logs.";
