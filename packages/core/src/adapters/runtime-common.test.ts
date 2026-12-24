import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliProcessOptions, CliProcessResult } from "./claude-code/spawn.js";
import * as spawnModule from "./claude-code/spawn.js";
import type { RuntimeContext, RuntimeResult, RuntimeStep } from "../ports/runtime.js";
import {
  cancelledResult,
  createStdoutLineReader,
  finalizeCliResult,
  runCliSession,
  warnIfTruncated,
} from "./runtime-common.js";

function cliResult(overrides: Partial<CliProcessResult> = {}): CliProcessResult {
  return {
    stdout: "",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    aborted: false,
    pid: 4242,
    process_group_id: 4242,
    truncated: false,
    ...overrides,
  };
}

describe("createStdoutLineReader", () => {
  it("emits one call per complete line", () => {
    const lines: string[] = [];
    const reader = createStdoutLineReader((l) => lines.push(l));
    reader.onLog("stdout", "a\nb\nc\n");
    expect(lines).toEqual(["a", "b", "c"]);
  });

  it("reassembles a line split across chunks", () => {
    const lines: string[] = [];
    const reader = createStdoutLineReader((l) => lines.push(l));
    reader.onLog("stdout", '{"ty');
    reader.onLog("stdout", 'pe":"x"}');
    // Nothing emitted until the newline arrives.
    expect(lines).toEqual([]);
    reader.onLog("stdout", "\n");
    expect(lines).toEqual(['{"type":"x"}']);
  });

  it("emits several lines arriving in a single chunk", () => {
    const lines: string[] = [];
    const reader = createStdoutLineReader((l) => lines.push(l));
    reader.onLog("stdout", "one\ntwo\nthr");
    expect(lines).toEqual(["one", "two"]);
    reader.flush();
    expect(lines).toEqual(["one", "two", "thr"]);
  });

  it("ignores stderr chunks", () => {
    const lines: string[] = [];
    const reader = createStdoutLineReader((l) => lines.push(l));
    reader.onLog("stderr", "warning: noise\n");
    reader.flush();
    expect(lines).toEqual([]);
  });

  it("flush is a no-op when the stream ended on a newline", () => {
    const lines: string[] = [];
    const reader = createStdoutLineReader((l) => lines.push(l));
    reader.onLog("stdout", "done\n");
    reader.flush();
    reader.flush();
    expect(lines).toEqual(["done"]);
  });

  it("preserves empty lines between records", () => {
    const lines: string[] = [];
    const reader = createStdoutLineReader((l) => lines.push(l));
    reader.onLog("stdout", "a\n\nb\n");
    expect(lines).toEqual(["a", "", "b"]);
  });
});

describe("warnIfTruncated", () => {
  afterEach(() => vi.restoreAllMocks());

  it("warns with the runtime tag when stdout was capped", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnIfTruncated("CodexRuntime", cliResult({ truncated: true }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("[CodexRuntime]");
  });

  it("stays quiet when the stream was complete", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnIfTruncated("CodexRuntime", cliResult({ truncated: false }));
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("cancelledResult", () => {
  it("reports cancelled — distinct from a failure — with process metadata", () => {
    expect(cancelledResult(cliResult({ aborted: true }))).toEqual({
      status: "cancelled",
      output: "Session cancelled.",
      process_pid: 4242,
      process_group_id: 4242,
    });
  });

  it("maps a null pid (spawn failure) to undefined", () => {
    const result = cancelledResult(cliResult({ pid: null, process_group_id: null }));
    expect(result.process_pid).toBeUndefined();
    expect(result.process_group_id).toBeUndefined();
  });
});

describe("finalizeCliResult", () => {
  const parsed: RuntimeResult = { status: "completed", output: "hi" };

  it("merges process metadata onto the parsed result", () => {
    expect(finalizeCliResult(parsed, cliResult({ exitCode: 0 }))).toEqual({
      status: "completed",
      output: "hi",
      process_pid: 4242,
      process_group_id: 4242,
      exit_code: 0,
    });
  });

  it("omits stderr when the run succeeded", () => {
    const out = finalizeCliResult(parsed, cliResult({ stderr: "chatty but fine" }));
    expect(out.stderr).toBeUndefined();
  });

  it("surfaces the stderr tail on failure", () => {
    const failed: RuntimeResult = { status: "failed", output: "" };
    const out = finalizeCliResult(failed, cliResult({ stderr: "boom", exitCode: 1 }));
    expect(out.stderr).toBe("boom");
    expect(out.exit_code).toBe(1);
  });

  it("tail-slices stderr to 4KB, keeping the end where the error is", () => {
    const failed: RuntimeResult = { status: "failed", output: "" };
    const stderr = "x".repeat(5000) + "FINAL_ERROR";
    const out = finalizeCliResult(failed, cliResult({ stderr, exitCode: 1 }));
    expect(out.stderr).toHaveLength(4096);
    expect(out.stderr!.endsWith("FINAL_ERROR")).toBe(true);
  });

  it("omits stderr on failure when the CLI wrote nothing", () => {
    const failed: RuntimeResult = { status: "failed", output: "" };
    expect(finalizeCliResult(failed, cliResult({ stderr: "", exitCode: 1 })).stderr).toBeUndefined();
  });
});

/**
 * `runCliSession` is the execute() skeleton all three CLI runtimes share.
 * The per-adapter wiring (argv, env scrubbing, event schema) is covered by
 * each adapter's own runtime.test.ts; these cases pin the skeleton itself —
 * stream → events → steps, the abort short-circuit, and cleanup ordering —
 * against a trivial line-per-number "event" schema.
 */
describe("runCliSession", () => {
  afterEach(() => vi.restoreAllMocks());

  interface NumEvent {
    n: number;
  }

  function context(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
    return {
      workspace: { id: "ws", path: "/tmp/ws" },
      intent: "do the thing",
      system_prompt_append: "",
      ...overrides,
    } as RuntimeContext;
  }

  function spec(overrides: Partial<Parameters<typeof runCliSession<NumEvent>>[1]> = {}) {
    return {
      runtimeTag: "TestRuntime",
      command: "fake-cli",
      args: ["--go"],
      cwd: "/tmp/ws",
      env: { PATH: "/usr/bin" },
      parseLine: (line: string): NumEvent | null =>
        /^\d+$/.test(line.trim()) ? { n: Number(line.trim()) } : null,
      extractSteps: (e: NumEvent): RuntimeStep[] => [
        { kind: "agent", description: `step ${e.n}`, timestamp: "T" },
      ],
      buildResult: (events: NumEvent[], exitCode: number | null) => ({
        status: exitCode === 0 ? ("completed" as const) : ("failed" as const),
        output: events.map((e) => e.n).join(","),
      }),
      ...overrides,
    };
  }

  function mockCli(result: Partial<CliProcessResult> = {}): {
    options: () => CliProcessOptions;
  } {
    let captured: CliProcessOptions | undefined;
    const full = cliResult(result);
    vi.spyOn(spawnModule, "runCliProcess").mockImplementation(async (options) => {
      captured = options;
      if (full.pid !== null) {
        options.onSpawn?.({ pid: full.pid, process_group_id: full.pid });
      }
      if (full.stdout) options.onLog?.("stdout", full.stdout);
      return full;
    });
    return { options: () => captured! };
  }

  it("forwards command, args, cwd, env and stdin to the spawner", async () => {
    const cli = mockCli();
    await runCliSession(context(), spec({ stdin: "piped prompt" }));
    expect(cli.options()).toMatchObject({
      command: "fake-cli",
      args: ["--go"],
      cwd: "/tmp/ws",
      env: { PATH: "/usr/bin" },
      stdin: "piped prompt",
    });
  });

  it("collects parsed events in order and skips unparseable lines", async () => {
    mockCli({ stdout: "1\nnot an event\n2\n3\n" });
    const result = await runCliSession(context(), spec());
    expect(result.output).toBe("1,2,3");
    expect(result.status).toBe("completed");
  });

  it("emits a step per event while streaming", async () => {
    mockCli({ stdout: "7\n8\n" });
    const steps: RuntimeStep[] = [];
    await runCliSession(context({ onStep: (s) => steps.push(s) }), spec());
    expect(steps.map((s) => s.description)).toEqual(["step 7", "step 8"]);
  });

  it("parses a final line that arrived without a trailing newline", async () => {
    mockCli({ stdout: "1\n2" });
    expect((await runCliSession(context(), spec())).output).toBe("1,2");
  });

  it("forwards the spawn callback as process metadata", async () => {
    mockCli();
    const spawned: Array<{ process_pid: number }> = [];
    await runCliSession(context({ onSpawn: (m) => spawned.push(m) }), spec());
    expect(spawned).toEqual([{ process_pid: 4242, process_group_id: 4242 }]);
  });

  it("merges process metadata and exit code into the built result", async () => {
    mockCli({ stdout: "5\n", exitCode: 2, stderr: "boom" });
    const result = await runCliSession(context(), spec());
    expect(result).toMatchObject({
      status: "failed",
      output: "5",
      exit_code: 2,
      process_pid: 4242,
      stderr: "boom",
    });
  });

  it("short-circuits an abort to cancelled without building a result", async () => {
    mockCli({ stdout: "1\n", aborted: true });
    const buildResult = vi.fn();
    const result = await runCliSession(context(), spec({ buildResult }));
    expect(result.status).toBe("cancelled");
    expect(buildResult).not.toHaveBeenCalled();
  });

  it("warns once when the CLI's stdout hit the capture cap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockCli({ stdout: "1\n", truncated: true });
    await runCliSession(context(), spec());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("[TestRuntime]");
  });

  it("runs cleanup after the result is built", async () => {
    mockCli({ stdout: "1\n" });
    const order: string[] = [];
    await runCliSession(
      context(),
      spec({
        buildResult: (events) => {
          order.push("build");
          return { status: "completed" as const, output: String(events.length) };
        },
        cleanup: () => order.push("cleanup"),
      }),
    );
    expect(order).toEqual(["build", "cleanup"]);
  });

  it("runs cleanup on the abort path too", async () => {
    mockCli({ aborted: true });
    const cleanup = vi.fn();
    await runCliSession(context(), spec({ cleanup }));
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("runs cleanup when the spawner throws, and rethrows", async () => {
    vi.spyOn(spawnModule, "runCliProcess").mockRejectedValue(new Error("spawn blew up"));
    const cleanup = vi.fn();
    await expect(runCliSession(context(), spec({ cleanup }))).rejects.toThrow("spawn blew up");
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("skips step extraction entirely when the caller wants no steps", async () => {
    mockCli({ stdout: "1\n2\n" });
    const extractSteps = vi.fn(() => []);
    await runCliSession(context(), spec({ extractSteps }));
    expect(extractSteps).not.toHaveBeenCalled();
  });
});
