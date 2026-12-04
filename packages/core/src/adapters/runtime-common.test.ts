import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliProcessOptions, CliProcessResult } from "./claude-code/spawn.js";
import * as spawnModule from "./claude-code/spawn.js";
import type { RuntimeContext, RuntimeResult, RuntimeStep } from "../ports/runtime.js";
import {
  buildCliEnv,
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

function runtimeContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  return {
    intent: "do the thing",
    system_prompt_append: "",
    workspace: { path: "/tmp/ws" },
    ...overrides,
  } as RuntimeContext;
}

describe("buildCliEnv", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("inherits the parent env", () => {
    process.env.BV_TEST_INHERITED = "yes";
    expect(buildCliEnv(runtimeContext()).BV_TEST_INHERITED).toBe("yes");
  });

  it("strips the named vars out of the inherited env", () => {
    process.env.BV_TEST_SECRET = "leaky";
    const env = buildCliEnv(runtimeContext(), ["BV_TEST_SECRET"]);
    expect("BV_TEST_SECRET" in env).toBe(false);
  });

  it("applies context.env after the strip, so a deliberate override survives", () => {
    // The ordering contract: codex strips OPENAI_API_KEY from the inherited
    // env, but a per-session value the caller passes must still reach the
    // subprocess. Stripping after the overlay would silently drop it.
    process.env.BV_TEST_SECRET = "leaky";
    const env = buildCliEnv(
      runtimeContext({ env: { BV_TEST_SECRET: "deliberate" } }),
      ["BV_TEST_SECRET"],
    );
    expect(env.BV_TEST_SECRET).toBe("deliberate");
  });

  it("does not mutate process.env", () => {
    process.env.BV_TEST_SECRET = "leaky";
    buildCliEnv(runtimeContext(), ["BV_TEST_SECRET"]);
    expect(process.env.BV_TEST_SECRET).toBe("leaky");
  });
});

describe("runCliSession", () => {
  interface Evt {
    n: number;
  }

  let spy: ReturnType<typeof vi.spyOn>;
  let lastOptions: CliProcessOptions | undefined;

  beforeEach(() => {
    lastOptions = undefined;
    spy = vi.spyOn(spawnModule, "runCliProcess");
  });
  afterEach(() => vi.restoreAllMocks());

  function mockRun(result: CliProcessResult, stdoutChunks: string[] = []): void {
    spy.mockImplementation(async (options: CliProcessOptions) => {
      lastOptions = options;
      if (result.pid !== null) {
        options.onSpawn?.({
          pid: result.pid,
          process_group_id: result.process_group_id ?? result.pid,
        });
      }
      for (const chunk of stdoutChunks) options.onLog?.("stdout", chunk);
      return result;
    });
  }

  function session(
    overrides: Partial<Parameters<typeof runCliSession<Evt>>[0]> = {},
  ): Promise<RuntimeResult> {
    return runCliSession<Evt>({
      runtimeTag: "TestRuntime",
      command: "testcli",
      args: ["--json"],
      cwd: "/tmp/ws",
      env: { PATH: "/usr/bin" },
      context: runtimeContext(),
      parseLine: (line) => (line.trim() ? (JSON.parse(line) as Evt) : null),
      extractSteps: () => [],
      parseResult: (events, exitCode) => ({
        status: exitCode === 0 ? "completed" : "failed",
        output: `saw ${events.length}`,
      }),
      ...overrides,
    });
  }

  it("passes argv, cwd, env and stdin through to the subprocess", async () => {
    mockRun(cliResult());
    await session({ stdin: "piped prompt" });
    expect(lastOptions?.command).toBe("testcli");
    expect(lastOptions?.args).toEqual(["--json"]);
    expect(lastOptions?.cwd).toBe("/tmp/ws");
    expect(lastOptions?.env).toEqual({ PATH: "/usr/bin" });
    expect(lastOptions?.stdin).toBe("piped prompt");
  });

  it("collects whole lines across chunk boundaries and flushes the last one", async () => {
    // Three events: one split mid-object, one whole, one with no trailing \n.
    mockRun(cliResult(), ['{"n":1', '}\n{"n":2}\n', '{"n":3}']);
    const out = await session();
    expect(out.output).toBe("saw 3");
  });

  it("skips lines the parser rejects", async () => {
    mockRun(cliResult(), ["\n", '{"n":1}\n', "   \n"]);
    expect((await session()).output).toBe("saw 1");
  });

  it("streams steps to context.onStep as events arrive", async () => {
    mockRun(cliResult(), ['{"n":1}\n{"n":2}\n']);
    const steps: RuntimeStep[] = [];
    await session({
      context: runtimeContext({ onStep: (s) => steps.push(s) }),
      extractSteps: (e) => [
        { kind: "agent", description: `evt ${e.n}`, timestamp: "t" },
      ],
    });
    expect(steps.map((s) => s.description)).toEqual(["evt 1", "evt 2"]);
  });

  it("renames the spawn metadata onto context.onSpawn", async () => {
    mockRun(cliResult({ pid: 777, process_group_id: 777 }));
    const spawned: Array<{ process_pid: number; process_group_id: number }> = [];
    await session({ context: runtimeContext({ onSpawn: (m) => spawned.push(m) }) });
    expect(spawned).toEqual([{ process_pid: 777, process_group_id: 777 }]);
  });

  it("merges process metadata onto the parsed result", async () => {
    mockRun(cliResult({ exitCode: 0 }));
    const out = await session();
    expect(out).toMatchObject({
      status: "completed",
      process_pid: 4242,
      process_group_id: 4242,
      exit_code: 0,
    });
  });

  it("reports an abort as cancelled without calling the parser", async () => {
    mockRun(cliResult({ aborted: true }), ['{"n":1}\n']);
    const parseResult = vi.fn();
    const out = await session({ parseResult });
    expect(out.status).toBe("cancelled");
    expect(parseResult).not.toHaveBeenCalled();
  });

  it("runs onSettled after the parse, so a cleanup hook can't race the read", async () => {
    mockRun(cliResult());
    const order: string[] = [];
    await session({
      parseResult: () => {
        order.push("parse");
        return { status: "completed", output: "" };
      },
      onSettled: () => order.push("settled"),
    });
    expect(order).toEqual(["parse", "settled"]);
  });

  it("runs onSettled on the aborted path too", async () => {
    mockRun(cliResult({ aborted: true }));
    const onSettled = vi.fn();
    await session({ onSettled });
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("warns once when stdout was capped", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRun(cliResult({ truncated: true }));
    await session();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("[TestRuntime]");
  });
});
