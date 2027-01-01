/** Something the reviewer is still writing, and the way back to it. */
export interface UnfinishedText {
  kind: "comment" | "reply" | "suggestion";
  /** Opens its box, scrolls to it and puts the cursor at the end. */
  reveal: () => void;
}

export interface UnsavedText extends UnfinishedText {
  /** Everything unsaved, for copying. */
  getText: () => string;
}
