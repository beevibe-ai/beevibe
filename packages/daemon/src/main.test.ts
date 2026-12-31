/**
 * Tests for the `beevibe-daemon` CLI entry.
 *
 * `main()` runs on import, so each case sets `process.argv`, resets the
 * module registry and re-imports. Subcommand implementations are mocked
 * — what's under test is argument parsing, the dev-only `--config-root`
 * gate, and the exit codes an installer or supervisor script keys off.
 *
 * `process.exit(2)` is stubbed to throw so control flow stops where the
 * real process would; the entry point's own `.catch` then logs and calls
 * `process.exit(1)`, which the stub lets through. A case that bails with
 * 2 therefore records [2, 1].
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  runSetup: vi.fn(),
  runStart: vi.fn(),
  runSync: vi.fn(),
  runUpdate: vi.fn(),
  log: vi.fn(),
  error: vi.fn(),
  getConfigPath: vi.fn(),
  isDevBuild: vi.fn(),
}));

vi.mock("./setup.js", () => ({ runSetup: mocks.runSetup }));
vi.mock("./start.js", () => ({ runStart: mocks.runStart }));
vi.mock("./sync.js", () => ({ runSync: mocks.runSync }));
vi.mock("./update.js", () => ({ runUpdate: mocks.runUpdate }));
vi.mock("./logger.js", () => ({ log: mocks.log, error: mocks.error }));
vi.mock("./config.js", () => ({
  CONFIG_ROOT_ENV: "BEEVIBE_CONFIG_ROOT",
  getConfigPath: mocks.getConfigPath,
  isDevBuild: mocks.isDevBuild,
}));

const SETUP_RESULT = {
  daemon_id: "dmn_1",
  runtimes: [{ id: "rt_claude", cli: "claude" }],
};

let exitCodes: number[];
let priorArgv: string[];
let priorConfigRootEnv: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  exitCodes = [];
  priorArgv = process.argv;
  priorConfigRootEnv = process.env.BEEVIBE_CONFIG_ROOT;
  delete process.env.BEEVIBE_CONFIG_ROOT;

  mocks.isDevBuild.mockReturnValue(true);
  mocks.getConfigPath.mockReturnValue("/home/u/.beevibe/config.json");
  mocks.runSetup.mockResolvedValue(SETUP_RESULT);
  mocks.runStart.mockResolvedValue(undefined);
  mocks.runSync.mockResolvedValue({ added: [] });
  mocks.runUpdate.mockResolvedValue(undefined);

  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCodes.push(code ?? 0);
    // The 2s are mid-`main` bails and the real process would not return
    // from them, so throw. The trailing 1 comes from the entry point's
    // own `.catch`, which must be allowed to finish or the throw would
    // surface as an unhandled rejection.
    if (code === 2) throw new Error("__exit__");
    return undefined;
  }) as never);
});

afterEach(() => {
  process.argv = priorArgv;
  if (priorConfigRootEnv === undefined) delete process.env.BEEVIBE_CONFIG_ROOT;
  else process.env.BEEVIBE_CONFIG_ROOT = priorConfigRootEnv;
  vi.restoreAllMocks();
});

/** Run the CLI with `argv` as the user-supplied arguments. */
async function run(...argv: string[]): Promise<void> {
  process.argv = ["node", "/usr/local/bin/beevibe-daemon", ...argv];
  vi.resetModules();
  await import("./main.js");
  // `main()` is kicked off at module scope and not awaited by the
  // module itself; give its promise chain a chance to settle.
  await vi.waitFor(() => expect(settled()).toBe(true));
}

/** True once any observable outcome has been recorded. */
function settled(): boolean {
  return (
    exitCodes.length > 0 ||
    mocks.log.mock.calls.length > 0 ||
    mocks.error.mock.calls.length > 0 ||
    mocks.runSetup.mock.calls.length > 0 ||
    mocks.runStart.mock.calls.length > 0 ||
    mocks.runSync.mock.calls.length > 0 ||
    mocks.runUpdate.mock.calls.length > 0
  );
}

/** Every string the CLI printed via `log`, joined. */
function printed(): string {
  return mocks.log.mock.calls.map((c) => String(c[0])).join("\n");
}

describe("beevibe-daemon CLI", () => {
  it.each([[], ["--help"], ["-h"]])("prints usage for %j and exits cleanly", async (...argv) => {
    await run(...(argv as string[]));

    expect(printed()).toContain("Usage: beevibe-daemon <command> [flags]");
    expect(printed()).toContain("--config-root <path>");
    expect(exitCodes).toEqual([]);
    expect(mocks.runStart).not.toHaveBeenCalled();
  });

  it("rejects an unknown command with exit 2 and usage", async () => {
    await run("frobnicate");

    expect(mocks.error).toHaveBeenCalledWith("Unknown command: frobnicate");
    expect(printed()).toContain("Usage: beevibe-daemon");
    expect(exitCodes[0]).toBe(2);
  });

  describe("setup", () => {
    it("passes the long-form flags through and reports where config landed", async () => {
      await run(
        "setup",
        "--api",
        "http://localhost:3000",
        "--user-token",
        "bv_u_abc",
        "--device-name",
        "zhe-laptop",
        "--external-id",
        "machine-7",
      );

      expect(mocks.runSetup).toHaveBeenCalledWith({
        apiUrl: "http://localhost:3000",
        userToken: "bv_u_abc",
        deviceName: "zhe-laptop",
        externalId: "machine-7",
        configRoot: undefined,
      });
      expect(printed()).toContain("Registered as dmn_1");
      expect(printed()).toContain("claude (rt_claude)");
      expect(printed()).toContain("/home/u/.beevibe/config.json");
    });

    it("accepts the short aliases -a and -t", async () => {
      await run("setup", "-a", "http://api.test", "-t", "bv_u_xyz");

      expect(mocks.runSetup).toHaveBeenCalledWith(
        expect.objectContaining({ apiUrl: "http://api.test", userToken: "bv_u_xyz" }),
      );
    });

    it.each([
      ["--api", ["setup", "--user-token", "bv_u_abc"]],
      ["--user-token", ["setup", "--api", "http://api.test"]],
    ])("exits 2 when %s is missing", async (_flag, argv) => {
      await run(...argv);

      expect(mocks.error).toHaveBeenCalledWith("setup requires --api and --user-token");
      expect(exitCodes[0]).toBe(2);
      expect(mocks.runSetup).not.toHaveBeenCalled();
    });

    it("ignores a flag given with no value", async () => {
      await run("setup", "--api", "http://api.test", "--user-token");

      expect(exitCodes[0]).toBe(2);
      expect(mocks.runSetup).not.toHaveBeenCalled();
    });
  });

  describe("start", () => {
    it("runs the daemon with no config-root override by default", async () => {
      await run("start");

      expect(mocks.runStart).toHaveBeenCalledWith({ configRoot: undefined });
    });

    it("forwards --config-root on a dev build", async () => {
      await run("start", "--config-root", "/tmp/alt-root");

      expect(mocks.runStart).toHaveBeenCalledWith({ configRoot: "/tmp/alt-root" });
      expect(exitCodes).toEqual([]);
    });

    it("falls back to BEEVIBE_CONFIG_ROOT when the flag is absent", async () => {
      process.env.BEEVIBE_CONFIG_ROOT = "/tmp/env-root";

      await run("start");

      expect(mocks.runStart).toHaveBeenCalledWith({ configRoot: "/tmp/env-root" });
    });

    it("prefers the flag over the env var", async () => {
      process.env.BEEVIBE_CONFIG_ROOT = "/tmp/env-root";

      await run("start", "--config-root", "/tmp/flag-root");

      expect(mocks.runStart).toHaveBeenCalledWith({ configRoot: "/tmp/flag-root" });
    });

    it("treats an empty BEEVIBE_CONFIG_ROOT as unset", async () => {
      process.env.BEEVIBE_CONFIG_ROOT = "";

      await run("start");

      expect(mocks.runStart).toHaveBeenCalledWith({ configRoot: undefined });
    });
  });

  describe("the dev-only config-root gate", () => {
    it("rejects --config-root with exit 2 on a compiled build", async () => {
      mocks.isDevBuild.mockReturnValue(false);

      await run("start", "--config-root", "/tmp/alt-root");

      expect(mocks.error).toHaveBeenCalledWith(
        expect.stringContaining("--config-root is a dev-only knob"),
      );
      expect(exitCodes[0]).toBe(2);
      expect(mocks.runStart).not.toHaveBeenCalled();
    });

    it("names the env var instead when that is the source", async () => {
      mocks.isDevBuild.mockReturnValue(false);
      process.env.BEEVIBE_CONFIG_ROOT = "/tmp/env-root";

      await run("start");

      expect(mocks.error).toHaveBeenCalledWith(
        expect.stringContaining("BEEVIBE_CONFIG_ROOT is a dev-only knob"),
      );
      expect(exitCodes[0]).toBe(2);
    });

    it("stays out of the way on a compiled build with neither knob set", async () => {
      mocks.isDevBuild.mockReturnValue(false);

      await run("start");

      expect(mocks.runStart).toHaveBeenCalledWith({ configRoot: undefined });
      expect(exitCodes).toEqual([]);
    });
  });

  describe("sync", () => {
    it("reports when nothing new was detected", async () => {
      await run("sync");

      expect(mocks.runSync).toHaveBeenCalledWith({ configRoot: undefined });
      expect(printed()).toContain("No new CLIs detected.");
    });

    it("lists newly registered runtimes and asks for a restart", async () => {
      mocks.runSync.mockResolvedValue({
        added: [
          { id: "rt_codex", cli: "codex" },
          { id: "rt_opencode", cli: "opencode" },
        ],
      });

      await run("sync");

      expect(printed()).toContain("Added 2 runtime(s): codex (rt_codex), opencode (rt_opencode).");
      expect(printed()).toContain("Restart the daemon to pick up the new runtime(s).");
    });
  });

  describe("update", () => {
    it("prompts by default", async () => {
      await run("update");

      expect(mocks.runUpdate).toHaveBeenCalledWith({ skipPrompt: false });
    });

    it.each(["--yes", "-y"])("skips the prompt with %s", async (flag) => {
      await run("update", flag);

      expect(mocks.runUpdate).toHaveBeenCalledWith({ skipPrompt: true });
    });
  });

  it("logs the stack and exits 1 when a subcommand throws", async () => {
    mocks.runSync.mockRejectedValue(new Error("network unreachable"));

    await run("sync");

    expect(mocks.error).toHaveBeenCalledWith(
      expect.stringContaining("network unreachable"),
    );
    expect(exitCodes).toEqual([1]);
  });
});
