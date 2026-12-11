export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "context" | "note";

export interface DiffLine {
  /** Position in the diff: lines have no other identity and the list is replaced whole. */
  id: number;
  kind: DiffLineKind;
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Classifies unified-diff lines and numbers them from the hunk headers. */
export function parseDiffLines(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  const push = (line: Omit<DiffLine, "id">) => lines.push({ id: lines.length, ...line });
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const raw = diff.endsWith("\n") ? diff.slice(0, -1) : diff;
  if (raw === "") return lines;
  for (const text of raw.split("\n")) {
    const hunk = HUNK.exec(text);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      push({ kind: "hunk", text, oldNo: null, newNo: null });
    } else if (text.startsWith("diff --git ")) {
      inHunk = false;
      push({ kind: "meta", text, oldNo: null, newNo: null });
    } else if (!inHunk) {
      push({ kind: "meta", text, oldNo: null, newNo: null });
    } else if (text.startsWith("+")) {
      push({ kind: "add", text, oldNo: null, newNo: newNo++ });
    } else if (text.startsWith("-")) {
      push({ kind: "del", text, oldNo: oldNo++, newNo: null });
    } else if (text.startsWith("\\")) {
      push({ kind: "note", text, oldNo: null, newNo: null });
    } else {
      push({ kind: "context", text, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return lines;
}
