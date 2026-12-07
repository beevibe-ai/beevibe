/**
 * The "immediate tick, then every N ms, stop cleanly" timer lifecycle, once.
 *
 * Two long-running services own a poll loop and had written the same loop out
 * by hand: `DaemonOrphanReaper` (core) and `TaskExecutionWorker` (scheduler).
 * Their `start()` bodies were byte-identical and their `stop()` bodies
 * differed only in the worker's extra in-flight cleanup — same re-entry
 * guard, same awaited first tick, same `setInterval` wrapping the tick in
 * `.catch(onError)`, same null-out on clear.
 *
 * Both loops are process-lifetime infrastructure: the reaper is what notices
 * a dead CLI, and the worker is what claims tasks at all. A fix to one copy
 * that missed the other — awaiting an in-flight tick before resolving
 * `stop()`, backing off after a failing tick — would leave one of the two
 * silently on the old behavior, in a different package, with the DB-gated
 * test suites least likely to catch it.
 *
 * Deliberately not folded in here:
 *
 *   - The daemon's `Claimer` runs this shape twice (poll + heartbeat) but
 *     drives four timers with WebSocket reconnect/ping backoff interleaved,
 *     and its `start()` is synchronous. It would have to change behavior to
 *     fit, which is a different change from this one.
 *   - Backoff, jitter and drain-on-stop. Neither caller has them today;
 *     adding them here would be new behavior wearing a refactor's clothes.
 */
export interface PollLoopConfig {
  /**
   * One cycle. Awaited bare on the first call — a throwing first tick
   * rejects `start()`, which is what both callers relied on — and routed
   * through `onError` on every tick after that.
   */
  tick: () => Promise<unknown>;
  intervalMs: number;
  onError: (err: Error) => void;
}

export class PollLoop {
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly config: PollLoopConfig) {}

  /**
   * True from the moment `start()` begins — before the first tick is
   * awaited, so a tick that guards on this sees `true` on the first pass.
   */
  get isRunning(): boolean {
    return this.running;
  }

  /** Re-entrant calls are a no-op, so a double `start()` runs one timer. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.config.tick();
    this.timer = setInterval(() => {
      void Promise.resolve(this.config.tick()).catch(this.config.onError);
    }, this.config.intervalMs);
  }

  /**
   * Clears the timer and flips `isRunning` false. Returns without waiting
   * for a tick already in progress — callers needing a drain do it
   * themselves, as both did before.
   */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
