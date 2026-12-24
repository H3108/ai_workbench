import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { searchWorkspaceFiles } from '../../server/workspace/file-search';
import { removeTestDirectory } from '../e2e/browser-runtime.mjs';

const root = await mkdtemp(join(tmpdir(), 'workbench-workspace-volume-'));
try {
  const start = performance.now();
  for (let directory = 0; directory < 100; directory++) {
    const path = join(root, `group-${String(directory).padStart(3, '0')}`);
    await mkdir(path);
    for (let batch = 0; batch < 1000; batch += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, index) => writeFile(join(path, `file-${String(batch + index).padStart(4, '0')}.txt`), '')));
    }
  }
  console.log('100000 files created in', Math.round(performance.now() - start), 'ms');
  for (const label of ['cold', 'warm']) {
    const started = performance.now();
    const result = await searchWorkspaceFiles(root, 'group-099/file-0999.txt');
    assert.deepEqual(result, [{ path: 'group-099/file-0999.txt', kind: 'file' }]);
    console.log(label, (performance.now() - started).toFixed(1), 'ms');
  }
} finally { await removeTestDirectory(root); }
