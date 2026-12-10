import { describe, expect, it } from "vitest";
import {
  formatIntent,
  formatRelativeTime,
  formatReviewPolicy,
  idSuffix,
  sessionHref,
  shortId,
} from "./format";

describe("shortId", () => {
  it("strips the type prefix and prepends '#'", () => {
    expect(shortId("sess_abc123def456")).toBe("#abc123");
    expect(shortId("agent_kBpTkqiCbsB3")).toBe("#kBpTkq");
  });

  it("is the same 6-char form the api serializes, so links resolve", () => {
    // deriveShortId decides both the api's `short_id` and this URL
    // fragment; the pair drifting apart produces dead links.
    expect(shortId("task_0123456789")).toBe("#012345");
  });

  it("passes through an id with no type prefix", () => {
    expect(shortId("abc123def")).toBe("#abc123");
  });
});

describe("formatRelativeTime", () => {
  const now = new Date("2026-06-01T12:00:00.000Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("renders the prose ' ago' suffix the web uses", () => {
    expect(formatRelativeTime(ago(2 * 60_000), now)).toBe("2m ago");
    expect(formatRelativeTime(ago(3 * 3600_000), now)).toBe("3h ago");
    expect(formatRelativeTime(ago(4 * 86_400_000), now)).toBe("4d ago");
  });

  it("drops the suffix for the sub-minute bucket", () => {
    expect(formatRelativeTime(ago(5_000), now)).toBe("just now");
  });

  it("accepts the ISO strings JSON responses actually carry", () => {
    expect(formatRelativeTime("2026-06-01T11:00:00.000Z", now)).toBe("1h ago");
  });

  it("renders an em dash for an unparseable value", () => {
    expect(formatRelativeTime("not a date", now)).toBe("—");
  });
});

describe("formatIntent", () => {
  it("unwraps a task-wrapped intent to its title block", () => {
    expect(
      formatIntent('<task id="task_abc">Ship the picker\n\nFull description here.</task>'),
    ).toBe("Ship the picker");
  });

  it("keeps a multi-line first block intact", () => {
    expect(formatIntent('<task id="task_abc">Line one\nLine two\n\nbody</task>')).toBe(
      "Line one\nLine two",
    );
  });

  it("labels the self-closing lifecycle-reminder form", () => {
    expect(formatIntent('<task id="task_abc"/>')).toBe("Lifecycle reminder");
    expect(formatIntent('  <task id="task_abc"/>  ')).toBe("Lifecycle reminder");
  });

  it("passes a chat intent (no wrapper) through unchanged", () => {
    expect(formatIntent("what did we decide about auth?")).toBe(
      "what did we decide about auth?",
    );
  });

  it("leaves a wrapper it can't match alone rather than half-stripping it", () => {
    // No id attribute → not the shape the session writer emits, so the
    // raw text is better than silently dropping the tag.
    const odd = "<task>no id attribute</task>";
    expect(formatIntent(odd)).toBe(odd);
  });

  it("renders an empty body as empty, not as the raw tag", () => {
    expect(formatIntent('<task id="task_abc"></task>')).toBe("");
  });
});

describe("idSuffix", () => {
  it("returns everything after the first underscore", () => {
    expect(idSuffix("agent_kBpTkqiCbsB3")).toBe("kBpTkqiCbsB3");
  });

  it("keeps later underscores — only the type prefix is dropped", () => {
    expect(idSuffix("agent_ab_cd")).toBe("ab_cd");
  });

  it("falls back to the whole id when there is no underscore", () => {
    expect(idSuffix("kBpTkqiCbsB3")).toBe("kBpTkqiCbsB3");
  });

  it("falls back to the whole id when the suffix would be empty", () => {
    expect(idSuffix("agent_")).toBe("agent_");
  });
});

describe("sessionHref", () => {
  it("links to the standalone session route without a task", () => {
    expect(sessionHref("sess_abc123def")).toBe("/sessions/abc123");
  });

  it("nests under the task route when a task id is given", () => {
    expect(sessionHref("sess_abc123def", "task_xyz")).toBe("/tasks/task_xyz/sessions/abc123");
  });

  it("uses the short form in the path, not the full session id", () => {
    expect(sessionHref("sess_abc123def")).not.toContain("sess_");
  });
});

describe("formatReviewPolicy", () => {
  it("labels the require_human sentinel", () => {
    expect(formatReviewPolicy("require_human")).toBe("require human");
  });

  it("labels everything else auto-done — including legacy null agents", () => {
    // Agents provisioned before PR #102 carry review_policy=null, which
    // TaskService treats exactly like auto_done.
    expect(formatReviewPolicy("auto_done")).toBe("auto-done");
    expect(formatReviewPolicy(null)).toBe("auto-done");
    expect(formatReviewPolicy(undefined)).toBe("auto-done");
    expect(formatReviewPolicy("")).toBe("auto-done");
  });
});
