import { describe, expect, it } from "vitest";
import { TASK_STATUSES, type TaskStatus } from "./task.js";
import {
  TASK_LIFECYCLES,
  TASK_LIFECYCLE_OF,
  TASK_STATUSES_BY_LIFECYCLE,
  VISIBLE_TASK_LIFECYCLES,
  isArchivedTaskStatus,
  isTaskLifecycle,
  type TaskLifecycle,
} from "./task-lifecycle.js";

describe("TASK_LIFECYCLE_OF", () => {
  it("maps every TaskStatus to a known lane", () => {
    for (const status of TASK_STATUSES) {
      expect(TASK_LIFECYCLES, `status=${status}`).toContain(
        TASK_LIFECYCLE_OF[status],
      );
    }
  });

  it("keeps blocked out of in_review and failures out of done", () => {
    expect(TASK_LIFECYCLE_OF.blocked).toBe("blocked");
    expect(TASK_LIFECYCLE_OF.review).toBe("in_review");
    expect(TASK_LIFECYCLE_OF.done).toBe("done");
    expect(TASK_LIFECYCLE_OF.failed).toBe("archived");
    expect(TASK_LIFECYCLE_OF.cancelled).toBe("archived");
  });
});

describe("TASK_STATUSES_BY_LIFECYCLE", () => {
  it("is the exact inverse of TASK_LIFECYCLE_OF", () => {
    const seen: TaskStatus[] = [];
    for (const lane of TASK_LIFECYCLES) {
      for (const status of TASK_STATUSES_BY_LIFECYCLE[lane]) {
        expect(TASK_LIFECYCLE_OF[status], `status=${status}`).toBe(lane);
        seen.push(status);
      }
    }
    expect([...seen].sort()).toEqual([...TASK_STATUSES].sort());
  });

  it("partitions the statuses — no status in two lanes", () => {
    const counts = new Map<TaskStatus, number>();
    for (const lane of TASK_LIFECYCLES) {
      for (const status of TASK_STATUSES_BY_LIFECYCLE[lane]) {
        counts.set(status, (counts.get(status) ?? 0) + 1);
      }
    }
    expect([...counts.values()].every((n) => n === 1)).toBe(true);
  });

  it("has an entry for every lane, even an empty one", () => {
    for (const lane of TASK_LIFECYCLES) {
      expect(Array.isArray(TASK_STATUSES_BY_LIFECYCLE[lane])).toBe(true);
    }
  });
});

describe("VISIBLE_TASK_LIFECYCLES", () => {
  it("is TASK_LIFECYCLES without archived, in the same order", () => {
    expect([...VISIBLE_TASK_LIFECYCLES]).toEqual(
      TASK_LIFECYCLES.filter((l) => l !== "archived"),
    );
  });
});

describe("isArchivedTaskStatus", () => {
  it("is true for exactly failed + cancelled", () => {
    const archived = TASK_STATUSES.filter(isArchivedTaskStatus);
    expect([...archived].sort()).toEqual(["cancelled", "failed"]);
  });
});

describe("isTaskLifecycle", () => {
  it("accepts every lane key", () => {
    for (const lane of TASK_LIFECYCLES) expect(isTaskLifecycle(lane)).toBe(true);
  });

  it.each([undefined, null, "", "nonsense", 3, ["done"], {}])(
    "rejects %j",
    (value) => {
      expect(isTaskLifecycle(value)).toBe(false);
    },
  );

  it("narrows to TaskLifecycle", () => {
    const raw: unknown = "blocked";
    if (!isTaskLifecycle(raw)) throw new Error("expected a lane");
    const lane: TaskLifecycle = raw;
    expect(lane).toBe("blocked");
  });
});
