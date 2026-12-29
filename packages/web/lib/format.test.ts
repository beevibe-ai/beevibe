/**
 * The web-side display helpers. `deriveShortId` and the relative-time ladder
 * are core's and tested there; what's local to this module is the intent
 * unwrapping, the id-suffix token, and href construction — and `sessionHref`
 * has to agree with the short_id the api serializes or the links go dead.
 */
import { describe, expect, it } from "vitest";
import {
  deriveShortId,
  formatIntent,
  formatRelativeTime,
  formatReviewPolicy,
  idSuffix,
  sessionHref,
  shortId,
} from "./format";

describe("shortId", () => {
  it("prefixes the derived short id with a hash", () => {
    const id = "sess_kBpTkqiCbsB3";
    expect(shortId(id)).toBe(`#${deriveShortId(id)}`);
  });
});

describe("formatRelativeTime", () => {
  const now = new Date("2026-03-01T12:00:00.000Z");

  it("renders a just-written timestamp as 'just now'", () => {
    expect(formatRelativeTime(new Date("2026-03-01T11:59:55.000Z"), now)).toBe("just now");
  });

  it.each([
    ["2026-03-01T11:58:00.000Z", "2m ago"],
    ["2026-03-01T09:00:00.000Z", "3h ago"],
    ["2026-02-26T12:00:00.000Z", "3d ago"],
  ])("appends the ' ago' suffix to %s", (iso, expected) => {
    expect(formatRelativeTime(iso, now)).toBe(expected);
  });
});

describe("formatIntent", () => {
  it("labels a self-closing task wrapper as a lifecycle reminder", () => {
    expect(formatIntent('<task id="task_abc"/>')).toBe("Lifecycle reminder");
  });

  it("tolerates surrounding whitespace on the self-closing form", () => {
    expect(formatIntent('  \n<task id="task_abc"/>  ')).toBe("Lifecycle reminder");
  });

  it("returns only the title block from a wrapped task intent", () => {
    const intent = '<task id="task_abc">Ship the parser\n\nLong description here.</task>';
    expect(formatIntent(intent)).toBe("Ship the parser");
  });

  it("returns the whole body when the wrapper holds no blank-line break", () => {
    expect(formatIntent('<task id="task_abc">Just a title</task>')).toBe("Just a title");
  });

  it("keeps single newlines inside the first block", () => {
    const intent = '<task id="task_abc">Line one\nLine two\n\nDescription</task>';
    expect(formatIntent(intent)).toBe("Line one\nLine two");
  });

  it("passes an unwrapped chat intent through unchanged", () => {
    expect(formatIntent("what's the status of the parser work?")).toBe(
      "what's the status of the parser work?",
    );
  });

  it("leaves a half-open wrapper alone rather than guessing", () => {
    expect(formatIntent('<task id="task_abc">no closing tag')).toBe(
      '<task id="task_abc">no closing tag',
    );
  });

  it("returns an empty string for an empty wrapper", () => {
    expect(formatIntent('<task id="task_abc"></task>')).toBe("");
  });
});

describe("idSuffix", () => {
  it("strips the typed-id prefix", () => {
    expect(idSuffix("agent_kBpTkqiCbsB3")).toBe("kBpTkqiCbsB3");
  });

  it("keeps everything after the FIRST underscore", () => {
    expect(idSuffix("bv_u_abcdef")).toBe("u_abcdef");
  });

  it("falls back to the whole id when there is no underscore", () => {
    expect(idSuffix("kBpTkqiCbsB3")).toBe("kBpTkqiCbsB3");
  });

  it("falls back to the whole id when the suffix would be empty", () => {
    expect(idSuffix("agent_")).toBe("agent_");
  });
});

describe("sessionHref", () => {
  it("links to the standalone session route by short id", () => {
    const sid = "sess_kBpTkqiCbsB3";
    expect(sessionHref(sid)).toBe(`/sessions/${deriveShortId(sid)}`);
  });

  it("nests under the task route when a task id is supplied", () => {
    const sid = "sess_kBpTkqiCbsB3";
    expect(sessionHref(sid, "task_abc")).toBe(`/tasks/task_abc/sessions/${deriveShortId(sid)}`);
  });

  it("treats an empty task id as absent", () => {
    const sid = "sess_kBpTkqiCbsB3";
    expect(sessionHref(sid, "")).toBe(`/sessions/${deriveShortId(sid)}`);
  });
});

describe("formatReviewPolicy", () => {
  it("renders the require_human sentinel as prose", () => {
    expect(formatReviewPolicy("require_human")).toBe("require human");
  });

  it.each([["auto_done"], [null], [undefined], ["anything_else"]])(
    "renders %p as auto-done",
    (policy) => {
      expect(formatReviewPolicy(policy)).toBe("auto-done");
    },
  );
});
