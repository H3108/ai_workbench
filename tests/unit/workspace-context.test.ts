import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { readWorkspaceContext } from '../../server/workspace/workspace-context.ts';

describe('workspace composer context', () => {
  test('reports the selected folder, local environment, and current git branch', async () => {
    const root=mkdtempSync(join(tmpdir(),'codex-webui-context-'));
    try {
      const repo=join(root,'sample-project');mkdirSync(repo);
      execFileSync('git',['init','-b','feature/composer'],{cwd:repo,stdio:'ignore'});
      expect(await readWorkspaceContext(repo,[root])).toEqual({cwd:repo,project:'sample-project',environment:'Local',branch:'feature/composer'});
    } finally { rmSync(root,{recursive:true,force:true}); }
  });

  test('falls back cleanly outside a git repository and rejects escaped paths', async () => {
    const root=mkdtempSync(join(tmpdir(),'codex-webui-context-'));
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = tmpdir();
    try {
      expect(await readWorkspaceContext(root,[root])).toEqual({cwd:root,project:basename(root),environment:'Local',branch:'No branch'});
      await expect(readWorkspaceContext(tmpdir(),[root])).rejects.toThrow('outside allowed roots');
    } finally {
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      rmSync(root,{recursive:true,force:true});
    }
  });
});
