import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RuntimeContext,
  RuntimeResult,
  RuntimeStep,
} from "../ports/runtime.js";
import type { CliProcessResult } from "./claude-code/spawn.js";
import * as spawnModule from "./claude-code/spawn.js";
import {
  cancelledResult,
  createStdoutLineReader,
  finalizeCliResult,
  runStreamingCli,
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

describe("runStreamingCli", () => {
  interface Evt {
    n: number;
  }

  function ctx(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
    return {
      intent: "do a thing",
      workspace: { path: "/tmp/beevibe-streaming-cli-test" },
      system_prompt_append: "",
      ...overrides,
    };
  }

  /** Minimal options; each test overrides only what it is about. */
  function opts(over: Partial<Parameters<typeof runStreamingCli<Evt>>[0]> = {}) {
    return {
      runtimeTag: "TestRuntime",
      command: "test-cli",
      args: ["--json"],
      cwd: "/tmp/beevibe-streaming-cli-test",
      context: ctx(),
      parseLine: (line: string): Evt | null =>
        line.trim() ? (JSON.parse(line) as Evt) : null,
      extractSteps: (e: Evt): RuntimeStep[] => [
        { kind: "agent", description: `step ${e.n}`, timestamp: "t" },
      ],
      buildResult: (events: Evt[]) => ({
        status: "completed" as const,
        output: events.map((e) => e.n).join(","),
      }),
      ...over,
    };
  }

  function mockRunCli(result: Partial<CliProcessResult>, stdout = ""): void {
    vi.spyOn(spawnModule, "runCliProcess").mockImplementation(async (options) => {
      const full = cliResult(result);
      if (full.pid !== null) {
        options.onSpawn?.({ pid: full.pid, process_group_id: full.process_group_id ?? full.pid });
      }
      if (stdout) options.onLog?.("stdout", stdout);
      return full;
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("collects parsed events and feeds them to buildResult", async () => {
    mockRunCli({}, '{"n":1}\n{"n":2}\n');
    const result = await runStreamingCli<Evt>(opts());
    expect(result.status).toBe("completed");
    expect(result.output).toBe("1,2");
  });

  it("flushes a trailing line with no newline before parsing", async () => {
    // The whole point of calling flush() before buildResult: a stream that
    // ends without "\n" must still yield its last event.
    mockRunCli({}, '{"n":1}\n{"n":2}');
    const result = await runStreamingCli<Evt>(opts());
    expect(result.output).toBe("1,2");
  });

  it("forwards each event's steps to context.onStep", async () => {
    mockRunCli({}, '{"n":1}\n{"n":2}\n');
    const steps: RuntimeStep[] = [];
    await runStreamingCli<Evt>(opts({ context: ctx({ onStep: (s) => steps.push(s) }) }));
    expect(steps.map((s) => s.description)).toEqual(["step 1", "step 2"]);
  });

  it("skips lines parseLine rejects", async () => {
    mockRunCli({}, 'not json\n{"n":7}\n');
    const result = await runStreamingCli<Evt>(
      opts({
        parseLine: (line: string): Evt | null => {
          try {
            return JSON.parse(line) as Evt;
          } catch {
            return null;
          }
        },
      }),
    );
    expect(result.output).toBe("7");
  });

  it("reports an aborted run as cancelled without calling buildResult", async () => {
    mockRunCli({ aborted: true }, '{"n":1}\n');
    const buildResult = vi.fn();
    const result = await runStreamingCli<Evt>(opts({ buildResult }));
    expect(result.status).toBe("cancelled");
    expect(result.output).toBe("Session cancelled.");
    expect(buildResult).not.toHaveBeenCalled();
  });

  it("runs cleanup after buildResult on the success path", async () => {
    mockRunCli({}, '{"n":1}\n');
    const order: string[] = [];
    await runStreamingCli<Evt>(
      opts({
        buildResult: (events: Evt[]) => {
          order.push("build");
          return { status: "completed" as const, output: String(events.length) };
        },
        cleanup: () => order.push("cleanup"),
      }),
    );
    expect(order).toEqual(["build", "cleanup"]);
  });

  it("runs cleanup on the abort path too", async () => {
    mockRunCli({ aborted: true });
    const cleanup = vi.fn();
    await runStreamingCli<Evt>(opts({ cleanup }));
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("merges process metadata and exit code into the parsed result", async () => {
    mockRunCli({ pid: 321, process_group_id: 321, exitCode: 0 }, '{"n":1}\n');
    const result = await runStreamingCli<Evt>(opts());
    expect(result.process_pid).toBe(321);
    expect(result.process_group_id).toBe(321);
    expect(result.exit_code).toBe(0);
  });

  it("surfaces the stderr tail when the parsed result failed", async () => {
    mockRunCli({ exitCode: 1, stderr: "boom" }, '{"n":1}\n');
    const result = await runStreamingCli<Evt>(
      opts({ buildResult: () => ({ status: "failed" as const, output: "nope" }) }),
    );
    expect(result.stderr).toBe("boom");
  });

  it("forwards spawn metadata to context.onSpawn", async () => {
    mockRunCli({ pid: 777, process_group_id: 777 });
    const onSpawn = vi.fn();
    await runStreamingCli<Evt>(opts({ context: ctx({ onSpawn }) }));
    expect(onSpawn).toHaveBeenCalledWith({ process_pid: 777, process_group_id: 777 });
  });

  it("warns once when the CLI's stdout was truncated", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRunCli({ truncated: true }, '{"n":1}\n');
    await runStreamingCli<Evt>(opts());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("TestRuntime");
  });

  it("passes command, args, cwd, env and stdin through to the subprocess", async () => {
    const spy = vi.spyOn(spawnModule, "runCliProcess").mockResolvedValue(cliResult());
    await runStreamingCli<Evt>(
      opts({ env: { FOO: "bar" }, stdin: "the intent" }),
    );
    expect(spy.mock.calls[0]?.[0]).toMatchObject({
      command: "test-cli",
      args: ["--json"],
      cwd: "/tmp/beevibe-streaming-cli-test",
      env: { FOO: "bar" },
      stdin: "the intent",
    });
  });
});
