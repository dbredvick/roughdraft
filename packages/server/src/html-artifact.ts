import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Express, Request, Response } from "express";
import {
  addHtmlReviewReply,
  addHtmlReviewThread,
  deleteHtmlReviewThread,
  HtmlReviewFileError,
  type HtmlReviewFile,
  htmlReviewPathFor,
  isHtmlArtifactPath,
  readHtmlReview,
  setHtmlReviewThreadStatus,
  updateHtmlReview,
} from "./html-review.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = path.resolve(__dirname, "../bridge/html-artifact-bridge.js");

export const ARTIFACT_FRAME_ROUTE = "/api/html-artifact/frame";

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
  review: HtmlReviewFile;
}

let cachedBridgeScript: string | null = null;

function bridgeScript(): string {
  cachedBridgeScript ??= fs.readFileSync(bridgePath, "utf8");
  return cachedBridgeScript;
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

export function artifactFrameUrl(
  projectDir: string,
  relativePath: string,
): string {
  const encodedPath = relativePath
    .split(/[\\/]/)
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
  return `${ARTIFACT_FRAME_ROUTE}/${encodeRoot(projectDir)}/${encodedPath}`;
}

/**
 * Puts the bridge first in <head> so it is in place before artifact scripts
 * run, without moving anything ahead of a doctype (which would flip the page
 * into quirks mode).
 */
export function injectBridge(html: string, script = bridgeScript()): string {
  const tag = `<script data-roughdraft-bridge>${script}</script>`;
  for (const pattern of [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i]) {
    const match = pattern.exec(html);
    if (match) {
      const end = match.index + match[0].length;
      return `${html.slice(0, end)}${tag}${html.slice(end)}`;
    }
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const end = doctype.index + doctype[0].length;
    return `${html.slice(0, end)}${tag}${html.slice(end)}`;
  }
  return `${tag}${html}`;
}

function titleFromHtml(html: string, fallback: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = match?.[1]?.replace(/\s+/g, " ").trim();
  return title || fallback;
}

function versionOf(filePath: string): string {
  try {
    const content = fs.readFileSync(filePath);
    const stats = fs.statSync(filePath);
    const hash = crypto.createHash("sha256").update(content).digest("hex");
    return `${stats.mtimeMs}:${stats.size}:${hash}`;
  } catch {
    return "missing";
  }
}

export function htmlArtifactPayload(
  target: ArtifactTarget,
): HtmlArtifactPayload {
  const html = fs.readFileSync(target.absolutePath, "utf8");
  return {
    path: target.relativePath,
    title: titleFromHtml(html, path.basename(target.relativePath)),
    version: versionOf(target.absolutePath),
    frameUrl: artifactFrameUrl(target.projectDir, target.relativePath),
    reviewPath: htmlReviewPathFor(target.absolutePath),
    review: readHtmlReview(target.absolutePath),
  };
}

function sendReviewError(res: Response, error: unknown): void {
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

    const reviewPath = htmlReviewPathFor(target.absolutePath);
    const watched: Array<[string, "artifact" | "review"]> = [
      [target.absolutePath, "artifact"],
      [reviewPath, "review"],
    ];
    const listeners = watched.map(([filePath, kind]) => {
      const listener = (current: fs.Stats, previous: fs.Stats) => {
        if (
          current.mtimeMs === previous.mtimeMs &&
          current.size === previous.size &&
          current.nlink === previous.nlink
        ) {
          return;
        }
        res.write(
          `event: change\ndata: ${JSON.stringify({
            kind,
            exists: current.nlink > 0,
            version: versionOf(filePath),
          })}\n\n`,
        );
      };
      fs.watchFile(filePath, { interval: 300 }, listener);
      return [filePath, listener] as const;
    });
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);

    req.on("close", () => {
      clearInterval(keepAlive);
      for (const [filePath, listener] of listeners) {
        fs.unwatchFile(filePath, listener);
      }
    });
  });

  app.post("/api/html-artifact/threads", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      const thread = updateHtmlReview(target.absolutePath, (review) =>
        addHtmlReviewThread(review, {
          body: req.body?.body,
          anchor: req.body?.anchor ?? null,
          by: "user",
        }),
      );
      res.status(201).json({
        thread,
        review: readHtmlReview(target.absolutePath),
      });
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  app.post("/api/html-artifact/threads/:id/replies", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      const reply = updateHtmlReview(target.absolutePath, (review) =>
        addHtmlReviewReply(review, {
          parentId: req.params.id,
          body: req.body?.body,
          by: "user",
        }),
      );
      res
        .status(201)
        .json({ reply, review: readHtmlReview(target.absolutePath) });
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  app.post("/api/html-artifact/threads/:id/status", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      const thread = updateHtmlReview(target.absolutePath, (review) =>
        setHtmlReviewThreadStatus(review, {
          targetId: req.params.id,
          resolved: req.body?.resolved === true,
          by: "user",
        }),
      );
      res.json({ thread, review: readHtmlReview(target.absolutePath) });
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  app.delete("/api/html-artifact/threads/:id", (req, res) => {
    const target = artifactTarget(req, res);
    if (!target) return;
    try {
      updateHtmlReview(target.absolutePath, (review) =>
        deleteHtmlReviewThread(review, req.params.id),
      );
      res.json({ review: readHtmlReview(target.absolutePath) });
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
      ? path.resolve(projectDir, relativePath)
      : null;
    const insideRoot =
      !!projectDir &&
      !!absolutePath &&
      !path.relative(projectDir, absolutePath).startsWith("..") &&
      !path.isAbsolute(path.relative(projectDir, absolutePath));

    // Artifacts may live in dot-directories such as `.context/`, but never
    // serve a dotfile itself (`.env`, `.npmrc`).
    if (
      !insideRoot ||
      !absolutePath ||
      path.basename(absolutePath).startsWith(".") ||
      !fs.existsSync(absolutePath) ||
      !fs.statSync(absolutePath).isFile()
    ) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }

    if (isHtmlArtifactPath(absolutePath)) {
      const html = fs.readFileSync(absolutePath, "utf8");
      res.type("html").send(injectBridge(html));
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
