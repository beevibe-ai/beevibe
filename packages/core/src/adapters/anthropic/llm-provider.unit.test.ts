import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { AnthropicLlmProvider } from "./llm-provider.js";

/**
 * Hermetic companion to `llm-provider.test.ts`, which exercises the same class
 * against the live Messages API and is therefore skipped wherever
 * `ANTHROPIC_API_KEY` is absent (CI without secrets, local sandboxes). The
 * live suite proves the adapter talks to Anthropic; these tests pin the two
 * halves it cannot assert cheaply or deterministically — the exact request
 * payload built from an `LlmRequest`, and the mapping of a Message back onto
 * `LlmResponse` — by stubbing the SDK client instead of calling out.
 */

type CreateParams = Anthropic.Messages.MessageCreateParamsNonStreaming;

/** A Message with the fields this adapter reads; the rest are irrelevant here. */
function message(overrides: Record<string, unknown> = {}): Anthropic.Messages.Message {
  return {
    id: "msg_01",
    type: "message",
    role: "assistant",
    model: "claude-haiku-4-5-20251001",
    content: [{ type: "text", text: "hello", citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 11, output_tokens: 7 },
    ...overrides,
  } as unknown as Anthropic.Messages.Message;
}

/** Builds a provider whose SDK client is stubbed out, plus the stub itself. */
function harness(
  config: ConstructorParameters<typeof AnthropicLlmProvider>[0] = {},
  response: Anthropic.Messages.Message = message(),
) {
  const provider = new AnthropicLlmProvider({ apiKey: "sk-ant-test", ...config });
  const create = vi
    .spyOn(provider["client"].messages, "create")
    .mockResolvedValue(response as never);
  /** The params the adapter passed on its single call. */
  const sentParams = (): CreateParams => create.mock.calls[0]![0] as CreateParams;
  return { provider, create, sentParams };
}

const baseRequest = {
  system: "You are terse.",
  prompt: "Say ok.",
  maxTokens: 64,
};

const baseStructuredRequest = {
  ...baseRequest,
  schema_name: "color_preference",
  schema_description: "The user's stated color preference.",
  schema: {
    type: "object",
    properties: { color: { type: "string" } },
    required: ["color"],
    additionalProperties: false,
  },
};

describe("AnthropicLlmProvider", () => {
  it("reports its identity via the `type` field", () => {
    const { provider } = harness();
    expect(provider.type).toBe("anthropic");
  });

  it("throws when neither an apiKey nor ANTHROPIC_API_KEY is available", () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "";
    try {
      expect(() => new AnthropicLlmProvider()).toThrow(/ANTHROPIC_API_KEY/);
    } finally {
      process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("falls back to ANTHROPIC_API_KEY when no apiKey is configured", () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-from-env";
    try {
      const provider = new AnthropicLlmProvider();
      expect(provider["client"].apiKey).toBe("sk-ant-from-env");
    } finally {
      process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("prefers an explicit apiKey over the environment", () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-from-env";
    try {
      const provider = new AnthropicLlmProvider({ apiKey: "sk-ant-explicit" });
      expect(provider["client"].apiKey).toBe("sk-ant-explicit");
    } finally {
      process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("defaults the per-request timeout to 30s and honours an override", () => {
    expect(harness().provider["client"].timeout).toBe(30_000);
    expect(harness({ apiKey: "k", timeoutMs: 5_000 }).provider["client"].timeout).toBe(5_000);
  });

  describe("complete", () => {
    it("sends the request on the Messages API shape", async () => {
      const { provider, sentParams } = harness();
      await provider.complete(baseRequest);
      expect(sentParams()).toEqual({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 64,
        system: "You are terse.",
        temperature: 0.2,
        messages: [{ role: "user", content: "Say ok." }],
      });
    });

    it("puts the system prompt in the top-level field, not a message turn", async () => {
      const { provider, sentParams } = harness();
      await provider.complete(baseRequest);
      expect(sentParams().system).toBe("You are terse.");
      expect(sentParams().messages).toHaveLength(1);
      expect(sentParams().messages[0]!.role).toBe("user");
    });

    it("uses the configured default model over the built-in one", async () => {
      const { provider, sentParams } = harness({ apiKey: "k", defaultModel: "claude-opus-4-1" });
      await provider.complete(baseRequest);
      expect(sentParams().model).toBe("claude-opus-4-1");
    });

    it("lets a per-request model override the default", async () => {
      const { provider, sentParams } = harness({ apiKey: "k", defaultModel: "claude-opus-4-1" });
      await provider.complete({ ...baseRequest, model: "claude-sonnet-4-5" });
      expect(sentParams().model).toBe("claude-sonnet-4-5");
    });

    it("forwards an explicit temperature of 0 rather than the 0.2 default", async () => {
      const { provider, sentParams } = harness();
      await provider.complete({ ...baseRequest, temperature: 0 });
      expect(sentParams().temperature).toBe(0);
    });

    it("maps text, usage and stop_reason onto LlmResponse", async () => {
      const { provider } = harness();
      await expect(provider.complete(baseRequest)).resolves.toEqual({
        text: "hello",
        usage: {
          input_tokens: 11,
          output_tokens: 7,
          model: "claude-haiku-4-5-20251001",
        },
        stop_reason: "end_turn",
      });
    });

    it("leaves cost_usd undefined — the SDK surfaces no pricing", async () => {
      const { provider } = harness();
      const res = await provider.complete(baseRequest);
      expect(res.usage.cost_usd).toBeUndefined();
    });

    it("reports the model the API answered with, not the one requested", async () => {
      const { provider } = harness(
        { apiKey: "k", defaultModel: "claude-opus-4-1" },
        message({ model: "claude-opus-4-1-20250805" }),
      );
      const res = await provider.complete(baseRequest);
      expect(res.usage.model).toBe("claude-opus-4-1-20250805");
    });

    it("concatenates every text block in order", async () => {
      const { provider } = harness(
        {},
        message({
          content: [
            { type: "text", text: "part one ", citations: null },
            { type: "text", text: "part two", citations: null },
          ],
        }),
      );
      const res = await provider.complete(baseRequest);
      expect(res.text).toBe("part one part two");
    });

    it("selects blocks by type rather than plucking .text off every block", async () => {
      // The surrounding blocks deliberately carry a stray `text` field. No
      // block type ships one today, which is exactly why a filter-free
      // implementation would look correct: `[undefined, "x"].join("")` is
      // "x". Pinning the type check here keeps it honest if the wire format
      // ever grows a block whose text is not the assistant's answer.
      const { provider } = harness(
        {},
        message({
          content: [
            { type: "thinking", thinking: "deliberating", signature: "sig", text: "LEAKED " },
            { type: "text", text: "the answer", citations: null },
            { type: "tool_use", id: "tu_1", name: "search", input: {}, text: " LEAKED" },
          ],
        }),
      );
      const res = await provider.complete(baseRequest);
      expect(res.text).toBe("the answer");
    });

    it("returns empty text when the response carries no content blocks", async () => {
      const { provider } = harness({}, message({ content: [] }));
      const res = await provider.complete(baseRequest);
      expect(res.text).toBe("");
    });

    it("normalizes a null stop_reason to undefined", async () => {
      const { provider } = harness({}, message({ stop_reason: null }));
      const res = await provider.complete(baseRequest);
      expect(res.stop_reason).toBeUndefined();
    });

    it("surfaces a max_tokens stop_reason so callers can detect truncation", async () => {
      const { provider } = harness({}, message({ stop_reason: "max_tokens" }));
      const res = await provider.complete(baseRequest);
      expect(res.stop_reason).toBe("max_tokens");
    });
  });

  describe("completeStructured", () => {
    const jsonMessage = (text: string, overrides: Record<string, unknown> = {}) =>
      message({ content: [{ type: "text", text, citations: null }], ...overrides });

    it("requests native json_schema output rather than prompting for JSON", async () => {
      const { provider, sentParams } = harness({}, jsonMessage('{"color":"green"}'));
      await provider.completeStructured(baseStructuredRequest);
      expect(sentParams().output_config).toEqual({
        format: { type: "json_schema", schema: baseStructuredRequest.schema },
      });
    });

    it("defaults temperature to 0, not the 0.2 used by complete", async () => {
      const { provider, sentParams } = harness({}, jsonMessage("{}"));
      await provider.completeStructured(baseStructuredRequest);
      expect(sentParams().temperature).toBe(0);
    });

    it("honours an explicit temperature", async () => {
      const { provider, sentParams } = harness({}, jsonMessage("{}"));
      await provider.completeStructured({ ...baseStructuredRequest, temperature: 0.7 });
      expect(sentParams().temperature).toBe(0.7);
    });

    it("parses the response text into a typed value", async () => {
      const { provider } = harness({}, jsonMessage('{"color":"green","confidence":0.9}'));
      interface ColorPref {
        color: string;
        confidence: number;
      }
      const res = await provider.completeStructured<ColorPref>(baseStructuredRequest);
      expect(res.value).toEqual({ color: "green", confidence: 0.9 });
    });

    it("parses JSON that the API split across multiple text blocks", async () => {
      const { provider } = harness(
        {},
        message({
          content: [
            { type: "text", text: '{"color":', citations: null },
            { type: "text", text: '"green"}', citations: null },
          ],
        }),
      );
      const res = await provider.completeStructured<{ color: string }>(baseStructuredRequest);
      expect(res.value).toEqual({ color: "green" });
    });

    it("carries usage and stop_reason through alongside the value", async () => {
      const { provider } = harness(
        {},
        jsonMessage('{"color":"green"}', {
          usage: { input_tokens: 31, output_tokens: 5 },
          stop_reason: "end_turn",
        }),
      );
      const res = await provider.completeStructured<{ color: string }>(baseStructuredRequest);
      expect(res.usage).toEqual({
        input_tokens: 31,
        output_tokens: 5,
        model: "claude-haiku-4-5-20251001",
      });
      expect(res.stop_reason).toBe("end_turn");
    });

    it("normalizes a null stop_reason to undefined", async () => {
      const { provider } = harness({}, jsonMessage('{"color":"green"}', { stop_reason: null }));
      const res = await provider.completeStructured<{ color: string }>(baseStructuredRequest);
      expect(res.stop_reason).toBeUndefined();
    });

    it("rejects when the response text is not valid JSON", async () => {
      const { provider } = harness({}, jsonMessage("sorry, I cannot"));
      await expect(provider.completeStructured(baseStructuredRequest)).rejects.toThrow(SyntaxError);
    });
  });
});
