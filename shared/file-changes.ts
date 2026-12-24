export interface FileChange {
  path?: string;
  filePath?: string;
  kind?: string | { type?: string; move_path?: string | null; movePath?: string | null };
  diff?: string;
  unified_diff?: string;
}

function fileChangeKind(change: FileChange) {
  return typeof change.kind === "string" ? change.kind : change.kind?.type || "update";
}

export function unifiedDiffFromFileChanges(changes: FileChange[] = []) {
  const sections = [];
  for (const change of changes) {
    const path = String(change?.path || change?.filePath || "");
    const diff = String(change?.diff || change?.unified_diff || "").replace(/(?:\r?\n)+$/, "");
    if (!path || !diff || /[\r\n]/.test(path)) continue;
    if (/^diff --git /m.test(diff)) {
      sections.push(diff);
      continue;
    }
    const kind = fileChangeKind(change);
    const oldPath = kind === "add" ? "/dev/null" : `a/${path}`;
    const newPath = kind === "delete" ? "/dev/null" : `b/${path}`;
    const metadata =
      /^--- /m.test(diff) && /^\+\+\+ /m.test(diff) ? diff : `--- ${oldPath}\n+++ ${newPath}\n${diff}`;
    sections.push(`diff --git a/${path} b/${path}\n${metadata}`);
  }
  return sections.length ? sections.join("\n") + "\n" : "";
}
