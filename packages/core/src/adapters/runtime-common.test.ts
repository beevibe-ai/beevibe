import { afterEach, describe, expect, it, vi } from "vitest";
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
    workspace: { agent_id: "agent_1", path: "/tmp/ws" },
    ...overrides,
  } as RuntimeContext;
}

describe("buildCliEnv", () => {
  afterEach(() => {
    delete process.env.RC_TEST_SECRET;
    delete process.env.RC_TEST_KEEP;
  });

  it("starts from the executor's own environment", () => {
    process.env.RC_TEST_KEEP = "kept";
    expect(buildCliEnv(runtimeContext()).RC_TEST_KEEP).toBe("kept");
  });

  it("strips the named vars so they don't leak into the subprocess", () => {
    process.env.RC_TEST_SECRET = "leaked";
    const env = buildCliEnv(runtimeContext(), ["RC_TEST_SECRET"]);
    expect("RC_TEST_SECRET" in env).toBe(false);
  });

  it("applies context.env after the strip list, so a deliberate override wins", () => {
    // Order matters: the runtimes strip provider auth to force subscription
    // billing, but a caller that sets the same var explicitly means it.
    process.env.RC_TEST_SECRET = "ambient";
    const env = buildCliEnv(
      runtimeContext({ env: { RC_TEST_SECRET: "explicit" } }),
      ["RC_TEST_SECRET"],
    );
    expect(env.RC_TEST_SECRET).toBe("explicit");
  });

  it("does not mutate process.env", () => {
    process.env.RC_TEST_SECRET = "ambient";
    buildCliEnv(runtimeContext(), ["RC_TEST_SECRET"]);
    expect(process.env.RC_TEST_SECRET).toBe("ambient");
  });
});

describe("runCliSession", () => {
  interface Evt {
    n: number;
  }

  let lastOptions: CliProcessOptions | undefined;

  function mockRunCli(result: Partial<CliProcessResult> = {}): void {
    const settled = cliResult(result);
    vi.spyOn(spawnModule, "runCliProcess").mockImplementation(async (opts) => {
      lastOptions = opts;
      // Replay the canned stdout through the caller's line reader, the way a
      // real spawn streams it.
      if (settled.stdout) opts.onLog?.("stdout", settled.stdout);
      return settled;
    });
  }

  function spec(overrides: Record<string, unknown> = {}) {
    return {
      runtimeTag: "TestRuntime",
      command: "testcli",
      args: ["--json"],
      cwd: "/tmp/ws",
      env: {},
      parseLine: (line: string): Evt | null => {
        const t = line.trim();
        return t ? ({ n: Number(t) } as Evt) : null;
      },
      extractSteps: (e: Evt): RuntimeStep[] => [
        { kind: "assistant_text", content: String(e.n) } as RuntimeStep,
      ],
      parseResult: (events: Evt[], exitCode: number | null): RuntimeResult => ({
        status: "completed",
        output: `${events.map((e) => e.n).join(",")}|${exitCode}`,
      }),
      ...overrides,
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    lastOptions = undefined;
  });

  it("collects parsed events and hands them to parseResult with the exit code", async () => {
    mockRunCli({ stdout: "1\n2\n3\n", exitCode: 0 });
    const out = await runCliSession(runtimeContext(), spec());
    expect(out.output).toBe("1,2,3|0");
    expect(out.status).toBe("completed");
  });

  it("streams steps during the run rather than after it", async () => {
    const steps: RuntimeStep[] = [];
    mockRunCli({ stdout: "7\n8\n" });
    await runCliSession(
      runtimeContext({ onStep: (s) => steps.push(s) }),
      spec(),
    );
    expect(steps.map((s) => s.content)).toEqual(["7", "8"]);
  });

  it("skips lines the parser rejects", async () => {
    mockRunCli({ stdout: "1\n\n\n2\n" });
    expect((await runCliSession(runtimeContext(), spec())).output).toBe("1,2|0");
  });

  it("flushes a trailing partial line, so the last event is not lost", async () => {
    // No trailing newline — the regression this guards is a CLI whose final
    // event never reaches the parser.
    mockRunCli({ stdout: "1\n2" });
    expect((await runCliSession(runtimeContext(), spec())).output).toBe("1,2|0");
  });

  it("reports an aborted run as cancelled, not as a parsed result", async () => {
    mockRunCli({ stdout: "1\n", aborted: true, exitCode: null });
    const out = await runCliSession(runtimeContext(), spec());
    expect(out.status).toBe("cancelled");
    expect(out.output).toBe("Session cancelled.");
  });

  it("merges process metadata into the result", async () => {
    mockRunCli({ stdout: "1\n", exitCode: 0 });
    const out = await runCliSession(runtimeContext(), spec());
    expect(out.process_pid).toBe(4242);
    expect(out.process_group_id).toBe(4242);
    expect(out.exit_code).toBe(0);
  });

  it("forwards spawn metadata to context.onSpawn", async () => {
    const seen: Array<{ process_pid: number }> = [];
    mockRunCli({ stdout: "1\n" });
    await runCliSession(
      runtimeContext({ onSpawn: (m) => seen.push(m) }),
      spec(),
    );
    lastOptions?.onSpawn?.({ pid: 77, process_group_id: 77 });
    expect(seen).toEqual([{ process_pid: 77, process_group_id: 77 }]);
  });

  it("runs onSettled before parseResult, so a scratch file can be read into it", async () => {
    mockRunCli({ stdout: "1\n" });
    let extra = "unset";
    const out = await runCliSession(
      runtimeContext(),
      spec({
        onSettled: () => {
          extra = "read";
        },
        parseResult: (): RuntimeResult => ({ status: "completed", output: extra }),
      }),
    );
    expect(out.output).toBe("read");
  });

  it("runs onSettled on the abort path too, so cleanup still happens", async () => {
    mockRunCli({ stdout: "1\n", aborted: true });
    let cleaned = false;
    const out = await runCliSession(
      runtimeContext(),
      spec({ onSettled: () => void (cleaned = true) }),
    );
    expect(cleaned).toBe(true);
    expect(out.status).toBe("cancelled");
  });

  it("passes stdin through only when the spec sets it", async () => {
    mockRunCli({ stdout: "1\n" });
    await runCliSession(runtimeContext(), spec());
    expect("stdin" in (lastOptions ?? {})).toBe(false);

    await runCliSession(runtimeContext(), spec({ stdin: "prompt text" }));
    expect(lastOptions?.stdin).toBe("prompt text");
  });

  it("warns once when stdout hit the capture cap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRunCli({ stdout: "1\n", truncated: true });
    await runCliSession(runtimeContext(), spec());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("TestRuntime");
  });
});
