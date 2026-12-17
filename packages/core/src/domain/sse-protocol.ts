/**
 * Wire type for the server-sent-events stream — the contract between the
 * api server that emits it (`packages/api/src/sse/manager.ts` publishes,
 * `routes/stream.ts` serializes onto the wire) and the web client that
 * consumes it (`packages/web/lib/sse.ts`, which maps each event name to
 * the React Query keys it invalidates).
 *
 * It was declared twice, once per package, because web has no way to
 * import from api. Both copies knew it: the api's `event` field pointed
 * at `web/lib/sse.ts:eventInvalidations` in a doc comment, and the web
 * copy opened with "Mirrors the api server's `BvEvent`". A cross-package
 * comment is the weakest form this coupling can take — it cannot fail a
 * typecheck when the shapes drift.
 *
 * Types only, no runtime values: safe anywhere core is importable.
 */

/**
 * One SSE frame. Serialized by `routes/stream.ts` and parsed back by
 * `lib/sse.ts`, so the two sides must agree field-for-field.
 */
export interface BvEvent {
  /** Dotted name like `task.updated`. See `web/lib/sse.ts:eventInvalidations`. */
  event: string;
  /** Row id of whatever changed. */
  id: string;
  /**
   * Inline payload for push-style events (e.g. `session.step` carries
   * kind/tool_name/content so the chat UI can render without a
   * round-trip). Cache-invalidation events (e.g. `task.updated`) omit
   * this and the client refetches by id.
   */
  data?: Record<string, unknown>;
}
