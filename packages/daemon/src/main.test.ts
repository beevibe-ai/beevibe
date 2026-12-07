import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `main.ts` is the `beevibe-daemon` CLI entry: it has no exports and
 * invokes `main()` at module scope. Each case therefore sets `process.argv`,
 * resets the module registry and re-imports the module, which runs the CLI
 * once against the mocked subcommands.
 *
 * `process.exit` is stubbed as a recorder rather than something that
 * unwinds, so a code path that would have terminated the process keeps
 * executing to the end of its function. Cases covering an exit assert on
 * the recorded code and the operator-facing message; where it matters that
 * the real binary stops before doing work, the comment says so.
 */

const { runSetup, runStart, runSync, runUpdate, isDevBuild, getConfigPath } = vi.hoisted(
  () => ({
    runSetup: vi.fn(),
    runStart: vi.fn(async () => undefined),
    runSync: vi.fn(),
    runUpdate: vi.fn(async () => undefined),
    isDevBuild: vi.fn(() => true),
    getConfigPath: vi.fn((root?: string) => `${root ?? "/home/tester/.beevibe"}/config.json`),
  }),
);

const CONFIG_ROOT_ENV = "BEEVIBE_CONFIG_ROOT";

vi.mock("./config.js", () => ({
  CONFIG_ROOT_ENV,
  getConfigPath,
  isDevBuild,
}));
vi.mock("./setup.js", () => ({ runSetup }));
vi.mock("./start.js", () => ({ runStart }));
vi.mock("./sync.js", () => ({ runSync }));
vi.mock("./update.js", () => ({ runUpdate }));

const logged: unknown[][] = [];
const errored: unknown[][] = [];
vi.mock("./logger.js", () => ({
  log: (...args: unknown[]) => void logged.push(args),
  warn: () => undefined,
  error: (...args: unknown[]) => void errored.push(args),
}));

const SETUP_RESULT = {
  api_url: "http://localhost:3000",
  external_id: "box-1",
  daemon_id: "dmn_abc",
  daemon_token: "bv_d_secret",
  runtimes: [{ id: "rt_claude", cli: "claude" }],
};

let exitCodes: number[];
let priorArgv: string[];
let priorConfigRootEnv: string | undefined;

/** Flush the microtasks the top-level `main()` chain needs to finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

/** Run the CLI once with `argv` as the arguments after the binary name. */
async function runCli(...argv: string[]): Promise<void> {
  process.argv = ["node", "/usr/local/bin/beevibe-daemon", ...argv];
  vi.resetModules();
  await import("./main.js");
  await settle();
}

/** Everything the CLI printed, as one searchable string. */
function stdout(): string {
  return logged.map((l) => l.join(" ")).join("\n");
}
function stderr(): string {
  return errored.map((l) => l.join(" ")).join("\n");
}

beforeEach(() => {
  logged.length = 0;
  errored.length = 0;
  exitCodes = [];
  priorArgv = process.argv;
  priorConfigRootEnv = process.env[CONFIG_ROOT_ENV];
  delete process.env[CONFIG_ROOT_ENV];

  runSetup.mockReset();
  runSetup.mockResolvedValue(SETUP_RESULT);
  runStart.mockReset();
  runStart.mockResolvedValue(undefined);
  runSync.mockReset();
  runSync.mockResolvedValue({ added: [] });
  runUpdate.mockReset();
  runUpdate.mockResolvedValue(undefined);
  isDevBuild.mockReset();
  isDevBuild.mockReturnValue(true);

  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCodes.push(code ?? 0);
    return undefined;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.argv = priorArgv;
  if (priorConfigRootEnv === undefined) delete process.env[CONFIG_ROOT_ENV];
  else process.env[CONFIG_ROOT_ENV] = priorConfigRootEnv;
});

describe("beevibe-daemon help", () => {
  it.each([["no arguments", []], ["--help", ["--help"]], ["-h", ["-h"]]])(
    "prints usage for %s",
    async (_label, argv) => {
      await runCli(...(argv as string[]));
      expect(stdout()).toContain("Usage: beevibe-daemon <command> [flags]");
      expect(exitCodes).toEqual([]);
    },
  );

  it("documents all four subcommands", async () => {
    await runCli("--help");
    const out = stdout();
    for (const cmd of ["setup", "start", "sync", "update"]) {
      expect(out).toMatch(new RegExp(`^\\s+${cmd}\\s+\\S`, "m"));
    }
  });

  it("marks --config-root as dev-only in the help text", async () => {
    await runCli("--help");
    expect(stdout()).toMatch(/dev-only flags[\s\S]*--config-root/);
  });

  it("runs no subcommand for a help invocation", async () => {
    await runCli("--help");
    expect(runSetup).not.toHaveBeenCalled();
    expect(runStart).not.toHaveBeenCalled();
    expect(runSync).not.toHaveBeenCalled();
    expect(runUpdate).not.toHaveBeenCalled();
  });
});

describe("beevibe-daemon setup", () => {
  it("passes --api and --user-token through", async () => {
    await runCli("setup", "--api", "http://localhost:3000", "--user-token", "bv_u_tok");
    expect(runSetup).toHaveBeenCalledWith({
      apiUrl: "http://localhost:3000",
      userToken: "bv_u_tok",
      deviceName: undefined,
      externalId: undefined,
      configRoot: undefined,
    });
  });

  it("accepts the -a / -t short forms", async () => {
    await runCli("setup", "-a", "http://localhost:3000", "-t", "bv_u_tok");
    expect(runSetup).toHaveBeenCalledWith(
      expect.objectContaining({ apiUrl: "http://localhost:3000", userToken: "bv_u_tok" }),
    );
  });

  it("forwards the optional --device-name and --external-id", async () => {
    await runCli(
      "setup",
      "--api",
      "http://localhost:3000",
      "--user-token",
      "bv_u_tok",
      "--device-name",
      "Zhe's laptop",
      "--external-id",
      "stable-id-7",
    );
    expect(runSetup).toHaveBeenCalledWith(
      expect.objectContaining({ deviceName: "Zhe's laptop", externalId: "stable-id-7" }),
    );
  });

  it("reports the daemon id, its runtimes and the config path on success", async () => {
    await runCli("setup", "--api", "http://localhost:3000", "--user-token", "bv_u_tok");
    const out = stdout();
    expect(out).toContain("Registered as dmn_abc");
    expect(out).toContain("claude (rt_claude)");
    expect(out).toContain("config.json");
  });

  // The real binary exits here; the stubbed exit does not unwind, so only
  // the operator-facing contract (message, usage, code 2) is asserted.
  it("exits 2 with usage when --api is missing", async () => {
    await runCli("setup", "--user-token", "bv_u_tok");
    expect(stderr()).toContain("setup requires --api and --user-token");
    expect(stdout()).toContain("Usage: beevibe-daemon");
    expect(exitCodes).toContain(2);
  });

  it("exits 2 when --user-token is missing", async () => {
    await runCli("setup", "--api", "http://localhost:3000");
    expect(stderr()).toContain("setup requires --api and --user-token");
    expect(exitCodes).toContain(2);
  });

  // A flag given as the final argument has no value to consume, so it must
  // not be treated as set — otherwise `--api` would swallow `undefined`.
  it("treats a trailing valueless flag as absent", async () => {
    await runCli("setup", "--user-token", "bv_u_tok", "--api");
    expect(exitCodes).toContain(2);
  });
});

describe("beevibe-daemon start", () => {
  it("delegates to runStart", async () => {
    await runCli("start");
    expect(runStart).toHaveBeenCalledWith({ configRoot: undefined });
  });

  it("does not run any other subcommand", async () => {
    await runCli("start");
    expect(runSetup).not.toHaveBeenCalled();
    expect(runSync).not.toHaveBeenCalled();
    expect(runUpdate).not.toHaveBeenCalled();
  });
});

describe("beevibe-daemon sync", () => {
  it("reports when nothing new was detected", async () => {
    runSync.mockResolvedValue({ added: [] });
    await runCli("sync");
    expect(stdout()).toContain("No new CLIs detected.");
  });

  it("lists newly registered runtimes and asks for a restart", async () => {
    runSync.mockResolvedValue({
      added: [
        { id: "rt_codex", cli: "codex" },
        { id: "rt_opencode", cli: "opencode" },
      ],
    });
    await runCli("sync");
    const out = stdout();
    expect(out).toContain("Added 2 runtime(s)");
    expect(out).toContain("codex (rt_codex)");
    expect(out).toContain("opencode (rt_opencode)");
    expect(out).toContain("Restart the daemon");
  });

  it("passes the config root through", async () => {
    await runCli("sync", "--config-root", "/tmp/alt-root");
    expect(runSync).toHaveBeenCalledWith({ configRoot: "/tmp/alt-root" });
  });
});

describe("beevibe-daemon update", () => {
  it("prompts by default", async () => {
    await runCli("update");
    expect(runUpdate).toHaveBeenCalledWith({ skipPrompt: false });
  });

  it.each([["--yes"], ["-y"]])("skips the prompt with %s", async (flag) => {
    await runCli("update", flag);
    expect(runUpdate).toHaveBeenCalledWith({ skipPrompt: true });
  });
});

describe("unknown commands", () => {
  it("names the command, prints usage and exits 2", async () => {
    await runCli("sttart");
    expect(stderr()).toContain("Unknown command: sttart");
    expect(stdout()).toContain("Usage: beevibe-daemon");
    expect(exitCodes).toContain(2);
  });
});

describe("--config-root / BEEVIBE_CONFIG_ROOT", () => {
  it("forwards the flag to the subcommand on a dev build", async () => {
    await runCli("start", "--config-root", "/tmp/alt-root");
    expect(runStart).toHaveBeenCalledWith({ configRoot: "/tmp/alt-root" });
  });

  it("falls back to the env var when the flag is absent", async () => {
    process.env[CONFIG_ROOT_ENV] = "/tmp/from-env";
    await runCli("start");
    expect(runStart).toHaveBeenCalledWith({ configRoot: "/tmp/from-env" });
  });

  it("lets the flag win over the env var", async () => {
    process.env[CONFIG_ROOT_ENV] = "/tmp/from-env";
    await runCli("start", "--config-root", "/tmp/from-flag");
    expect(runStart).toHaveBeenCalledWith({ configRoot: "/tmp/from-flag" });
  });

  it("stays undefined when neither is set, so the default ~/.beevibe applies", async () => {
    await runCli("start");
    expect(runStart).toHaveBeenCalledWith({ configRoot: undefined });
  });

  it("treats an empty env var as unset", async () => {
    process.env[CONFIG_ROOT_ENV] = "";
    await runCli("start");
    expect(runStart).toHaveBeenCalledWith({ configRoot: undefined });
  });

  // The gate is a runtime check because `bun build` without --minify may
  // not eliminate the dead branch, so a compiled-prod binary can still
  // reach it. Neither knob may silently relocate a production daemon.
  it("rejects the flag on a compiled-prod build, naming --config-root", async () => {
    isDevBuild.mockReturnValue(false);
    await runCli("start", "--config-root", "/tmp/alt-root");
    expect(stderr()).toContain("--config-root is a dev-only knob");
    expect(exitCodes).toContain(2);
  });

  it("rejects the env var on a compiled-prod build, naming the variable", async () => {
    isDevBuild.mockReturnValue(false);
    process.env[CONFIG_ROOT_ENV] = "/tmp/from-env";
    await runCli("start");
    expect(stderr()).toContain(`${CONFIG_ROOT_ENV} is a dev-only knob`);
    expect(exitCodes).toContain(2);
  });

  it("does not run the gate when neither knob is set on a prod build", async () => {
    isDevBuild.mockReturnValue(false);
    await runCli("start");
    expect(stderr()).toBe("");
    expect(exitCodes).toEqual([]);
    expect(runStart).toHaveBeenCalledWith({ configRoot: undefined });
  });
});

describe("fatal errors", () => {
  it("logs the stack and exits 1 when a subcommand rejects", async () => {
    runStart.mockRejectedValue(new Error("port already bound"));
    await runCli("start");
    expect(stderr()).toContain("port already bound");
    expect(exitCodes).toContain(1);
  });

  it("stringifies a non-Error rejection", async () => {
    runStart.mockRejectedValue("ECONNREFUSED");
    await runCli("start");
    expect(stderr()).toContain("ECONNREFUSED");
    expect(exitCodes).toContain(1);
  });

  it("falls back to the message when the Error carries no stack", async () => {
    const bare = new Error("no stack here");
    bare.stack = undefined;
    runStart.mockRejectedValue(bare);
    await runCli("start");
    expect(stderr()).toContain("no stack here");
    expect(exitCodes).toContain(1);
  });
});
