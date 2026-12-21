import type OpenAI from "openai";
import { describe, expect, it, vi } from "vitest";
import { OpenAILlmProvider } from "./llm-provider.js";

/**
 * Hermetic companion to `llm-provider.test.ts`, which drives the same class
 * against the live chat-completions API and is skipped wherever
 * `OPENAI_API_KEY` is absent. The live suite proves the adapter reaches
 * OpenAI; these tests pin what it cannot assert deterministically — the exact
 * request payload (including the strict json_schema envelope) and the mapping
 * of a ChatCompletion back onto `LlmResponse` — by stubbing the SDK client.
 */

type CreateParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

/** A ChatCompletion with the fields this adapter reads. */
function completion(overrides: Record<string, unknown> = {}): OpenAI.Chat.Completions.ChatCompletion {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini-2024-07-18",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "hello", refusal: null },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    ...overrides,
  } as unknown as OpenAI.Chat.Completions.ChatCompletion;
}

/** Builds a provider whose SDK client is stubbed out, plus the stub itself. */
function harness(
  config: ConstructorParameters<typeof OpenAILlmProvider>[0] = {},
  response: OpenAI.Chat.Completions.ChatCompletion = completion(),
) {
  const provider = new OpenAILlmProvider({ apiKey: "sk-test", ...config });
  const create = vi
    .spyOn(provider["client"].chat.completions, "create")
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

describe("OpenAILlmProvider", () => {
  it("reports its identity via the `type` field", () => {
    const { provider } = harness();
    expect(provider.type).toBe("openai");
  });

  it("throws when neither an apiKey nor OPENAI_API_KEY is available", () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "";
    try {
      expect(() => new OpenAILlmProvider()).toThrow(/OPENAI_API_KEY/);
    } finally {
      process.env.OPENAI_API_KEY = saved;
    }
  });

  it("falls back to OPENAI_API_KEY when no apiKey is configured", () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-from-env";
    try {
      const provider = new OpenAILlmProvider();
      expect(provider["client"].apiKey).toBe("sk-from-env");
    } finally {
      process.env.OPENAI_API_KEY = saved;
    }
  });

  it("prefers an explicit apiKey over the environment", () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-from-env";
    try {
      const provider = new OpenAILlmProvider({ apiKey: "sk-explicit" });
      expect(provider["client"].apiKey).toBe("sk-explicit");
    } finally {
      process.env.OPENAI_API_KEY = saved;
    }
  });

  it("defaults the per-request timeout to 30s and honours an override", () => {
    expect(harness().provider["client"].timeout).toBe(30_000);
    expect(harness({ apiKey: "k", timeoutMs: 5_000 }).provider["client"].timeout).toBe(5_000);
  });

  describe("complete", () => {
    it("sends the request on the chat-completions shape", async () => {
      const { provider, sentParams } = harness();
      await provider.complete(baseRequest);
      expect(sentParams()).toEqual({
        model: "gpt-4o-mini",
        max_completion_tokens: 64,
        temperature: 0.2,
        messages: [
          { role: "system", content: "You are terse." },
          { role: "user", content: "Say ok." },
        ],
      });
    });

    it("caps completion length with max_completion_tokens, not the deprecated max_tokens", async () => {
      const { provider, sentParams } = harness();
      await provider.complete(baseRequest);
      expect(sentParams().max_completion_tokens).toBe(64);
      expect(sentParams().max_tokens).toBeUndefined();
    });

    it("sends the system prompt as a system message turn", async () => {
      const { provider, sentParams } = harness();
      await provider.complete(baseRequest);
      expect(sentParams().messages).toEqual([
        { role: "system", content: "You are terse." },
        { role: "user", content: "Say ok." },
      ]);
    });

    it("uses the configured default model over the built-in one", async () => {
      const { provider, sentParams } = harness({ apiKey: "k", defaultModel: "gpt-4o" });
      await provider.complete(baseRequest);
      expect(sentParams().model).toBe("gpt-4o");
    });

    it("lets a per-request model override the default", async () => {
      const { provider, sentParams } = harness({ apiKey: "k", defaultModel: "gpt-4o" });
      await provider.complete({ ...baseRequest, model: "o4-mini" });
      expect(sentParams().model).toBe("o4-mini");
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
          model: "gpt-4o-mini-2024-07-18",
        },
        stop_reason: "stop",
      });
    });

    it("leaves cost_usd undefined — the SDK surfaces no pricing", async () => {
      const { provider } = harness();
      const res = await provider.complete(baseRequest);
      expect(res.usage.cost_usd).toBeUndefined();
    });

    it("reports the model the API answered with, not the one requested", async () => {
      const { provider } = harness({}, completion({ model: "gpt-4o-mini-2024-07-18" }));
      const res = await provider.complete({ ...baseRequest, model: "gpt-4o-mini" });
      expect(res.usage.model).toBe("gpt-4o-mini-2024-07-18");
    });

    it("returns empty text when the choice carries a null message content", async () => {
      const { provider } = harness(
        {},
        completion({
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: null, refusal: "I cannot help" },
              finish_reason: "content_filter",
              logprobs: null,
            },
          ],
        }),
      );
      const res = await provider.complete(baseRequest);
      expect(res.text).toBe("");
      expect(res.stop_reason).toBe("content_filter");
    });

    it("returns empty text and no stop_reason when the API returns no choices", async () => {
      const { provider } = harness({}, completion({ choices: [] }));
      const res = await provider.complete(baseRequest);
      expect(res.text).toBe("");
      expect(res.stop_reason).toBeUndefined();
    });

    it("reads only the first choice when the API returns several", async () => {
      const { provider } = harness(
        {},
        completion({
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "first", refusal: null },
              finish_reason: "stop",
              logprobs: null,
            },
            {
              index: 1,
              message: { role: "assistant", content: "second", refusal: null },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        }),
      );
      const res = await provider.complete(baseRequest);
      expect(res.text).toBe("first");
    });

    it("falls back to zero token counts when usage is absent", async () => {
      const { provider } = harness({}, completion({ usage: undefined }));
      const res = await provider.complete(baseRequest);
      expect(res.usage).toEqual({
        input_tokens: 0,
        output_tokens: 0,
        model: "gpt-4o-mini-2024-07-18",
      });
    });

    it("surfaces a length finish_reason so callers can detect truncation", async () => {
      const { provider } = harness(
        {},
        completion({
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "trunc", refusal: null },
              finish_reason: "length",
              logprobs: null,
            },
          ],
        }),
      );
      const res = await provider.complete(baseRequest);
      expect(res.stop_reason).toBe("length");
    });
  });

  describe("completeStructured", () => {
    const jsonCompletion = (content: string | null, overrides: Record<string, unknown> = {}) =>
      completion({
        choices: [
          {
            index: 0,
            message: { role: "assistant", content, refusal: null },
            finish_reason: "stop",
            logprobs: null,
          },
        ],
        ...overrides,
      });

    it("requests strict json_schema mode so the API enforces the schema", async () => {
      const { provider, sentParams } = harness({}, jsonCompletion('{"color":"green"}'));
      await provider.completeStructured(baseStructuredRequest);
      expect(sentParams().response_format).toEqual({
        type: "json_schema",
        json_schema: {
          name: "color_preference",
          description: "The user's stated color preference.",
          schema: baseStructuredRequest.schema,
          strict: true,
        },
      });
    });

    it("defaults temperature to 0, not the 0.2 used by complete", async () => {
      const { provider, sentParams } = harness({}, jsonCompletion("{}"));
      await provider.completeStructured(baseStructuredRequest);
      expect(sentParams().temperature).toBe(0);
    });

    it("honours an explicit temperature", async () => {
      const { provider, sentParams } = harness({}, jsonCompletion("{}"));
      await provider.completeStructured({ ...baseStructuredRequest, temperature: 0.7 });
      expect(sentParams().temperature).toBe(0.7);
    });

    it("parses the response text into a typed value", async () => {
      const { provider } = harness({}, jsonCompletion('{"color":"green","confidence":0.9}'));
      interface ColorPref {
        color: string;
        confidence: number;
      }
      const res = await provider.completeStructured<ColorPref>(baseStructuredRequest);
      expect(res.value).toEqual({ color: "green", confidence: 0.9 });
    });

    it("yields an empty object when the choice carries a null content", async () => {
      const { provider } = harness({}, jsonCompletion(null));
      const res = await provider.completeStructured<Record<string, never>>(baseStructuredRequest);
      expect(res.value).toEqual({});
    });

    it("yields an empty object when the API returns no choices", async () => {
      const { provider } = harness({}, completion({ choices: [] }));
      const res = await provider.completeStructured<Record<string, never>>(baseStructuredRequest);
      expect(res.value).toEqual({});
      expect(res.stop_reason).toBeUndefined();
    });

    it("carries usage and stop_reason through alongside the value", async () => {
      const { provider } = harness(
        {},
        jsonCompletion('{"color":"green"}', {
          usage: { prompt_tokens: 31, completion_tokens: 5, total_tokens: 36 },
        }),
      );
      const res = await provider.completeStructured<{ color: string }>(baseStructuredRequest);
      expect(res.usage).toEqual({
        input_tokens: 31,
        output_tokens: 5,
        model: "gpt-4o-mini-2024-07-18",
      });
      expect(res.stop_reason).toBe("stop");
    });

    it("rejects when the response text is not valid JSON", async () => {
      const { provider } = harness({}, jsonCompletion("sorry, I cannot"));
      await expect(provider.completeStructured(baseStructuredRequest)).rejects.toThrow(SyntaxError);
    });
  });
});
