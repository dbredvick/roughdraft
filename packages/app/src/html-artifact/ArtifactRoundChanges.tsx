import { ArrowUpRight, EyeOff } from "lucide-react";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { cn } from "../lib/utils";
import type { ArtifactPart } from "./artifact-protocol";
import { changeExcerpts, type PartChanges } from "./review-rounds";

type ChangeKind = keyof PartChanges;

const changeStyles = {
  changed: { label: "Changed", bar: "bg-sky-500" },
  added: { label: "New", bar: "bg-emerald-500" },
  removed: { label: "Removed", bar: "bg-rose-400" },
  moved: { label: "Moved", bar: "bg-stone-400" },
} satisfies Record<ChangeKind, { label: string; bar: string }>;

export function RevisionExcerpt({
  before,
  after,
}: {
  before: string;
  after: string;
}) {
  return (
    <dl className="space-y-1 text-xs leading-5 break-words">
      <div className="rounded-md bg-rose-50 px-2 py-1 text-rose-950 dark:bg-rose-950/55 dark:text-rose-100">
        <dt className="font-semibold">Before</dt>
        <dd>{before}</dd>
      </div>
      <div className="rounded-md bg-emerald-50 px-2 py-1 text-emerald-950 dark:bg-emerald-950/55 dark:text-emerald-100">
        <dt className="font-semibold">Now</dt>
        <dd>{after}</dd>
      </div>
    </dl>
  );
}

export function ArtifactRoundChanges({
  open,
  onOpenChange,
  changes,
  previousParts,
  isShown,
  onSelect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  changes: PartChanges | null;
  previousParts?: ArtifactPart[] | null;
  /** Whether the page has somewhere to scroll to for this part right now. */
  isShown: (id: string) => boolean;
  onSelect: (id: string) => void;
}) {
  const groups = ["changed", "moved", "added", "removed"] as const;
  const previous = new Map(
    open ? previousParts?.map((part) => [part.id, part]) : undefined,
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="html-artifact-round-changes"
        className="flex max-h-[85dvh] max-w-2xl flex-col gap-3 p-0"
      >
        <DialogHeader className="px-5 pt-5">
          <DialogTitle>Changes since your review</DialogTitle>
        </DialogHeader>
        <ul
          data-testid="html-artifact-round-parts"
          className="min-h-0 space-y-2 overflow-y-auto px-5 pb-5"
        >
          {open
            ? groups.flatMap(
                (kind) =>
                  changes?.[kind].map((part) => {
                    const style = changeStyles[kind];
                    const label = part.label || `#${part.id}`;
                    const excerpts =
                      kind === "changed"
                        ? changeExcerpts(
                            previous.get(part.id)?.excerpt,
                            part.excerpt,
                          )
                        : null;
                    return (
                      <li
                        key={part.id}
                        data-testid={`html-artifact-round-part-${part.id}`}
                        data-change={kind}
                        className="rounded-lg border px-3 py-2 text-sm"
                      >
                        <div className="flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className={cn(
                              "h-4 w-1 shrink-0 rounded-full",
                              style.bar,
                            )}
                          />
                          <span className="shrink-0 text-xs font-medium text-muted-foreground">
                            {style.label}
                          </span>
                          {kind === "removed" ? (
                            <span className="min-w-0 truncate text-muted-foreground line-through">
                              {label}
                            </span>
                          ) : !isShown(part.id) ? (
                            // Hidden by this width, a closed section or a tab.
                            <span className="min-w-0 flex-1 px-2 text-xs/relaxed">
                              <span className="block truncate font-medium">
                                {label}
                              </span>
                              <span className="flex items-center gap-1.5 text-muted-foreground">
                                <EyeOff className="size-3.5 shrink-0" />
                                Hidden on the page right now
                              </span>
                            </span>
                          ) : (
                            <Button
                              type="button"
                              variant="ghost"
                              className="min-w-0 flex-1 justify-start font-medium"
                              onClick={() => onSelect(part.id)}
                            >
                              <span className="min-w-0 flex-1 truncate text-left">
                                {label}
                              </span>
                              <ArrowUpRight />
                            </Button>
                          )}
                        </div>
                        {excerpts ? (
                          <div className="mt-2">
                            <RevisionExcerpt {...excerpts} />
                          </div>
                        ) : null}
                      </li>
                    );
                  }) ?? [],
              )
            : null}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
