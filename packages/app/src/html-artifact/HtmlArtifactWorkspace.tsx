import {
  AlertTriangle,
  ArrowLeft,
  Loader2,
  MessageSquarePlus,
  MessagesSquare,
  Monitor,
  Smartphone,
  Tablet,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "../components/ui/sheet";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group";
import { cn } from "../lib/utils";
import {
  buildReviewHandoffCopyMessage,
  ReviewHandoffControl,
  ReviewNotReadyError,
  unfinishedTextError,
  writePlainTextToClipboard,
} from "../ReviewHandoffControl";
import type { CompleteReviewOptions, StorageBackend } from "../storage";
import type { UnfinishedText } from "../unsaved-text";
import { ArtifactCommentRail } from "./ArtifactCommentRail";
import { ArtifactFrame, type CommentDraft } from "./ArtifactFrame";
import { ArtifactRoundChanges } from "./ArtifactRoundChanges";
import {
  type AnchorPosition,
  type ArtifactSnapshot,
  type FrameRect,
  type FrameSelection,
  PART_TRACKING_PREFIX,
  parseFrameMessage,
  postToFrame,
} from "./artifact-protocol";
import {
  createHtmlArtifactClient,
  type HtmlArtifact,
  HtmlArtifactRequestError,
  type HtmlReview,
} from "./html-artifact-api";
import {
  compareParts,
  type ThreadRoundStatus,
  threadRoundStatus,
} from "./review-rounds";

const DRAFT_TRACKING_ID = "__draft";
// How long Done Reviewing waits for a fresh description of the page before it
// uses the one the page gave when it loaded.
const PARTS_REQUEST_TIMEOUT_MS = 1_000;
// Below this the rail moves into a sheet so the artifact keeps the width.
const WIDE_LAYOUT_QUERY = "(min-width: 768px)";
// How long a newly loaded document has to announce itself before Roughdraft
// concludes the frame left the artifact for a page without the bridge.
const FRAME_ANNOUNCE_TIMEOUT_MS = 1_000;
// How long a page can take to load before the reviewer is told that this is
// what the review is waiting for.
const SLOW_LOAD_MS = 2_000;
// The stage draws a 1px border around the frame; add it back so the artifact
// itself is exactly the preset width (390px means window.innerWidth === 390).
const STAGE_BORDER_PX = 2;
// Agent-written artifacts are usually responsive, so the reviewer can see
// (and pin comments on) the tablet and phone layouts too. A comment's note
// can also restore the exact width it was made at, which need not be a preset.
const FRAME_WIDTH_PRESETS = [
  { id: "desktop", label: "Desktop", width: 1280, Icon: Monitor },
  { id: "tablet", label: "Tablet", width: 820, Icon: Tablet },
  { id: "mobile", label: "Mobile", width: 390, Icon: Smartphone },
] as const;

/**
 * Whether the frame is showing the artifact under review. "elsewhere" means
 * the artifact navigated itself to another page; review pauses until the
 * reviewer goes back, so nothing is pinned or saved against the wrong page.
 */
type FrameLocation = "loading" | "artifact" | "elsewhere";

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : true,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

function samePath(left: string, right: string): boolean {
  try {
    return decodeURIComponent(left) === decodeURIComponent(right);
  } catch {
    return left === right;
  }
}

interface HtmlArtifactWorkspaceProps {
  backend: StorageBackend;
  projectPath: string;
  relativePath: string;
  filenameLabel: string;
}

function isTypingTarget(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      !!target.closest("input, textarea, select, [contenteditable='true']"))
  );
}

export function HtmlArtifactWorkspace({
  backend,
  projectPath,
  relativePath,
  filenameLabel,
}: HtmlArtifactWorkspaceProps) {
  const client = useMemo(
    () => createHtmlArtifactClient(projectPath, relativePath),
    [projectPath, relativePath],
  );
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [artifact, setArtifact] = useState<HtmlArtifact | null>(null);
  const artifactRef = useRef<HtmlArtifact | null>(null);
  const refreshArtifact = useRef<(() => Promise<void>) | null>(null);
  const [review, setReview] = useState<HtmlReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [handoffCopied, setHandoffCopied] = useState(false);
  const [frameKey, setFrameKey] = useState(0);
  const [frameLocation, setFrameLocation] = useState<FrameLocation>("loading");
  const frameLocationRef = useRef<FrameLocation>("loading");
  frameLocationRef.current = frameLocation;
  const frameReady = frameLocation === "artifact";
  const [commentingRequested, setCommenting] = useState(false);
  const submission = review?.submissionStatus;
  // Every review is saved first and sent a moment later.
  const [handingOver, setHandingOver] = useState(false);
  const commenting =
    commentingRequested && !submission && frameLocation !== "elsewhere";
  const isWide = useMediaQuery(WIDE_LAYOUT_QUERY);
  const [railSheetOpen, setRailSheetOpen] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [draftNudge, setDraftNudge] = useState(0);
  const [hoverRect, setHoverRect] = useState<FrameRect | null>(null);
  const [positions, setPositions] = useState<Map<string, AnchorPosition>>(
    () => new Map(),
  );
  // What the frame was asked to locate; positions for anything else are noise.
  const trackedIds = useRef(new Set<string>());
  const [draft, setDraft] = useState<CommentDraft | null>(null);
  // Native selections (including touch in pin mode) get a Comment
  // button. Dropped when the frame leaves the artifact, when comment mode
  // turns on and when a draft opens.
  const [pendingSelection, setPendingSelection] =
    useState<FrameSelection | null>(null);
  // Kept here rather than in the composer so the text survives the composer
  // remounting, e.g. when a width change moves or hides its element.
  const [draftBody, setDraftBody] = useState("");
  const draftBodyRef = useRef("");
  draftBodyRef.current = draftBody;
  const [replyDrafts, setReplyDrafts] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const handleReplyDraftChange = useCallback(
    (threadId: string, text: string | null) =>
      setReplyDrafts((current) => {
        const next = new Map(current);
        if (text === null) next.delete(threadId);
        else next.set(threadId, text);
        return next;
      }),
    [],
  );
  const [replyFocusKey, setReplyFocusKey] = useState(0);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [hoveredThreadId, setHoveredThreadId] = useState<string | null>(null);
  // The page's id-carrying parts as the frame sees them now, compared with
  // the snapshot saved when the last round ended.
  const [snapshot, setSnapshot] = useState<ArtifactSnapshot | null>(null);
  const snapshotRef = useRef<ArtifactSnapshot | null>(null);
  snapshotRef.current = snapshot;
  // Only the page itself can say which version of the draft it is showing. The
  // file may already hold a newer one that the reviewer hasn't seen.
  const draftShown = frameReady && !!snapshot?.version;
  const [slowLoad, setSlowLoad] = useState(false);
  const nextPartsRequest = useRef(0);
  const partsRequests = useRef(
    new Map<string, (snapshot: ArtifactSnapshot) => void>(),
  );
  const [showChanges, setShowChanges] = useState(true);
  const [highlightedPartId, setHighlightedPartId] = useState<string | null>(
    null,
  );
  // Files the artifact asked for and couldn't get in the sandbox.
  const [failedResources, setFailedResources] = useState<string[]>([]);
  const [frameTarget, setFrameTarget] = useState<number>(
    FRAME_WIDTH_PRESETS[0].width,
  );
  const [availableWidth, setAvailableWidth] = useState<number | null>(null);
  // The width the artifact is laid out at. With the width picker (wide
  // windows) it is always the chosen width, scaled down when the stage is
  // narrower, so Desktop shows the desktop layout on a laptop instead of
  // falling into the artifact's tablet breakpoint. Narrow windows have no
  // picker; there the frame just fits the screen at actual size. The stage,
  // frame and overlay all switch to a new width in the same render, so there
  // is no moment where the layout is clipped or the stage lags behind it.
  const frameWidth =
    availableWidth === null
      ? null
      : isWide
        ? frameTarget
        : Math.min(frameTarget, availableWidth);
  const frameScale =
    isWide && availableWidth !== null && frameTarget > availableWidth
      ? availableWidth / frameTarget
      : 1;
  const activePreset = FRAME_WIDTH_PRESETS.find(
    (preset) => preset.width === frameTarget,
  );

  const threads = useMemo(() => review?.threads ?? [], [review?.threads]);
  const lastReview = submission ? undefined : review?.lastReview;
  const roundNumber = lastReview ? lastReview.round + 1 : null;
  const partChanges = useMemo(
    () =>
      lastReview?.parts && snapshot
        ? {
            ...compareParts(lastReview.parts, snapshot.parts),
            outsidePartsChanged:
              !!lastReview.outsidePartsHash &&
              lastReview.outsidePartsHash !== snapshot.outsidePartsHash,
          }
        : null,
    [lastReview, snapshot],
  );
  const roundStatuses = useMemo(() => {
    const statuses = new Map<string, ThreadRoundStatus>();
    for (const thread of threads) {
      const status = threadRoundStatus(thread, lastReview);
      if (status) statuses.set(thread.id, status);
    }
    return statuses;
  }, [lastReview, threads]);
  // Every part on the page that changed, is new or moved. They are always
  // tracked so a row in the round summary can reveal its part; the marks
  // toggle only decides whether their bars are drawn.
  const changedParts = useMemo(
    () =>
      partChanges
        ? [
            ...partChanges.changed.map((part) => ({
              part,
              kind: "changed" as const,
            })),
            ...partChanges.added.map((part) => ({
              part,
              kind: "added" as const,
            })),
            ...partChanges.moved.map((part) => ({
              part,
              kind: "moved" as const,
            })),
          ]
        : [],
    [partChanges],
  );
  const openThreads = useMemo(
    () => threads.filter((thread) => thread.status === "open"),
    [threads],
  );

  const runAction = useCallback(
    async (action: () => Promise<{ review: HtmlReview }>) => {
      try {
        const result = await action();
        setReview(result.review);
        setError(null);
      } catch (actionError) {
        if (
          actionError instanceof HtmlArtifactRequestError &&
          actionError.status === 409
        ) {
          await refreshArtifact.current?.();
        }
        setError(
          actionError instanceof Error
            ? actionError.message
            : "Roughdraft could not save that change.",
        );
        throw actionError;
      }
    },
    [],
  );

  // Initial load, then follow the files on disk: the agent may rewrite the
  // artifact (reload the frame, re-anchor pins) or reply in the sidecar.
  useEffect(() => {
    let cancelled = false;
    let requestId = 0;
    const load = async () => {
      const id = ++requestId;
      try {
        const next = await client.load();
        if (cancelled || id !== requestId) return;
        const previous = artifactRef.current;
        const reopened =
          previous &&
          !next.review.submissionStatus &&
          (previous.review.submissionStatus ||
            next.review.lastReview?.round !==
              previous.review.lastReview?.round);
        artifactRef.current = next;
        setArtifact(next);
        setReview(next.review);
        setError(null);
        if (reopened || (previous && previous.version !== next.version)) {
          snapshotRef.current = null;
          setSnapshot(null);
          frameLocationRef.current = "loading";
          setFrameLocation("loading");
          setFrameKey((key) => key + 1);
          setFailedResources([]);
        }
        if (next.review.submissionStatus) {
          setCommenting(false);
          setDraft(null);
          setPendingSelection(null);
          setHoverRect(null);
        } else if (reopened) {
          setSelectedThreadId(null);
          setHoveredThreadId(null);
          setHighlightedPartId(null);
          setShowChanges(true);
          setRailSheetOpen(false);
        }
      } catch (loadError) {
        if (cancelled || id !== requestId) return;
        setError(
          loadError instanceof Error
            ? loadError.message
            : "Could not open that HTML file.",
        );
      }
    };
    refreshArtifact.current = load;
    void load();
    const stopWatching = client.watch((change) => {
      if (
        change?.kind === "artifact" &&
        (!change.exists || artifactRef.current?.review.submissionStatus)
      )
        return;
      void load();
    });
    return () => {
      cancelled = true;
      refreshArtifact.current = null;
      stopWatching();
    };
  }, [client]);

  const expectedFramePath = artifact
    ? new URL(artifact.frameUrl, window.location.origin).pathname
    : null;

  const leaveArtifact = useCallback((next: FrameLocation) => {
    frameLocationRef.current = next;
    setFrameLocation(next);
    setHoverRect(null);
    // The page decides when it leaves, so it can't take a half-written comment
    // with it. The comment is still about the element it was started on.
    if (!draftBodyRef.current.trim()) setDraft(null);
    setPendingSelection(null);
    setPositions(new Map());
    snapshotRef.current = null;
    setSnapshot(null);
  }, []);

  const openDraft = useCallback(
    (
      anchor: CommentDraft["anchor"],
      geometry: {
        rect: FrameRect;
        quoteRects?: FrameRect[];
        gutterX?: number;
      },
    ) => {
      setDraft({ anchor });
      setDraftBody("");
      setSelectedThreadId(null);
      setPendingSelection(null);
      setPositions((current) =>
        new Map(current).set(DRAFT_TRACKING_ID, {
          id: DRAFT_TRACKING_ID,
          status: "anchored",
          rect: geometry.rect,
          ...(geometry.quoteRects
            ? { quoteRects: geometry.quoteRects, gutterX: geometry.gutterX }
            : {}),
        }),
      );
      // Roughdraft's own highlight takes over from the native selection,
      // so the words stay marked while focus is in the composer.
      if (anchor.quote)
        postToFrame(frameRef.current, { type: "clear-selection" });
    },
    [],
  );

  const commentOnSelection = useCallback(() => {
    if (submission || !pendingSelection || draft) return;
    openDraft(pendingSelection.anchor, pendingSelection);
  }, [draft, openDraft, pendingSelection, submission]);

  // Everything the bridge says arrives here. Only messages from our own frame
  // are considered, and parseFrameMessage drops anything malformed.
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (
        !frameRef.current ||
        event.source !== frameRef.current.contentWindow
      ) {
        return;
      }
      const message = parseFrameMessage(event.data);
      if (!message) return;

      if (message.type === "ready") {
        if (expectedFramePath && samePath(message.path, expectedFramePath)) {
          // Messages that follow in the same task (the page's parts, first
          // pin positions) must not wait for a render to be accepted.
          frameLocationRef.current = "artifact";
          setFrameLocation("artifact");
        } else {
          leaveArtifact("elsewhere");
        }
        return;
      }
      if (message.type === "leaving") {
        leaveArtifact("loading");
        return;
      }
      // Nothing from a page other than the artifact is pinned or saved.
      if (frameLocationRef.current !== "artifact") return;

      switch (message.type) {
        case "hover":
          setHoverRect(message.rect);
          return;
        case "pick":
          if (submission) return;
          if (draft) {
            // The second press of a double-click narrows a composer that
            // was just opened to the word under it. Once the reviewer has
            // typed, the target stays put, as for any other click.
            if (message.refine && !draft.edit && !draftBody.trim()) {
              openDraft(message.anchor, message);
              return;
            }
            setDraftNudge((count) => count + 1);
            return;
          }
          openDraft(message.anchor, message);
          return;
        case "selection":
          // While a comment is being written, selecting is for copying.
          setPendingSelection(
            draft || submission || (commenting && !message.selection?.touch)
              ? null
              : message.selection,
          );
          return;
        case "comment-selection":
          if (!draft && !commenting && !submission) {
            openDraft(message.selection.anchor, message.selection);
          }
          return;
        case "anchors":
          setPositions(
            new Map(
              message.positions
                .filter((item) => trackedIds.current.has(item.id))
                .map((item) => [item.id, item]),
            ),
          );
          return;
        case "parts": {
          const snapshot = {
            parts: message.parts,
            outsidePartsHash: message.outsidePartsHash,
            version: message.version,
          };
          snapshotRef.current = snapshot;
          setSnapshot(snapshot);
          const resolve = message.request
            ? partsRequests.current.get(message.request)
            : undefined;
          resolve?.(snapshot);
          return;
        }
        case "resource-failed":
          setFailedResources((current) =>
            current.includes(message.url) ? current : [...current, message.url],
          );
          return;
        case "escape":
          // The artifact can send this by itself, so it never discards what
          // the reviewer typed. It brings them back to the composer, where
          // Escape is theirs.
          if (draft && draftBody.trim()) setDraftNudge((count) => count + 1);
          else if (draft) setDraft(null);
          else setCommenting(false);
          return;
        case "toggle-comment-mode":
          if (!submission) setCommenting((current) => !current);
          return;
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [
    commenting,
    draft,
    draftBody,
    expectedFramePath,
    leaveArtifact,
    openDraft,
    submission,
  ]);

  // A document without the bridge (another site, a file) never announces
  // itself; treat the frame as having left the artifact.
  const handleFrameLoad = useCallback(() => {
    const loaded = frameRef.current;
    window.setTimeout(() => {
      // A rewrite may have put a new frame in its place, still loading.
      if (
        frameRef.current === loaded &&
        frameLocationRef.current === "loading"
      ) {
        leaveArtifact("elsewhere");
      }
    }, FRAME_ANNOUNCE_TIMEOUT_MS);
  }, [leaveArtifact]);

  const returnToArtifact = useCallback(() => {
    setFrameLocation("loading");
    setFrameKey((key) => key + 1);
    setFailedResources([]);
  }, []);

  useEffect(() => {
    if (frameLocation !== "loading") return;
    const timer = window.setTimeout(() => setSlowLoad(true), SLOW_LOAD_MS);
    return () => {
      window.clearTimeout(timer);
      setSlowLoad(false);
    };
  }, [frameLocation]);

  useEffect(() => {
    if (!frameReady) return;
    postToFrame(frameRef.current, { type: "set-mode", commenting });
    if (!commenting) setHoverRect(null);
    else setPendingSelection(null);
  }, [commenting, frameReady]);

  // The widest the artifact can be shown in this window.
  const stageAreaRef = useCallback((area: HTMLDivElement | null) => {
    if (!area) return;
    const update = () =>
      setAvailableWidth(Math.max(0, area.clientWidth - STAGE_BORDER_PX));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  const changeFrameWidth = useCallback((next: number) => {
    setFrameTarget(Math.round(next));
    // The page reflows; the bridge reports fresh pin positions on resize, but
    // a hover box from the old layout would point at the wrong place.
    setHoverRect(null);
  }, []);

  useEffect(() => {
    if (!frameReady) return;
    // Keep resolved threads in the bridge's tracking list so reopening a
    // thread can use the same live node. Only open threads display pins.
    const tracked = threads.flatMap((thread) =>
      thread.anchor
        ? [
            {
              id: thread.id,
              anchor: thread.anchor,
              active: thread.status === "open" || roundStatuses.has(thread.id),
            },
          ]
        : [],
    );
    if (draft && !draft.edit) {
      tracked.push({
        id: DRAFT_TRACKING_ID,
        anchor: draft.anchor,
        active: true,
      });
    }
    // Changed and new parts are located by their id alone.
    const partAnchors = changedParts.map(({ part }) => ({
      id: `${PART_TRACKING_PREFIX}${part.id}`,
      active: true,
      anchor: {
        id: part.id,
        selector: `#${CSS.escape(part.id)}`,
        tag: part.tag,
        text: "",
        html: "",
      },
    }));
    trackedIds.current = new Set(
      [...partAnchors, ...tracked].map(({ id }) => id),
    );
    postToFrame(frameRef.current, {
      type: "track",
      anchors: [
        ...partAnchors,
        ...tracked.map(({ id, anchor, active }) => ({
          id,
          active,
          anchor: {
            id: anchor.id,
            selector: anchor.selector,
            tag: anchor.tag,
            text: anchor.text,
            html: anchor.html,
            parentText: anchor.parentText,
            ancestorContext: anchor.ancestorContext,
            markupFingerprint: anchor.markupFingerprint,
            matchCount: anchor.matchCount,
            quote: anchor.quote,
          },
        })),
      ],
    });
  }, [changedParts, draft, frameReady, roundStatuses, threads]);

  // C toggles comment mode, Escape leaves it: the Vercel preview comments
  // muscle memory. Keys typed inside the artifact stay with the artifact; the
  // bridge forwards C from there when the artifact isn't using it.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        submission ||
        isTypingTarget(event.target) ||
        event.metaKey ||
        event.ctrlKey
      ) {
        return;
      }
      // A bare C, as in the bridge; either case so Caps Lock still works.
      if (
        (event.key === "c" || event.key === "C") &&
        !event.shiftKey &&
        !event.altKey
      ) {
        event.preventDefault();
        // With words selected in the artifact, C comments on them.
        if (pendingSelection && !draft) commentOnSelection();
        else setCommenting((current) => !current);
      } else if (event.key === "Escape") {
        // As when the artifact sends it: what was typed is kept.
        if (draft && draftBodyRef.current.trim())
          setDraftNudge((count) => count + 1);
        else if (draft) setDraft(null);
        else setCommenting(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [commentOnSelection, draft, pendingSelection, submission]);

  const handleSelectThread = useCallback((threadId: string) => {
    setSelectedThreadId(threadId);
    setHighlightedPartId(null);
    if (!draftBodyRef.current.trim()) setDraft(null);
    postToFrame(frameRef.current, { type: "reveal", id: threadId });
  }, []);

  // On a narrow window the rail lives in a sheet; a pin opens it there.
  const handleSelectPin = useCallback(
    (threadId: string) => {
      handleSelectThread(threadId);
      if (!isWide) setRailSheetOpen(true);
    },
    [handleSelectThread, isWide],
  );

  // A reply to a thread that's gone has nowhere to go.
  const unsentReplies = threads.filter((thread) =>
    replyDrafts.get(thread.id)?.trim(),
  );
  const unsentReply =
    unsentReplies.find((thread) => thread.id === selectedThreadId) ??
    unsentReplies[0];
  const isWritingComment = !!draft && (!!draft.edit || !!draftBody.trim());
  const unsavedText: UnfinishedText | null = isWritingComment
    ? {
        kind: "comment",
        reveal: () => {
          setRailSheetOpen(false);
          setDraftNudge((count) => count + 1);
          postToFrame(frameRef.current, {
            type: "reveal",
            id: draft?.edit?.id ?? DRAFT_TRACKING_ID,
          });
        },
      }
    : unsentReply
      ? {
          kind: "reply",
          reveal: () => {
            handleSelectPin(unsentReply.id);
            setReplyFocusKey((count) => count + 1);
          },
        }
      : null;
  const unsavedTextRef = useRef(unsavedText);
  unsavedTextRef.current = unsavedText;
  const hasUnsavedText = unsavedText !== null;
  useEffect(() => {
    if (!hasUnsavedText) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasUnsavedText]);

  // The page as the reviewer sees it right now, straight from the frame.
  const requestSnapshot = useCallback((): Promise<ArtifactSnapshot | null> => {
    if (frameLocationRef.current !== "artifact") return Promise.resolve(null);
    // Correlation only, including phones on HTTP where randomUUID is unavailable.
    const request = String(++nextPartsRequest.current);
    return new Promise((resolve) => {
      const finish = (value: ArtifactSnapshot | null) => {
        window.clearTimeout(timer);
        partsRequests.current.delete(request);
        resolve(value);
      };
      const timer = window.setTimeout(
        () => finish(null),
        PARTS_REQUEST_TIMEOUT_MS,
      );
      partsRequests.current.set(request, finish);
      postToFrame(frameRef.current, { type: "describe-parts", request });
    });
  }, []);

  const handleCompleteReview = useCallback(
    async (options?: CompleteReviewOptions) => {
      if (!backend.completeReview) return { delivered: false };
      if (unsavedTextRef.current)
        throw unfinishedTextError(unsavedTextRef.current);
      const shownVersion = snapshotRef.current?.version;
      // Ending the round saves what the page looked like, so the next round
      // can show what the agent changed.
      const described = await requestSnapshot();
      // Null again if the page reloaded or went elsewhere in the meantime.
      const snapshot = described ?? snapshotRef.current;
      if (
        !shownVersion ||
        !snapshotRef.current ||
        snapshot?.version !== shownVersion
      ) {
        throw new ReviewNotReadyError(
          "The draft reloaded before your review was sent. Look it over and send again.",
        );
      }
      setHandingOver(true);
      try {
        const result = await backend.completeReview(relativePath, {
          ...options,
          parts: snapshot.parts,
          outsidePartsHash: snapshot.outsidePartsHash,
          artifactVersion: shownVersion,
        });
        await refreshArtifact.current?.();
        return result;
      } catch (error) {
        if (error instanceof Error) setError(error.message);
        throw error;
      } finally {
        setHandingOver(false);
      }
    },
    [backend, requestSnapshot, relativePath],
  );

  const handleSelectPart = useCallback((partId: string) => {
    const trackingId = `${PART_TRACKING_PREFIX}${partId}`;
    setHighlightedPartId(trackingId);
    postToFrame(frameRef.current, { type: "reveal", id: trackingId });
  }, []);

  const rail = (
    <ArtifactCommentRail
      threads={threads}
      positions={positions}
      frameReady={frameReady}
      frameWidth={frameWidth}
      // Wide windows scale any width to fit; only a narrow one can run out.
      availableWidth={isWide ? null : availableWidth}
      onShowAtWidth={changeFrameWidth}
      selectedThreadId={selectedThreadId}
      onSelectThread={handleSelectThread}
      onHoverThread={setHoveredThreadId}
      replyDrafts={replyDrafts}
      onReplyDraftChange={handleReplyDraftChange}
      replyFocusKey={replyFocusKey}
      onReply={(threadId, body) =>
        runAction(async () => {
          const result = await client.reply(threadId, body);
          // Anything typed while it was being sent is still to send.
          setReplyDrafts((current) => {
            if (current.get(threadId)?.trim() !== body) return current;
            const next = new Map(current);
            next.delete(threadId);
            return next;
          });
          return result;
        })
      }
      onSetResolved={(threadId, resolved) =>
        runAction(() => client.setResolved(threadId, resolved))
      }
      onEdit={
        draft
          ? undefined
          : (thread) => {
              if (!thread.anchor) return;
              setRailSheetOpen(false);
              setPendingSelection(null);
              setDraft({
                anchor: thread.anchor,
                edit: { id: thread.id, previousBody: thread.body },
              });
              setDraftBody(thread.body);
              postToFrame(frameRef.current, { type: "reveal", id: thread.id });
            }
      }
      onDelete={(threadId) => runAction(() => client.deleteThread(threadId))}
      readOnly={!!submission}
      lastReview={lastReview}
      roundStatuses={roundStatuses}
      partChanges={partChanges}
      showChanges={showChanges}
      onShowChangesChange={setShowChanges}
      onOpenChanges={() => setChangesOpen(true)}
      currentParts={snapshot?.parts}
      onJumpToThread={(threadId) => {
        handleSelectThread(threadId);
        if (!isWide) setRailSheetOpen(false);
      }}
    />
  );

  if (!artifact || !review) {
    return (
      <div
        data-testid="html-artifact-workspace"
        className="flex h-full items-center justify-center text-sm text-stone-500 dark:text-slate-400"
      >
        {error ? <span data-testid="html-artifact-error">{error}</span> : null}
      </div>
    );
  }

  const PinIcon = commenting && !isWide ? X : MessageSquarePlus;
  const pinLabel = commenting
    ? isWide
      ? "Commenting"
      : "Exit pin mode"
    : "Pin a comment";
  return (
    <div
      data-testid="html-artifact-workspace"
      className="flex h-full min-h-0 flex-col gap-3 px-4 pt-3 pb-4 sm:px-6"
    >
      <header className="flex min-h-9 flex-wrap items-center gap-1.5 md:flex-nowrap md:gap-3">
        {/* Keep a line above the phone controls so toggling pin mode
            doesn't move the page out from under the reader's finger. */}
        <div className="flex min-w-0 basis-full items-baseline gap-2 text-[0.8rem] font-medium tracking-[0.01em] md:flex-1">
          {!isWide && commenting && !draft && !pendingSelection ? (
            <span
              data-testid="html-artifact-pin-hint"
              role="status"
              className="text-stone-700 dark:text-slate-200"
            >
              Tap a paragraph, list item, row or figure.
            </span>
          ) : (
            <div
              data-testid="html-artifact-filename"
              className="min-w-0 truncate text-stone-400 dark:text-slate-400"
              title={artifact.reviewPath}
            >
              {filenameLabel}
            </div>
          )}
          {isWide && roundNumber ? (
            <span
              data-testid="html-artifact-round"
              className="shrink-0 text-stone-600 tabular-nums dark:text-slate-300"
            >
              Round {roundNumber}
            </span>
          ) : null}
        </div>
        {isWide ? (
          <ToggleGroup
            data-testid="html-artifact-width-toggle"
            aria-label="Frame width"
            value={activePreset ? [activePreset.id] : []}
            onValueChange={(value) => {
              const next = FRAME_WIDTH_PRESETS.find(
                (preset) => preset.id === value[0],
              );
              if (next) changeFrameWidth(next.width);
            }}
            className="h-9 rounded-[7px] bg-[#E8E3DB] p-1 dark:bg-slate-800"
          >
            {FRAME_WIDTH_PRESETS.map((preset) => {
              const Icon = preset.Icon;
              const label = `${preset.label}, ${preset.width}px`;
              return (
                <ToggleGroupItem
                  key={preset.id}
                  value={preset.id}
                  data-testid={`html-artifact-width-${preset.id}`}
                  aria-label={label}
                  title={label}
                  className="h-7 rounded-[5px] px-2 text-stone-500 hover:text-stone-800 data-[pressed]:bg-white data-[pressed]:text-stone-900 dark:text-slate-400 dark:hover:text-slate-100 dark:data-[pressed]:bg-slate-600 dark:data-[pressed]:text-slate-50"
                >
                  <Icon className="size-4" />
                </ToggleGroupItem>
              );
            })}
            {activePreset ? null : (
              <span
                data-testid="html-artifact-width-custom"
                className="px-1.5 text-xs font-medium text-stone-700 tabular-nums dark:text-slate-200"
              >
                {frameTarget}px
              </span>
            )}
            {frameScale < 1 ? (
              <span
                data-testid="html-artifact-frame-scale"
                title={`Shown at ${Math.round(frameScale * 100)}% so the full ${frameTarget}px layout fits`}
                className="px-1.5 text-xs font-medium text-stone-500 tabular-nums dark:text-slate-400"
              >
                {Math.round(frameScale * 100)}%
              </span>
            ) : null}
          </ToggleGroup>
        ) : null}
        {submission ? null : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="html-artifact-comment-toggle"
            aria-pressed={commenting}
            aria-keyshortcuts="C"
            aria-label={pinLabel}
            disabled={frameLocation === "elsewhere"}
            className={cn(
              "h-9 gap-1.5 rounded-[7px] px-1.5 text-[13px] font-semibold max-md:mr-auto md:px-3 md:text-sm",
              commenting
                ? "bg-[#2B2420] text-white hover:bg-[#3a322b] hover:text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
                : "bg-[#E8E3DB] text-stone-800 hover:bg-[#DED8CE] dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700",
            )}
            onClick={() => setCommenting((current) => !current)}
          >
            <PinIcon
              className={cn(
                "size-4 max-[390px]:hidden",
                roundNumber && "max-md:hidden",
              )}
            />
            {pinLabel}
            <kbd className="ml-0.5 hidden rounded-[4px] border border-current/25 px-1 font-sans text-[10px] font-medium opacity-70 md:inline">
              C
            </kbd>
          </Button>
        )}
        {isWide ? null : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="html-artifact-rail-open"
            aria-label={
              roundNumber
                ? `Round ${roundNumber} review`
                : `Comments (${openThreads.length})`
            }
            className="h-9 gap-1.5 rounded-[7px] bg-[#E8E3DB] px-1.5 text-[13px] font-semibold text-stone-800 hover:bg-[#DED8CE] dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
            onClick={() => {
              setSelectedThreadId(null);
              setRailSheetOpen(true);
            }}
          >
            <MessagesSquare
              className={cn("size-4", roundNumber && "max-[390px]:hidden")}
            />
            {roundNumber ? (
              <span data-testid="html-artifact-round">Round {roundNumber}</span>
            ) : (
              openThreads.length
            )}
          </Button>
        )}
        <ReviewHandoffControl
          key={submission ? review.lastReview?.round : (roundNumber ?? 1)}
          documentPath={relativePath}
          backend={backend}
          resetKey={relativePath}
          saveState="saved"
          documentDiskChangeState="clean"
          documentChangedSinceOpen={openThreads.length > 0}
          reviewLabel="Send review"
          submissionPending={!!submission}
          showSuccessPopover={false}
          savesWithoutAgent
          documentShown={draftShown}
          onCompleteReview={handleCompleteReview}
        />
      </header>
      {submission && !(handingOver && submission === "saved") ? (
        <div
          data-testid="html-artifact-waiting"
          role="status"
          className="rounded-lg border border-[#E8E3DB] bg-white/70 px-3 py-2 text-xs leading-5 text-stone-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
        >
          <span className="font-semibold text-stone-900 dark:text-slate-100">
            {submission === "approved"
              ? "Approved"
              : submission === "saved"
                ? "Review saved"
                : "Waiting for an update"}
          </span>{" "}
          {submission === "saved"
            ? "Your agent wasn’t waiting. Tell it you’re done and it will pick up your review."
            : submission === "sent"
              ? "Your review was sent. The submitted draft stays here until your agent reopens the file."
              : "You’re viewing the approved draft."}
          {submission === "saved" ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="html-artifact-copy-handoff"
              className="ml-2"
              onClick={() => {
                void writePlainTextToClipboard(
                  buildReviewHandoffCopyMessage(
                    `${projectPath}/${relativePath}`,
                  ),
                ).then(() => setHandoffCopied(true));
              }}
            >
              {handoffCopied ? "Copied" : "Copy message"}
            </Button>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <div
          data-testid="html-artifact-error"
          role="status"
          className="flex items-center gap-2 rounded-[8px] border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
        >
          <AlertTriangle className="size-4 shrink-0" />
          {error}
        </div>
      ) : null}
      {failedResources.length > 0 && frameLocation !== "elsewhere" ? (
        <div
          data-testid="html-artifact-not-self-contained"
          role="status"
          className="flex items-start gap-2 rounded-[8px] border border-[#DFDFDC] bg-white px-3 py-2 text-xs leading-5 text-stone-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-stone-500 dark:text-slate-400" />
          <span className="min-w-0">
            This page isn't self-contained. It asked for{" "}
            <span className="font-medium break-all">
              {failedResources.slice(0, 3).join(", ")}
              {failedResources.length > 3
                ? ` and ${failedResources.length - 3} more`
                : ""}
            </span>
            , which didn't load here. Roughdraft reviews single-file pages, so
            what you see may be incomplete.
          </span>
        </div>
      ) : null}
      {slowLoad && !submission ? (
        <div
          data-testid="html-artifact-loading"
          role="status"
          className="flex items-center gap-2 rounded-[8px] border border-[#DFDFDC] bg-white px-3 py-2 text-xs text-stone-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
        >
          <Loader2 className="size-3.5 shrink-0 animate-spin text-stone-500 dark:text-slate-400" />
          {filenameLabel} is still loading. You can send your review once it’s
          here.
        </div>
      ) : null}
      {frameLocation === "elsewhere" ? (
        <div
          data-testid="html-artifact-away"
          role="status"
          className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[8px] border border-[#DFDFDC] bg-white px-3 py-2 text-xs text-stone-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
        >
          <span className="min-w-0 flex-1">
            Your review is paused on this page.
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="html-artifact-away-return"
            className="h-7 gap-1 rounded-[6px] bg-[#E8E3DB] px-2 text-xs font-semibold text-stone-800 hover:bg-[#DED8CE] dark:bg-slate-700 dark:text-slate-100"
            onClick={returnToArtifact}
          >
            <ArrowLeft className="size-3.5" />
            Back to {filenameLabel}
          </Button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 gap-4">
        <div ref={stageAreaRef} className="min-w-0 flex-1">
          <div
            data-testid="html-artifact-frame-box"
            data-frame-width={frameTarget}
            className="mx-auto h-full w-full"
            style={{
              maxWidth:
                (frameWidth ?? frameTarget) * frameScale + STAGE_BORDER_PX,
            }}
          >
            <ArtifactFrame
              frameUrl={artifact.frameUrl}
              frameKey={frameKey}
              title={artifact.title}
              frameRef={frameRef}
              narrow={!isWide}
              layoutWidth={frameWidth}
              scale={frameScale}
              commenting={commenting}
              hoverRect={hoverRect}
              positions={positions}
              openThreads={openThreads}
              selectedThreadId={selectedThreadId}
              highlightedThreadId={
                hoveredThreadId ?? highlightedPartId ?? selectedThreadId
              }
              partMarks={
                showChanges
                  ? changedParts.map(({ part, kind }) => ({
                      trackingId: `${PART_TRACKING_PREFIX}${part.id}`,
                      kind,
                      label: part.label,
                    }))
                  : []
              }
              draft={draft}
              selection={draft ? null : pendingSelection}
              onCommentOnSelection={commentOnSelection}
              draftBody={draftBody}
              onDraftBodyChange={setDraftBody}
              draftPosition={positions.get(
                draft?.edit?.id ?? DRAFT_TRACKING_ID,
              )}
              draftNudge={draftNudge}
              onFrameLoad={handleFrameLoad}
              onSelectThread={handleSelectPin}
              onHoverThread={setHoveredThreadId}
              onSubmitDraft={async (body) => {
                if (!draft) return;
                const { anchor, edit } = draft;
                await runAction(async () => {
                  const result = edit
                    ? await client.editThread(edit.id, edit.previousBody, body)
                    : await client.addThread(body, anchor);
                  setDraft(null);
                  setDraftBody("");
                  setSelectedThreadId(result.thread.id);
                  return result;
                });
              }}
              onCancelDraft={() => setDraft(null)}
            />
          </div>
        </div>
        {isWide ? (
          <div className="flex w-[19rem] shrink-0 flex-col">{rail}</div>
        ) : null}
      </div>
      {isWide ? null : (
        <Sheet open={railSheetOpen} onOpenChange={setRailSheetOpen}>
          <SheetContent data-testid="html-artifact-rail-sheet">
            <SheetTitle className="px-4 pt-4 pb-3">
              Comments on {filenameLabel}
            </SheetTitle>
            <div className="flex min-h-0 flex-1 flex-col px-3">{rail}</div>
          </SheetContent>
        </Sheet>
      )}
      <ArtifactRoundChanges
        open={changesOpen && !!lastReview}
        onOpenChange={setChangesOpen}
        changes={partChanges}
        previousParts={lastReview?.parts}
        isShown={(id) => {
          const position = positions.get(`${PART_TRACKING_PREFIX}${id}`);
          return !position || position.status === "anchored";
        }}
        onSelect={(id) => {
          setChangesOpen(false);
          setRailSheetOpen(false);
          handleSelectPart(id);
        }}
      />
    </div>
  );
}
