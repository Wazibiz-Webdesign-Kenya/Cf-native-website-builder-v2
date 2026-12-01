// A small line diff for showing a person what a reviewed edit changed.

export interface DiffLine {
  kind: "same" | "removed" | "added" | "skipped";
  text: string;
}

/** Above this many cell comparisons the diff is not worth computing. */
const MAX_CELLS = 4_000_000;
const CONTEXT_LINES = 2;

export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.replace(/\r\n?/g, "\n").split("\n");
  const b = after.replace(/\r\n?/g, "\n").split("\n");
  // Equal heads and tails need no table.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const oldMiddle = a.slice(head, a.length - tail);
  const newMiddle = b.slice(head, b.length - tail);

  const middle: DiffLine[] = [];
  if (oldMiddle.length * newMiddle.length > MAX_CELLS) {
    middle.push(...oldMiddle.map((text) => ({ kind: "removed" as const, text })));
    middle.push(...newMiddle.map((text) => ({ kind: "added" as const, text })));
  } else {
    // Longest common subsequence, filled from the end.
    const table = Array.from({ length: oldMiddle.length + 1 }, () => new Uint32Array(newMiddle.length + 1));
    for (let i = oldMiddle.length - 1; i >= 0; i--) {
      for (let j = newMiddle.length - 1; j >= 0; j--) {
        table[i][j] = oldMiddle[i] === newMiddle[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < oldMiddle.length || j < newMiddle.length) {
      if (i < oldMiddle.length && j < newMiddle.length && oldMiddle[i] === newMiddle[j]) {
        middle.push({ kind: "same", text: oldMiddle[i] });
        i++;
        j++;
      } else if (j >= newMiddle.length || (i < oldMiddle.length && table[i + 1][j] >= table[i][j + 1])) {
        middle.push({ kind: "removed", text: oldMiddle[i++] });
      } else {
        middle.push({ kind: "added", text: newMiddle[j++] });
      }
    }
  }

  const all: DiffLine[] = [
    ...a.slice(0, head).map((text) => ({ kind: "same" as const, text })),
    ...middle,
    ...a.slice(a.length - tail).map((text) => ({ kind: "same" as const, text })),
  ];
  // Keep only the changes and a little context around them.
  const keep = new Array<boolean>(all.length).fill(false);
  all.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let k = Math.max(0, index - CONTEXT_LINES); k <= Math.min(all.length - 1, index + CONTEXT_LINES); k++) keep[k] = true;
  });
  const out: DiffLine[] = [];
  all.forEach((line, index) => {
    if (keep[index]) out.push(line);
    else if (out.length > 0 && out[out.length - 1].kind !== "skipped") out.push({ kind: "skipped", text: "…" });
  });
  return out;
}
