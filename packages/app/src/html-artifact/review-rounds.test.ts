import { describe, expect, it } from "vitest";
import type { HtmlReviewThread } from "./html-artifact-api";
import {
  changeExcerpts,
  compareParts,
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

const child = (id: string, parent: string, hash = "1") => ({
  ...part(id, hash),
  parent,
});

describe("changeExcerpts", () => {
  it.each([
    ["a long URL", `See https://example.com/${"a".repeat(300)}`],
    ["text with no spaces at all", "a".repeat(300)],
  ])("shows an edit late in %s", (_where, shared) => {
    const excerpts = changeExcerpts(`${shared}old`, `${shared}new`);
    expect(excerpts?.before).toMatch(/old$/);
    expect(excerpts?.after).toMatch(/new$/);
  });

  it("starts at a whole word when one is near the edit", () => {
    const shared = "word ".repeat(40);
    expect(
      changeExcerpts(`${shared}polling`, `${shared}streaming`)?.after,
    ).toMatch(/^…(word )+streaming$/);
  });
});

describe("compareParts", () => {
  it("reports a swap of two unchanged steps as a move", () => {
    const steps = ["step-1", "step-2", "step-3"].map((id) =>
      child(id, "order"),
    );
    const swapped = [steps[0], steps[2], steps[1]].filter(
      (item): item is (typeof steps)[number] => !!item,
    );
    const changes = compareParts(
      [child("order", ""), ...steps],
      [child("order", ""), ...swapped],
    );
    expect(changes.moved.map((item) => item.id)).toEqual(["step-3"]);
    expect(changes.changed).toEqual([]);
  });

  it("marks a moved section, not every item that moved with it", () => {
    const section = (name: string) => [
      child(name, ""),
      child(`${name}-a`, name),
      child(`${name}-b`, name),
    ];
    const changes = compareParts(
      [...section("goals"), ...section("risks")],
      [...section("risks"), ...section("goals")],
    );
    expect(changes.moved).toHaveLength(1);
  });

  it("reports an item moved into another section", () => {
    const changes = compareParts(
      [child("a", ""), child("x", "a"), child("b", "")],
      [child("a", ""), child("b", ""), child("x", "b")],
    );
    expect(changes.moved.map((item) => item.id)).toEqual(["x"]);
  });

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
});
