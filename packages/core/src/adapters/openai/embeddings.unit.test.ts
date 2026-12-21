import OpenAI from "openai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAIEmbeddingService } from "./embeddings.js";

/**
 * Hermetic companion to `embeddings.test.ts`, which drives the same class
 * against the live embeddings API and is skipped wherever `OPENAI_API_KEY` is
 * absent. The live suite proves the vectors come back 1536-dim and
 * semantically sane; these tests pin the logic wrapped around that call —
 * request shape, the 2048-input batching, index-based reordering, and the
 * retry ladder — none of which the live suite can provoke on demand.
 */

type CreateParams = OpenAI.Embeddings.EmbeddingCreateParams;

/** An embeddings response whose vectors are returned in `index` order. */
function embeddingResponse(vectors: number[][], startIndex = 0): OpenAI.Embeddings.CreateEmbeddingResponse {
  return {
    object: "list",
    model: "text-embedding-3-small",
    data: vectors.map((embedding, i) => ({
      object: "embedding",
      index: startIndex + i,
      embedding,
    })),
    usage: { prompt_tokens: 1, total_tokens: 1 },
  } as unknown as OpenAI.Embeddings.CreateEmbeddingResponse;
}

/** Builds a service whose SDK client is stubbed out, plus the stub itself. */
function harness(config: ConstructorParameters<typeof OpenAIEmbeddingService>[0] = {}) {
  const svc = new OpenAIEmbeddingService({ apiKey: "sk-test", ...config });
  const create = vi.spyOn(svc["client"].embeddings, "create");
  /** The params the adapter passed on call `n`. */
  const sentParams = (n = 0): CreateParams => create.mock.calls[n]![0] as CreateParams;
  return { svc, create, sentParams };
}

function apiError(status: number): InstanceType<typeof OpenAI.APIError> {
  return new OpenAI.APIError(status, undefined, `http ${status}`, undefined);
}

describe("OpenAIEmbeddingService", () => {
  it("reports its identity, including the model, via the `type` field", () => {
    const { svc } = harness();
    expect(svc.type).toBe("openai:text-embedding-3-small");
  });

  it("disables the SDK's own retries so the adapter owns the backoff", () => {
    const { svc } = harness();
    expect(svc["client"].maxRetries).toBe(0);
  });

  it("defaults the per-request timeout to 15s and honours an override", () => {
    expect(harness().svc["client"].timeout).toBe(15_000);
    expect(harness({ apiKey: "k", timeoutMs: 2_000 }).svc["client"].timeout).toBe(2_000);
  });

  it("throws when neither an apiKey nor OPENAI_API_KEY is available", () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "";
    try {
      expect(() => new OpenAIEmbeddingService()).toThrow(/OPENAI_API_KEY/);
    } finally {
      process.env.OPENAI_API_KEY = saved;
    }
  });

  it("falls back to OPENAI_API_KEY when no apiKey is configured", () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-from-env";
    try {
      expect(new OpenAIEmbeddingService()["client"].apiKey).toBe("sk-from-env");
    } finally {
      process.env.OPENAI_API_KEY = saved;
    }
  });

  describe("embed", () => {
    it("requests the 1536-dim text-embedding-3-small vector for one input", async () => {
      const { svc, create, sentParams } = harness();
      create.mockResolvedValue(embeddingResponse([[0.1, 0.2]]) as never);
      await svc.embed("pgvector with the HNSW index");
      expect(create).toHaveBeenCalledOnce();
      expect(sentParams()).toEqual({
        model: "text-embedding-3-small",
        input: ["pgvector with the HNSW index"],
        dimensions: 1536,
      });
    });

    it("unwraps the single vector out of the batch result", async () => {
      const { svc, create } = harness();
      create.mockResolvedValue(embeddingResponse([[0.1, 0.2, 0.3]]) as never);
      await expect(svc.embed("hi")).resolves.toEqual([0.1, 0.2, 0.3]);
    });
  });

  describe("embedBatch", () => {
    it("sends every input in a single request when under the batch cap", async () => {
      const { svc, create, sentParams } = harness();
      create.mockResolvedValue(embeddingResponse([[1], [2], [3]]) as never);
      const vs = await svc.embedBatch(["dog", "cat", "pnpm"]);
      expect(create).toHaveBeenCalledOnce();
      expect(sentParams().input).toEqual(["dog", "cat", "pnpm"]);
      expect(vs).toEqual([[1], [2], [3]]);
    });

    it("places each vector by its reported index, not its arrival order", async () => {
      const { svc, create } = harness();
      // The API is free to return items out of order; `index` is authoritative.
      create.mockResolvedValue({
        object: "list",
        model: "text-embedding-3-small",
        data: [
          { object: "embedding", index: 2, embedding: [3] },
          { object: "embedding", index: 0, embedding: [1] },
          { object: "embedding", index: 1, embedding: [2] },
        ],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      } as never);
      await expect(svc.embedBatch(["a", "b", "c"])).resolves.toEqual([[1], [2], [3]]);
    });

    it("returns [] for no inputs without calling the API", async () => {
      const { svc, create } = harness();
      await expect(svc.embedBatch([])).resolves.toEqual([]);
      expect(create).not.toHaveBeenCalled();
    });

    it("still uses one request at exactly the 2048-input cap", async () => {
      const { svc, create, sentParams } = harness();
      const texts = Array.from({ length: 2048 }, (_, i) => `t${i}`);
      create.mockResolvedValue(embeddingResponse(texts.map((_, i) => [i])) as never);
      await svc.embedBatch(texts);
      expect(create).toHaveBeenCalledOnce();
      expect(sentParams().input).toHaveLength(2048);
    });

    it("splits past the cap into successive 2048-input requests", async () => {
      const { svc, create, sentParams } = harness();
      const texts = Array.from({ length: 2049 }, (_, i) => `t${i}`);
      create
        .mockResolvedValueOnce(embeddingResponse(Array.from({ length: 2048 }, (_, i) => [i])) as never)
        .mockResolvedValueOnce(embeddingResponse([[2048]]) as never);
      const vs = await svc.embedBatch(texts);
      expect(create).toHaveBeenCalledTimes(2);
      expect(sentParams(0).input).toHaveLength(2048);
      expect(sentParams(1).input).toEqual(["t2048"]);
      // Chunk offsets are applied, so the tail lands at the end of the result.
      expect(vs).toHaveLength(2049);
      expect(vs[0]).toEqual([0]);
      expect(vs[2047]).toEqual([2047]);
      expect(vs[2048]).toEqual([2048]);
    });
  });

  describe("retry ladder", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /**
     * Drives the adapter's sleeps to completion under fake timers. Handlers
     * are attached in the same tick the promise is created, so a rejection
     * that lands before the clock is advanced is never seen as unhandled —
     * an unhandled rejection here would abort vitest's coverage reporter.
     */
    function settle<T>(p: Promise<T>): Promise<T> {
      const outcome = p.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      return (async () => {
        await vi.runAllTimersAsync();
        const result = await outcome;
        if (result.ok) return result.value;
        throw result.error;
      })();
    }

    it("retries a 429 and returns the eventual success", async () => {
      const { svc, create } = harness();
      create
        .mockRejectedValueOnce(apiError(429))
        .mockResolvedValueOnce(embeddingResponse([[1]]) as never);
      await expect(settle(svc.embedBatch(["a"]))).resolves.toEqual([[1]]);
      expect(create).toHaveBeenCalledTimes(2);
    });

    it("retries a 500 and returns the eventual success", async () => {
      const { svc, create } = harness();
      create
        .mockRejectedValueOnce(apiError(500))
        .mockResolvedValueOnce(embeddingResponse([[1]]) as never);
      await expect(settle(svc.embedBatch(["a"]))).resolves.toEqual([[1]]);
      expect(create).toHaveBeenCalledTimes(2);
    });

    it.each(["ENOTFOUND api.openai.com", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"])(
      "retries the transient network error %s",
      async (msg) => {
        const { svc, create } = harness();
        create
          .mockRejectedValueOnce(new Error(msg))
          .mockResolvedValueOnce(embeddingResponse([[1]]) as never);
        await expect(settle(svc.embedBatch(["a"]))).resolves.toEqual([[1]]);
        expect(create).toHaveBeenCalledTimes(2);
      },
    );

    it("gives up after 3 attempts and throws the last error", async () => {
      const { svc, create } = harness();
      create.mockRejectedValue(apiError(503));
      await expect(settle(svc.embedBatch(["a"]))).rejects.toThrow(/http 503/);
      expect(create).toHaveBeenCalledTimes(3);
    });

    it("does not retry a 400 — a malformed request will never succeed", async () => {
      const { svc, create } = harness();
      create.mockRejectedValue(apiError(400));
      await expect(settle(svc.embedBatch(["a"]))).rejects.toThrow(/http 400/);
      expect(create).toHaveBeenCalledOnce();
    });

    it("does not retry a 401 — a bad key will never succeed", async () => {
      const { svc, create } = harness();
      create.mockRejectedValue(apiError(401));
      await expect(settle(svc.embedBatch(["a"]))).rejects.toThrow(/http 401/);
      expect(create).toHaveBeenCalledOnce();
    });

    it("does not retry a non-API error with an unrecognized message", async () => {
      const { svc, create } = harness();
      create.mockRejectedValue(new Error("TypeError: bad input"));
      await expect(settle(svc.embedBatch(["a"]))).rejects.toThrow(/bad input/);
      expect(create).toHaveBeenCalledOnce();
    });

    it("does not retry an APIError that carries no status", async () => {
      const { svc, create } = harness();
      create.mockRejectedValue(new OpenAI.APIError(undefined, undefined, "no status", undefined));
      await expect(settle(svc.embedBatch(["a"]))).rejects.toThrow(/no status/);
      expect(create).toHaveBeenCalledOnce();
    });

    it("does not retry — and does not itself throw on — a non-Error rejection", async () => {
      const { svc, create } = harness();
      create.mockRejectedValue("a bare string, not an Error");
      await expect(settle(svc.embedBatch(["a"]))).rejects.toBe("a bare string, not an Error");
      expect(create).toHaveBeenCalledOnce();
    });

    it("backs off 200ms before the first retry and 1s before the second", async () => {
      const { svc, create } = harness();
      create
        .mockRejectedValueOnce(apiError(500))
        .mockRejectedValueOnce(apiError(500))
        .mockResolvedValueOnce(embeddingResponse([[1]]) as never);

      const p = svc.embedBatch(["a"]);
      await vi.advanceTimersByTimeAsync(0);
      expect(create).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(199);
      expect(create).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(create).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(999);
      expect(create).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(create).toHaveBeenCalledTimes(3);

      await expect(p).resolves.toEqual([[1]]);
    });

    it("retries a failing chunk without resending the chunks already done", async () => {
      const { svc, create, sentParams } = harness();
      const texts = Array.from({ length: 2049 }, (_, i) => `t${i}`);
      create
        .mockResolvedValueOnce(embeddingResponse(Array.from({ length: 2048 }, (_, i) => [i])) as never)
        .mockRejectedValueOnce(apiError(429))
        .mockResolvedValueOnce(embeddingResponse([[2048]]) as never);
      const vs = await settle(svc.embedBatch(texts));
      expect(create).toHaveBeenCalledTimes(3);
      // The retry re-sends only the tail chunk.
      expect(sentParams(1).input).toEqual(["t2048"]);
      expect(sentParams(2).input).toEqual(["t2048"]);
      expect(vs[2048]).toEqual([2048]);
    });
  });
});
