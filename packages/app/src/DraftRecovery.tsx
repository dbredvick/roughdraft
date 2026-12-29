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

function readDraft(key: string): Draft | null {
  try {
    const draft = JSON.parse(localStorage.getItem(key) ?? "null");
    return typeof draft?.content === "string" ? draft : null;
  } catch {
    return null;
  }
}

export function createDraftRecovery(info: BackendInfo, path: string | null) {
  if (!path || info.kind === "local-storage") return null;
  const scope = info.kind === "remote" ? info.sessionId : info.projectPath;
  if (!scope) return null;
  const key = `roughdraft:draft:${JSON.stringify([info.kind, scope, path])}`;
  let current = readDraft(key);

  return {
    get current() {
      return current;
    },
    remember(content: string, version?: string) {
      if (current?.content === content && current.version === version) return;
      try {
        localStorage.setItem(key, JSON.stringify({ content, version }));
        current = { content, version };
      } catch {
        // Storage can be disabled or full. Still attempt the network save.
      }
    },
    clear(content = current?.content) {
      // A delayed acknowledgement (or a different tab) can be behind the editor.
      if (
        !current ||
        current.content !== content ||
        readDraft(key)?.content !== content
      ) {
        return;
      }
      try {
        localStorage.removeItem(key);
        current = null;
      } catch {
        // The next open also checks the server copy.
      }
    },
  };
}

export function DraftRecoveryDialog({
  filename,
  changed,
  onRestore,
  onDiscard,
}: {
  filename: string;
  changed: boolean;
  onRestore: () => void;
  onDiscard: () => void;
}) {
  const restoreButton = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open>
      <DialogContent
        initialFocus={restoreButton}
        showCloseButton={false}
        className="max-w-md"
      >
        <DialogHeader>
          <DialogTitle>Restore unsaved edits?</DialogTitle>
          <DialogDescription className="break-words">
            Your last edits to <strong>{filename}</strong> are still in this
            browser.{" "}
            {changed
              ? "The file has changed. Restore your draft to review it with autosave paused."
              : "Restore the draft to save those edits to the file."}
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
