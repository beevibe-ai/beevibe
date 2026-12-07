import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The sandbox MCP server is the trust boundary between a child claude
 * session and the host: the session's own Bash tool is disabled and every
 * shell operation has to arrive as one of these five tool calls. The
 * module has no exports and connects over stdio at import time, so each
 * case sets the two binding env vars, resets the module registry and
 * re-imports, then drives the two captured request handlers directly.
 *
 * `process.exit` is a recorder rather than something that unwinds, so a
 * path that would have terminated the process keeps running to the end of
 * its function; the env-guard case asserts on the recorded code and the
 * operator-facing message.
 */

class FakeSandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

const h = vi.hoisted(() => ({
  makeTools: vi.fn(),
  connect: vi.fn(),
  serverArgs: [] as unknown[][],
  transportArgs: [] as unknown[][],
  handlers: new Map<unknown, (req: unknown) => Promise<unknown>>(),
  LIST_SCHEMA: { __schema: "listTools" },
  CALL_SCHEMA: { __schema: "callTool" },
}));

vi.mock("@modelcontextprotocol/sdk/server/index.js", () => ({
  Server: class {
    connect = h.connect;
    constructor(...args: unknown[]) {
      h.serverArgs.push(args);
    }
    setRequestHandler(schema: unknown, fn: (req: unknown) => Promise<unknown>): void {
      h.handlers.set(schema, fn);
    }
  },
}));

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {
    readonly __tag = "stdio";
    constructor(...args: unknown[]) {
      h.transportArgs.push(args);
    }
  },
}));

vi.mock("@modelcontextprotocol/sdk/types.js", () => ({
  ListToolsRequestSchema: h.LIST_SCHEMA,
  CallToolRequestSchema: h.CALL_SCHEMA,
}));

vi.mock("./docker.js", () => ({ SandboxError: FakeSandboxError }));
vi.mock("./tools.js", () => ({ makeTools: h.makeTools }));

const EXEC_SCHEMA = {
  type: "object",
  properties: { cmd: { type: "string" } },
  required: ["cmd"],
};

let execHandler: ReturnType<typeof vi.fn>;
let readHandler: ReturnType<typeof vi.fn>;
let exitCodes: number[];
let stderr: string[];
let priorEnv: Record<string, string | undefined>;
const ENV_KEYS = ["BEEVIBE_SANDBOX_ID", "BEEVIBE_SANDBOX_ARTIFACTS"] as const;

/** Import the server fresh so `main()` runs once against the current env. */
async function startServer(): Promise<void> {
  vi.resetModules();
  h.handlers.clear();
  h.serverArgs.length = 0;
  h.transportArgs.length = 0;
  await import("./mcp-server.js");
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function listTools(): Promise<{ tools: Array<Record<string, unknown>> }> {
  return h.handlers.get(h.LIST_SCHEMA)!({}) as Promise<{
    tools: Array<Record<string, unknown>>;
  }>;
}

function callTool(
  name: string,
  args?: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
  return h.handlers.get(h.CALL_SCHEMA)!({
    params: { name, arguments: args },
  }) as Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
}

beforeEach(() => {
  priorEnv = {};
  for (const k of ENV_KEYS) priorEnv[k] = process.env[k];
  process.env.BEEVIBE_SANDBOX_ID = "sbx_abc123";
  process.env.BEEVIBE_SANDBOX_ARTIFACTS = "/host/artifacts/sbx_abc123";

  exitCodes = [];
  stderr = [];
  h.makeTools.mockReset();
  h.connect.mockReset();
  h.connect.mockResolvedValue(undefined);

  execHandler = vi.fn(async () => ({ stdout: "ok", stderr: "", exit_code: 0 }));
  readHandler = vi.fn(async () => ({ content: "file body" }));
  h.makeTools.mockReturnValue([
    {
      name: "sandbox_exec",
      description: "Run a shell command inside the sandbox container.",
      inputSchema: EXEC_SCHEMA,
      handler: execHandler,
    },
    {
      name: "sandbox_read_file",
      description: "Read a file from the sandbox.",
      inputSchema: { type: "object", properties: {} },
      handler: readHandler,
    },
  ]);

  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCodes.push(code ?? 0);
    return undefined;
  }) as never);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
    stderr.push(String(chunk));
    return true;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (priorEnv[k] === undefined) delete process.env[k];
    else process.env[k] = priorEnv[k]!;
  }
});

describe("sandbox binding", () => {
  it("binds the tools to the sandbox named by the env vars", async () => {
    await startServer();
    expect(h.makeTools).toHaveBeenCalledTimes(1);
    const sandbox = h.makeTools.mock.calls[0]![0] as Record<string, unknown>;
    expect(sandbox.id).toBe("sbx_abc123");
    expect(sandbox.artifact_dir).toBe("/host/artifacts/sbx_abc123");
    expect(sandbox.created_at).toBeInstanceOf(Date);
  });

  // The server is handed an already-running container, so there is no image
  // to report; "(bound)" records that rather than inventing a name.
  it("marks the image as bound rather than guessing one", async () => {
    await startServer();
    const sandbox = h.makeTools.mock.calls[0]![0] as Record<string, unknown>;
    expect(sandbox.image).toBe("(bound)");
  });

  it.each([
    ["BEEVIBE_SANDBOX_ID", "BEEVIBE_SANDBOX_ID"],
    ["BEEVIBE_SANDBOX_ARTIFACTS", "BEEVIBE_SANDBOX_ARTIFACTS"],
  ])("exits 2 when %s is missing", async (_label, key) => {
    delete process.env[key];
    await startServer();
    expect(stderr.join("")).toContain("missing BEEVIBE_SANDBOX_ID or BEEVIBE_SANDBOX_ARTIFACTS");
    expect(exitCodes).toContain(2);
  });

  it("exits 2 when the env vars are empty strings", async () => {
    process.env.BEEVIBE_SANDBOX_ID = "";
    process.env.BEEVIBE_SANDBOX_ARTIFACTS = "";
    await startServer();
    expect(exitCodes).toContain(2);
  });

  it("announces itself as beevibe-sandbox with the tools capability", async () => {
    await startServer();
    const [info, caps] = h.serverArgs[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(info.name).toBe("beevibe-sandbox");
    expect(caps).toEqual({ capabilities: { tools: {} } });
  });

  it("connects over stdio", async () => {
    await startServer();
    expect(h.connect).toHaveBeenCalledTimes(1);
    expect((h.connect.mock.calls[0]![0] as { __tag: string }).__tag).toBe("stdio");
  });
});

describe("tools/list", () => {
  it("advertises each tool's name, description and input schema", async () => {
    await startServer();
    const { tools } = await listTools();
    expect(tools.map((t) => t.name)).toEqual(["sandbox_exec", "sandbox_read_file"]);
    expect(tools[0]!.description).toContain("shell command");
    expect(tools[0]!.inputSchema).toBe(EXEC_SCHEMA);
  });

  // The handler must not leak onto the wire — it is a host-side function.
  it("does not expose the handler function", async () => {
    await startServer();
    const { tools } = await listTools();
    for (const tool of tools) expect(tool).not.toHaveProperty("handler");
  });
});

describe("tools/call", () => {
  it("dispatches to the named tool and JSON-encodes its result", async () => {
    await startServer();
    const res = await callTool("sandbox_exec", { cmd: "git status" });
    expect(execHandler).toHaveBeenCalledWith({ cmd: "git status" });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      stdout: "ok",
      stderr: "",
      exit_code: 0,
    });
  });

  it("routes each name to its own tool", async () => {
    await startServer();
    await callTool("sandbox_read_file", { path: "/sandbox/a.txt" });
    expect(readHandler).toHaveBeenCalledWith({ path: "/sandbox/a.txt" });
    expect(execHandler).not.toHaveBeenCalled();
  });

  it("defaults missing arguments to an empty object", async () => {
    await startServer();
    await callTool("sandbox_exec");
    expect(execHandler).toHaveBeenCalledWith({});
  });

  // An unknown name is answered as a tool error, not a protocol failure, so
  // the child session can correct itself instead of losing the connection.
  it("reports an unknown tool as isError without throwing", async () => {
    await startServer();
    const res = await callTool("sandbox_rm_rf_host");
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toBe("unknown tool: sandbox_rm_rf_host");
    expect(execHandler).not.toHaveBeenCalled();
  });

  it("surfaces a SandboxError's message", async () => {
    await startServer();
    execHandler.mockRejectedValue(new FakeSandboxError("path escapes /sandbox"));
    const res = await callTool("sandbox_exec", { cmd: "cat ../../etc/passwd" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toBe("error: path escapes /sandbox");
  });

  it("stringifies a non-SandboxError failure", async () => {
    await startServer();
    execHandler.mockRejectedValue(new TypeError("cmd is not a string"));
    const res = await callTool("sandbox_exec", { cmd: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("cmd is not a string");
  });

  it("handles a thrown non-Error value", async () => {
    await startServer();
    execHandler.mockRejectedValue("docker daemon unreachable");
    const res = await callTool("sandbox_exec", { cmd: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toBe("error: docker daemon unreachable");
  });

  it("keeps serving after a tool failure", async () => {
    await startServer();
    execHandler.mockRejectedValueOnce(new FakeSandboxError("transient"));
    const failed = await callTool("sandbox_exec", { cmd: "boom" });
    expect(failed.isError).toBe(true);
    const ok = await callTool("sandbox_exec", { cmd: "echo hi" });
    expect(ok.isError).toBeUndefined();
  });
});

describe("fatal startup failure", () => {
  it("writes the reason to stderr and exits 1 when the transport fails", async () => {
    h.connect.mockRejectedValue(new Error("stdio closed"));
    await startServer();
    expect(stderr.join("")).toContain("[beevibe-sandbox-mcp] fatal: stdio closed");
    expect(exitCodes).toContain(1);
  });

  it("stringifies a non-Error startup failure", async () => {
    h.connect.mockRejectedValue("EPIPE");
    await startServer();
    expect(stderr.join("")).toContain("[beevibe-sandbox-mcp] fatal: EPIPE");
    expect(exitCodes).toContain(1);
  });
});
