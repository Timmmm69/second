import type { Line } from "./types";

export const activeLine = (line: Line) =>
  ["RESERVED", "RELEASE_PENDING"].includes(line.outcome);

// Keep the original composition for a wholly cancelled order in history.
export function summaryLines(lines: Line[]) {
  const current = lines.filter(line => activeLine(line) ||
    ["HANDED_OVER", "SOLD", "RETURNING", "RETURNED"].includes(line.outcome));
  return current.length ? current : lines;
}
