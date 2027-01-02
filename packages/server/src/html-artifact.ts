import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Express, Request, Response } from "express";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import { watchFileVersion } from "./file-versions.js";
import { artifactSourceSnapshot } from "./html-artifact-parts.js";
import {
  addHtmlReviewReply,
  addHtmlReviewThread,
  deleteHtmlReviewThread,
  editHtmlReviewThread,
  type HtmlReviewFile,
  HtmlReviewFileError,
  htmlReviewForReader,
  htmlReviewPathFor,
  isHtmlArtifactPath,
  readHtmlReview,
  setHtmlReviewThreadStatus,
  updateHtmlReview,
} from "./html-review.js";
import { servableProjectFile } from "./project-files.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = path.resolve(__dirname, "../bridge/html-artifact-bridge.js");

const HTML_ARTIFACT_POLL_MS = 300;
const ARTIFACT_FRAME_ROUTE = "/api/html-artifact/frame";

/**
 * The sandbox every artifact document gets, whether it is loaded in
 * Roughdraft's iframe or opened directly. Without `allow-same-origin` the
 * document runs with an opaque origin: it cannot read Roughdraft's DOM,
 * storage, or API responses, and its requests carry `Origin: null`, which the
 * API rejects outright.
 */
export const ARTIFACT_SANDBOX =
  "allow-scripts allow-forms allow-modals allow-popups allow-downloads";

export interface ArtifactTarget {
  projectDir: string;
  relativePath: string;
  absolutePath: string;
}

export interface HtmlArtifactPayload {
  path: string;
  title: string;
  version: string;
  frameUrl: string;
  reviewPath: string;
  review: ReturnType<typeof htmlReviewForReader>;
}

let cachedBridgeScript: string | null = null;

export function htmlContentVersion(html: string): string {
  return crypto.createHash("sha256").update(html).digest("hex");
}

function reviewedHtml(
  absolutePath: string,
  review = readHtmlReview(absolutePath),
) {
  return review.submission?.html ?? fs.readFileSync(absolutePath, "utf8");
}

function bridgeScript(html: string): string {
  cachedBridgeScript ??= fs.readFileSync(bridgePath, "utf8");
  // IDs come from the artifact. Escape the HTML script terminator even inside a JS string.
  const snapshot = JSON.stringify({
    ...artifactSourceSnapshot(html),
    version: htmlContentVersion(html),
  }).replace(/</g, "\\u003c");
  return `(${cachedBridgeScript})(${snapshot});`;
}

function encodeRoot(projectDir: string): string {
  return Buffer.from(projectDir, "utf8").toString("base64url");
}

function decodeRoot(encoded: string): string | null {
  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    return path.isAbsolute(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function artifactFrameUrl({ projectDir, absolutePath }: ArtifactTarget) {
  const encodedPath = path
    .relative(projectDir, absolutePath)
    .split(path.sep)
    .map(encodeURIComponent)
    .join("/");
  return `${ARTIFACT_FRAME_ROUTE}/${encodeRoot(projectDir)}/${encodedPath}`;
}

/**
 * Puts the bridge first in <head> so it is in place before artifact scripts
 * run, without moving anything ahead of a doctype (which would flip the page
 * into quirks mode).
 */
export function injectBridge(
  html: string,
  script = bridgeScript(html),
): string {
  const tag = `<script data-roughdraft-bridge>${script}</script>`;
  const end = endOfHeadStart(html);
  return `${html.slice(0, end)}${tag}${html.slice(end)}`;
}

/**
 * Where the head's content starts in the file. The parser decides, because a
 * comment or a script can contain `<head>` too. It supplies an element the
 * file leaves out, but then there is no tag to find.
 */
function endOfHeadStart(html: string): number {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const root = document.childNodes.find((node) => node.nodeName === "html") as
    | DefaultTreeAdapterTypes.Element
    | undefined;
  const head = root?.childNodes.find((node) => node.nodeName === "head") as
    | DefaultTreeAdapterTypes.Element
    | undefined;
  const doctype = document.childNodes.find(
    (node) => node.nodeName === "#documentType",
  );
  return (
    head?.sourceCodeLocation?.startTag?.endOffset ??
    root?.sourceCodeLocation?.startTag?.endOffset ??
    doctype?.sourceCodeLocation?.endOffset ??
    0
  );
}

function titleFromHtml(html: string, fallback: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = match?.[1]?.replace(/\s+/g, " ").trim();
  return title || fallback;
}

function htmlArtifactPayload(target: ArtifactTarget): HtmlArtifactPayload {
  const review = readHtmlReview(target.absolutePath);
  const html = reviewedHtml(target.absolutePath, review);
  return {
    path: target.relativePath,
    title: titleFromHtml(html, path.basename(target.relativePath)),
    version: htmlContentVersion(html),
    frameUrl: artifactFrameUrl(target),
    reviewPath: htmlReviewPathFor(target.absolutePath),
    review: htmlReviewForReader(review),
  };
}

class HtmlReviewSubmittedError extends Error {}

function updateReviewerReview<T>(
  artifactPath: string,
  update: (review: HtmlReviewFile) => { review: HtmlReviewFile; result: T },
): T {
  return updateHtmlReview(artifactPath, (review) => {
    if (review.submission) {
      throw new HtmlReviewSubmittedError(
        "This review has already been submitted. You can comment when the draft reopens.",
      );
    }
    return update(review);
  });
}

function sendReviewError(res: Response, error: unknown): void {
  if (error instanceof HtmlReviewSubmittedError) {
    res.status(409).json({ error: error.message });
    return;
  }
  if (error instanceof HtmlReviewFileError) {
    res.status(422).json({ error: error.message });
    return;
  }
  throw error;
}

function setFrameHeaders(res: Response): void {
  res.setHeader("Content-Security-Policy", `sandbox ${ARTIFACT_SANDBOX}`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Artifact requests to CDNs would otherwise leak local file paths.
  res.setHeader("Referrer-Policy", "no-referrer");
}

export function registerHtmlArtifactRoutes(
  app: Express,
  resolveTarget: (req: Request, res: Response) => ArtifactTarget | null,
): void {
  function artifactTarget(req: Request, res: Response): ArtifactTarget | null {
    const target = resolveTarget(req, res);
    if (!target) return null;
    if (!isHtmlArtifactPath(target.absolutePath)) {
      res.status(404).json({ error: "HTML artifact not found" });
      return null;
    }
    return target;
  }

  app.get("/api/html-artifact", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      res.json(htmlArtifactPayload(target));
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  app.get("/api/html-artifact/events", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    res.write("retry: 1000\n\n");
    res.write("event: connected\ndata: {}\n\n");

    const watch = (filePath: string, kind: "artifact" | "review") =>
      watchFileVersion(filePath, HTML_ARTIFACT_POLL_MS, (version) => {
        res.write(
          `event: change\ndata: ${JSON.stringify({
            kind,
            exists: version !== null,
            version: version ?? "missing",
          })}\n\n`,
        );
      });
    const stopWatchingArtifact = watch(target.absolutePath, "artifact");
    // Usually not there until the first comment.
    const stopWatchingReview = watch(
      htmlReviewPathFor(target.absolutePath),
      "review",
    );
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);

    req.on("close", () => {
      clearInterval(keepAlive);
      stopWatchingArtifact();
      stopWatchingReview();
    });
  });

  app.post("/api/html-artifact/threads", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      const thread = updateReviewerReview(target.absolutePath, (review) =>
        addHtmlReviewThread(review, {
          body: req.body?.body,
          anchor: req.body?.anchor ?? null,
          by: "user",
        }),
      );
      res.status(201).json({
        thread,
        review: htmlReviewForReader(readHtmlReview(target.absolutePath)),
      });
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  app.post("/api/html-artifact/threads/:id/replies", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      const reply = updateReviewerReview(target.absolutePath, (review) =>
        addHtmlReviewReply(review, {
          parentId: req.params.id,
          body: req.body?.body,
          by: "user",
        }),
      );
      res.status(201).json({
        reply,
        review: htmlReviewForReader(readHtmlReview(target.absolutePath)),
      });
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  app.post("/api/html-artifact/threads/:id/status", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      const thread = updateReviewerReview(target.absolutePath, (review) =>
        setHtmlReviewThreadStatus(review, {
          targetId: req.params.id,
          resolved: req.body?.resolved === true,
          by: "user",
        }),
      );
      res.json({
        thread,
        review: htmlReviewForReader(readHtmlReview(target.absolutePath)),
      });
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  app.patch("/api/html-artifact/threads/:id", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      const thread = updateReviewerReview(target.absolutePath, (review) =>
        editHtmlReviewThread(review, {
          id: req.params.id,
          body: req.body?.body,
          previousBody: req.body?.previousBody,
        }),
      );
      res.json({
        thread,
        review: htmlReviewForReader(readHtmlReview(target.absolutePath)),
      });
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  app.delete("/api/html-artifact/threads/:id", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      updateReviewerReview(target.absolutePath, (review) =>
        deleteHtmlReviewThread(review, req.params.id),
      );
      res.json({
        review: htmlReviewForReader(readHtmlReview(target.absolutePath)),
      });
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  // The artifact itself, and anything it references by relative URL, served
  // from the artifact's own directory tree under a sandboxing CSP.
  app.get(`${ARTIFACT_FRAME_ROUTE}/:root/*rest`, (req, res) => {
    setFrameHeaders(res);
    const projectDir = decodeRoot(String(req.params.root));
    const rest = (req.params as { rest?: string[] | string }).rest;
    const relativePath = Array.isArray(rest) ? rest.join("/") : (rest ?? "");
    const absolutePath = projectDir
      ? servableProjectFile(projectDir, relativePath)
      : null;
    if (!absolutePath) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }

    if (isHtmlArtifactPath(absolutePath)) {
      try {
        res.type("html").send(injectBridge(reviewedHtml(absolutePath)));
      } catch (error) {
        sendReviewError(res, error);
      }
      return;
    }

    res.sendFile(absolutePath, { dotfiles: "allow" });
  });
}

/**
 * Requests from an opaque-origin document (a sandboxed artifact, or anything
 * an artifact opens or navigates to) carry `Origin: null`. Nothing legitimate
 * talks to the Roughdraft API that way, so refuse it before any route runs.
 */
export function rejectOpaqueOriginRequests(
  req: Request,
  res: Response,
  next: () => void,
): void {
  if (req.headers.origin === "null") {
    res.status(403).json({
      error: "Roughdraft API requests from sandboxed documents are refused.",
    });
    return;
  }
  next();
}
