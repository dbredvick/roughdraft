import { describe, expect, it } from "vitest";
import type { HtmlReviewThread } from "./html-artifact-api";
import {
  compareParts,
  summarizeRound,
  threadRoundStatus,
} from "./review-rounds";

const part = (id: string, hash: string, label = id) => ({
  id,
  tag: "section",
  label,
  hash,
});

// c1 was open with one reply when the reviewer pressed I'm done.
const lastReview = {
  round: 1,
  at: "2026-12-05T12:00:00.000Z",
  parts: [],
  threads: [{ id: "c1", status: "open" as const, replies: 1 }],
};

const earlier = {
  id: "r0",
  body: "Hm",
  by: "user",
  at: "2026-12-05T11:51:00Z",
};

function thread(overrides: Partial<HtmlReviewThread>): HtmlReviewThread {
  return {
    id: "c1",
    body: "Cut this",
    by: "user",
    at: "2026-12-05T11:50:00.000Z",
    status: "open",
    anchor: null,
    replies: [earlier],
    ...overrides,
  };
}

describe("compareParts", () => {
  it("sorts the page's ids into changed, new and removed", () => {
    const changes = compareParts(
      [part("goals", "1"), part("opt-a", "2"), part("opt-b", "3")],
      [part("goals", "1"), part("opt-b", "9"), part("opt-c", "4")],
    );
    expect(changes.changed.map((item) => item.id)).toEqual(["opt-b"]);
    expect(changes.added.map((item) => item.id)).toEqual(["opt-c"]);
    expect(changes.removed.map((item) => item.id)).toEqual(["opt-a"]);
  });
});

describe("threadRoundStatus", () => {
  it("says a thread was answered when the agent replied after the round ended", () => {
    const answered = thread({
      replies: [
        earlier,
        { id: "r1", body: "Done", by: "Claude", at: "2026-12-05T12:05:00Z" },
      ],
    });
    expect(threadRoundStatus(answered, lastReview)).toBe("answered");
  });

  it("does not count the reviewer's own or earlier replies as an answer", () => {
    const own = thread({
      replies: [
        { id: "r0", body: "Old", by: "AI", at: "2026-12-05T11:55:00Z" },
        { id: "r1", body: "Also", by: "user", at: "2026-12-05T12:05:00Z" },
      ],
    });
    expect(threadRoundStatus(own, lastReview)).toBe("unanswered");
  });

  it("says a thread was resolved only when the agent resolved it this round", () => {
    // Hand-edited sidecars may have no resolvedAt; the round snapshot is enough.
    const byAgent = thread({ status: "resolved", resolvedBy: "AI" });
    const byReviewer = { ...byAgent, resolvedBy: "user" };
    const settledEarlier = {
      ...lastReview,
      threads: [{ id: "c1", status: "resolved" as const, replies: 1 }],
    };
    expect(threadRoundStatus(byAgent, lastReview)).toBe("resolved");
    expect(threadRoundStatus(byReviewer, lastReview)).toBeNull();
    expect(threadRoundStatus(byAgent, settledEarlier)).toBeNull();
  });

  it("leaves new comments and first rounds out of it", () => {
    expect(threadRoundStatus(thread({ id: "c2" }), lastReview)).toBeNull();
    expect(threadRoundStatus(thread({}), undefined)).toBeNull();
  });

  it("counts each kind for the round summary", () => {
    expect(
      summarizeRound(
        [
          thread({ id: "c1" }),
          thread({
            id: "c2",
            replies: [
              earlier,
              { id: "r1", body: "Why", by: "AI", at: "2026-12-05T12:01:00Z" },
            ],
          }),
          thread({ id: "c3", status: "resolved", resolvedBy: "AI" }),
          thread({ id: "c4" }),
        ],
        {
          ...lastReview,
          threads: ["c1", "c2", "c3"].map((id) => ({
            id,
            status: "open" as const,
            replies: 1,
          })),
        },
      ),
    ).toEqual({ answered: 1, resolved: 1, unanswered: 1 });
  });
});
