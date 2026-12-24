import type { AgentData } from '../types';

function cleanDiffPath(value = '') {
  return value.replace(/^[ab]\//, '').replace(/\t.*$/, '');
}

type DiffLine = { type: string; text: string };
type DiffHunk = { header: string; lines: DiffLine[] };
type DiffFile = { path: string; oldPath: string; linesAdded: number; linesDeleted: number; hunks: DiffHunk[] };
export function parseUnifiedDiff(diff = '') {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let linesAdded = 0;
  let linesDeleted = 0;
  for (const raw of String(diff).split('\n')) {
    const git = raw.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (git) {
      file = { path: git[2], oldPath: git[1], linesAdded: 0, linesDeleted: 0, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file && raw.startsWith('+++ ')) {
      file = { path: cleanDiffPath(raw.slice(4)), oldPath: '', linesAdded: 0, linesDeleted: 0, hunks: [] };
      files.push(file);
    }
    if (!file) continue;
    if (raw.startsWith('--- ')) {
      file.oldPath = cleanDiffPath(raw.slice(4));
      continue;
    }
    if (raw.startsWith('+++ ')) {
      file.path = cleanDiffPath(raw.slice(4));
      continue;
    }
    if (raw.startsWith('@@')) {
      hunk = { header: raw, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    let type = 'context';
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      type = 'add';
      file.linesAdded++;
      linesAdded++;
    } else if (raw.startsWith('-') && !raw.startsWith('---')) {
      type = 'delete';
      file.linesDeleted++;
      linesDeleted++;
    } else if (raw.startsWith('\\ No newline')) type = 'meta';
    hunk.lines.push({ type, text: raw.slice(type === 'add' || type === 'delete' || type === 'context' ? 1 : 0) });
  }
  return {
    hasChanges: files.length > 0 && linesAdded + linesDeleted > 0,
    fileCount: files.length,
    linesAdded,
    linesDeleted,
    files,
  };
}

export { unifiedDiffFromFileChanges } from '../../../shared/file-changes.ts';

export function createReviewPreferences(value: AgentData = {}) {
  return {
    mode: value?.mode === 'split' ? 'split' : 'unified',
    wrap: value?.wrap === true,
    expanded: value?.expanded !== false,
  };
}

export function splitDiffHunk(hunk: { lines: DiffLine[] } = { lines: [] }) {
  const rows: { left: DiffLine | null; right: DiffLine | null }[] = [];
  const lines = hunk.lines || [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    if (line.type !== 'delete' && line.type !== 'add') {
      rows.push({ left: line, right: line });
      index++;
      continue;
    }
    const deletes: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (index < lines.length && lines[index].type === 'delete') deletes.push(lines[index++]);
    while (index < lines.length && lines[index].type === 'add') adds.push(lines[index++]);
    const count = Math.max(deletes.length, adds.length);
    for (let row = 0; row < count; row++) rows.push({ left: deletes[row] || null, right: adds[row] || null });
  }
  return rows;
}
