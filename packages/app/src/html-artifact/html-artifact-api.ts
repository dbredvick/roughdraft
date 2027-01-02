import { openLiveEvents } from "../live-events";
import type { ArtifactPart, ElementAnchor } from "./artifact-protocol";

// Mirrors packages/server/src/html-review.ts. The sidecar file on disk is the
// source of truth; the app only ever holds a copy returned by the server.

export interface HtmlReviewReply {
  id: string;
  body: string;
  by: string;
  at: string;
}

export interface HtmlReviewThread {
  id: string;
  body: string;
  by: string;
  at: string;
  status: "open" | "resolved";
  resolvedAt?: string;
  resolvedBy?: string;
  resolution?: string;
  anchor: ElementAnchor | null;
  replies: HtmlReviewReply[];
}

/** The last time the reviewer finished a round, and the page they saw. */
export interface HtmlReviewRound {
  round: number;
  at: string;
  parts: ArtifactPart[] | null;
  outsidePartsHash?: string;
  threads: Array<{ id: string; status: "open" | "resolved"; replies: number }>;
}

export interface HtmlReview {
  format: "roughdraft-html-review";
  version: 1;
  artifact: string;
  threads: HtmlReviewThread[];
  lastReview?: HtmlReviewRound;
  submissionStatus?: "sent" | "saved" | "approved";
}

export interface HtmlArtifact {
  path: string;
  title: string;
  version: string;
  frameUrl: string;
  reviewPath: string;
  review: HtmlReview;
}

export interface HtmlArtifactChange {
  kind: "artifact" | "review";
  exists: boolean;
  version: string;
}

export class HtmlArtifactRequestError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HtmlArtifactRequestError";
    this.status = status;
  }
}

export function createHtmlArtifactClient(
  projectPath: string,
  relativePath: string,
) {
  const query = new URLSearchParams({ projectPath, path: relativePath });
  const url = (route: string) => `${route}?${query.toString()}`;

  async function send<T>(route: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url(route), {
      ...init,
      headers: init?.body
        ? { "Content-Type": "application/json", ...init.headers }
        : init?.headers,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new HtmlArtifactRequestError(
        response.status,
        typeof payload?.error === "string"
          ? payload.error
          : `Request failed: ${response.status}`,
      );
    }
    return payload as T;
  }

  const threadRoute = (id: string, suffix = "") =>
    `/api/html-artifact/threads/${encodeURIComponent(id)}${suffix}`;

  return {
    load: () => send<HtmlArtifact>("/api/html-artifact"),

    addThread: (body: string, anchor: ElementAnchor | null) =>
      send<{ thread: HtmlReviewThread; review: HtmlReview }>(
        "/api/html-artifact/threads",
        { method: "POST", body: JSON.stringify({ body, anchor }) },
      ),

    editThread: (threadId: string, previousBody: string, body: string) =>
      send<{ thread: HtmlReviewThread; review: HtmlReview }>(
        threadRoute(threadId),
        {
          method: "PATCH",
          body: JSON.stringify({ previousBody, body }),
        },
      ),

    reply: (threadId: string, body: string) =>
      send<{ review: HtmlReview }>(threadRoute(threadId, "/replies"), {
        method: "POST",
        body: JSON.stringify({ body }),
      }),

    setResolved: (threadId: string, resolved: boolean) =>
      send<{ review: HtmlReview }>(threadRoute(threadId, "/status"), {
        method: "POST",
        body: JSON.stringify({ resolved }),
      }),

    deleteThread: (threadId: string) =>
      send<{ review: HtmlReview }>(threadRoute(threadId), {
        method: "DELETE",
      }),

    watch(onChange: (change?: HtmlArtifactChange) => void): () => void {
      const source = openLiveEvents(url("/api/html-artifact/events"));
      source.addEventListener("connected", () => onChange());
      source.addEventListener("change", (event) => {
        try {
          onChange(JSON.parse(event.data));
        } catch (error) {
          console.error("Failed to read HTML artifact change event:", error);
        }
      });
      return () => source.close();
    },
  };
}

export type HtmlArtifactClient = ReturnType<typeof createHtmlArtifactClient>;

/** Pin number shown on the page and in the rail: c3 -> 3. */
export function threadNumber(thread: Pick<HtmlReviewThread, "id">): string {
  return thread.id.replace(/^c/, "");
}
