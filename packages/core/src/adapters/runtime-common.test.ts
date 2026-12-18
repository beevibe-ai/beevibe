import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliProcessResult } from "./claude-code/spawn.js";
import type { RuntimeResult, RuntimeStep } from "../ports/runtime.js";
import {
  cancelledResult,
  collectCliEvents,
  createStdoutLineReader,
  finalizeCliResult,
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

describe("collectCliEvents", () => {
  interface Evt {
    type: string;
    n?: number;
  }
  const parseLine = (line: string): Evt | null =>
    line.startsWith("{") ? (JSON.parse(line) as Evt) : null;
  const extractSteps = (e: Evt): RuntimeStep[] =>
    e.type === "step"
      ? [{ kind: "agent", description: `n=${e.n}`, timestamp: "t" }]
      : [];

  it("accumulates parsed events in arrival order and drops unparseable lines", () => {
    const c = collectCliEvents<Evt>({}, parseLine, extractSteps);
    c.onLog("stdout", '{"type":"a"}\nnot json\n{"type":"b"}\n');
    expect(c.events).toEqual([{ type: "a" }, { type: "b" }]);
  });

  it("forwards extracted steps to context.onStep", () => {
    const steps: RuntimeStep[] = [];
    const c = collectCliEvents<Evt>({ onStep: (s) => steps.push(s) }, parseLine, extractSteps);
    c.onLog("stdout", '{"type":"step","n":1}\n{"type":"other"}\n{"type":"step","n":2}\n');
    expect(steps.map((s) => s.description)).toEqual(["n=1", "n=2"]);
  });

  it("skips step extraction entirely when no onStep sink is attached", () => {
    const extract = vi.fn(extractSteps);
    const c = collectCliEvents<Evt>({}, parseLine, extract);
    c.onLog("stdout", '{"type":"step","n":1}\n');
    expect(extract).not.toHaveBeenCalled();
    expect(c.events).toHaveLength(1);
  });

  it("ignores stderr chunks", () => {
    const c = collectCliEvents<Evt>({}, parseLine, extractSteps);
    c.onLog("stderr", '{"type":"a"}\n');
    expect(c.events).toEqual([]);
  });

  it("flush() parses a trailing line with no newline", () => {
    const c = collectCliEvents<Evt>({}, parseLine, extractSteps);
    c.onLog("stdout", '{"type":"a"}\n{"type":"b"}');
    expect(c.events).toEqual([{ type: "a" }]);
    c.flush();
    expect(c.events).toEqual([{ type: "a" }, { type: "b" }]);
  });

  it("reassembles an event split across chunks", () => {
    const c = collectCliEvents<Evt>({}, parseLine, extractSteps);
    c.onLog("stdout", '{"ty');
    c.onLog("stdout", 'pe":"a"}\n');
    expect(c.events).toEqual([{ type: "a" }]);
  });
});
