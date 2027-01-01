import { useRef } from "react";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog";
import type { BackendInfo } from "./storage";

interface Draft {
  content: string;
  version?: string;
}

interface LeftoverDraft extends Draft {
  key: string;
}

function readDraft(key: string): (Draft & { savedAt?: number }) | null {
  try {
    const draft = JSON.parse(localStorage.getItem(key) ?? "null");
    return typeof draft?.content === "string" ? draft : null;
  } catch {
    return null;
  }
}

/** Every open of a document keeps its own draft, so two tabs can't trade them. */
export function createDraftRecovery(info: BackendInfo, path: string | null) {
  if (!path || info.kind === "local-storage") return null;
  const scope = info.kind === "remote" ? info.sessionId : info.projectPath;
  if (!scope) return null;
  // Earlier versions kept one draft for each file, under this key.
  const fileKey = `roughdraft:draft:${JSON.stringify([info.kind, scope, path])}`;
  const key = `${fileKey}:${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let current: Draft | null = null;

  const remember = (content: string, version?: string) => {
    if (current?.content === content && current.version === version) return;
    try {
      localStorage.setItem(
        key,
        JSON.stringify({ content, version, savedAt: Date.now() }),
      );
      current = { content, version };
    } catch {
      // Storage can be disabled or full. Still attempt the network save.
    }
  };
  /** Removes a draft, unless the tab it belongs to has changed it since. */
  const discard = (draft: LeftoverDraft) => {
    if (readDraft(draft.key)?.content !== draft.content) return false;
    try {
      localStorage.removeItem(draft.key);
      return true;
    } catch {
      // The next open also checks the server copy.
      return false;
    }
  };

  return {
    get current() {
      return current;
    },
    /** Drafts that other tabs, or this one before a reload, didn't save. */
    leftovers(): LeftoverDraft[] {
      try {
        return Object.keys(localStorage)
          .filter(
            (other) =>
              other !== key &&
              (other === fileKey || other.startsWith(`${fileKey}:`)),
          )
          .flatMap((other) => {
            const draft = readDraft(other);
            return draft ? [{ ...draft, key: other }] : [];
          })
          .sort((one, two) => (two.savedAt ?? 0) - (one.savedAt ?? 0));
      } catch {
        return [];
      }
    },
    /** Carries on with a leftover draft as this tab's own. */
    adopt(draft: LeftoverDraft) {
      remember(draft.content, draft.version);
      if (current?.content === draft.content) discard(draft);
    },
    discard,
    remember,
    clear(content = current?.content) {
      // A delayed acknowledgement can be behind the editor.
      if (!current || current.content !== content) return;
      if (discard({ ...current, key })) current = null;
    },
  };
}

export function DraftRecoveryDialog({
  filename,
  changed,
  count,
  onRestore,
  onDiscard,
}: {
  filename: string;
  changed: boolean;
  /** How many drafts are left to offer, with this one. */
  count: number;
  onRestore: () => void;
  onDiscard: () => void;
}) {
  const restoreButton = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open>
      <DialogContent
        data-testid="draft-recovery"
        initialFocus={restoreButton}
        showCloseButton={false}
        className="max-w-md"
      >
        <DialogHeader>
          <DialogTitle>Restore unsaved edits?</DialogTitle>
          <DialogDescription className="break-words">
            You have unsaved edits to <strong>{filename}</strong>
            {changed
              ? ", and the file has changed. Restore your draft to review it with autosave paused."
              : ". Restore your draft to save them to the file."}
            {count > 1 ? ` This is the newest of ${count} drafts.` : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="ghost"
            size="lg"
            data-testid="draft-recovery-discard"
            onClick={onDiscard}
          >
            Discard draft
          </Button>
          <Button
            size="lg"
            ref={restoreButton}
            data-testid="draft-recovery-restore"
            onClick={onRestore}
          >
            Restore draft
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
