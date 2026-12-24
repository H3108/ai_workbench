import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { basename, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

type Project = { id: string; name: string; roots: {path: string}[] };
type Page = { data: readonly Project[]; nextCursor?: string | null };
type Repository = { common: string; folder?: string; origin?: string; subdir: string };
type Candidate = { project: Project; git: Repository | null; managed: boolean };
type Thread = { id?: string | number; cwd?: string; projectId?: string | null; projectless?: boolean; workspaceKind?: string };
type ProjectRequest = (method: "project/list", params: {limit: number; cursor?: string | null}) => Promise<Page>;

async function repository(cwd: string): Promise<Repository | null> {
  try {
    const path = await realpath(cwd);
    const git = async (...args: string[]) => (await run('git', args, {cwd: path, timeout: 1500})).stdout.trim();
    const [root, common] = (await git('rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir')).split(/\r?\n/);
    if (!root || !common) return null;
    const origin = await git('config', '--get', 'remote.origin.url').catch(() => '');
    return {common, origin, folder: basename(root), subdir: relative(root, path)};
  } catch {
    return null;
  }
}

function matchProject(repo: Repository | null, candidates: Candidate[], hint?: string) {
  if (!repo) return null;
  const shared = candidates.filter(({git}) => git?.common === repo.common);
  const regular = shared.filter(candidate => !candidate.managed);
  let matches = regular.length ? regular : shared;
  if (!matches.length && repo.origin) {
    matches = candidates.filter(({git, managed}) => !managed && git?.origin === repo.origin);
  }
  let best = null, score = Infinity;
  for (const {project, git, managed} of matches) {
    if (!git) continue;
    const sameFolder = repo.folder === git.folder;
    let rank = 5;
    if (git.subdir === repo.subdir) rank = sameFolder ? 0 : 1;
    else if (project.id === hint) rank = 2;
    else if (!git.subdir) rank = sameFolder ? 3 : 4;
    if (rank < score) {
      best = project;
      score = rank;
    } else if (managed && rank === score && project.id !== best?.id) {
      best = null;
    }
  }
  return best;
}

export function createSidebarProjects(request: ProjectRequest, readRepo = repository) {
  let listing: Promise<Project[]> = Promise.resolve([]), expires = 0;
  const cache = new Map<string, {expires:number; value:Promise<Repository | null>}>();
  const hints = new Map<string | number, string>();

  async function fetchProjects() {
    const projects: Project[] = [];
    let cursor: string | null | undefined;
    do {
      const page: Page = await request('project/list', {limit: 100, cursor});
      projects.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return projects;
  }

  function list() {
    const now = Date.now();
    if (now >= expires) {
      expires = now + 30000;
      listing = fetchProjects().catch(() => []);
      for (const [path, entry] of cache) if (entry.expires <= now) cache.delete(path);
    }
    return listing;
  }

  async function group<T extends Thread>(threads: T[], codexHome: string): Promise<(T & {sidebarProject?: Pick<Project, 'id' | 'name'>})[]> {
    if (!threads.length) return threads;
    const projects = await list();
    if (!projects.length) return threads;
    const now = Date.now();
    const byId = new Map(projects.map(project => [project.id, project]));
    const byPath = new Map<string, Project>();
    for (const project of projects) {
      for (const {path} of project.roots) {
        const key = resolve(path);
        if (!byPath.has(key)) byPath.set(key, project);
      }
    }
    const worktrees = resolve(codexHome, 'worktrees') + sep;
    const pending = new Set<string>();
    const rows = threads.map(thread => {
      const path = thread.cwd && resolve(thread.cwd);
      const projectless = thread.projectless || thread.workspaceKind === 'projectless';
      const project = byId.get(thread.projectId ?? '') ?? (path && !projectless ? byPath.get(path) : undefined);
      const lookup = !project && !projectless && path?.startsWith(worktrees);
      if (lookup && path) pending.add(path);
      return {thread, path, project, lookup};
    });
    const candidates: Candidate[] = [];
    if (pending.size) {
      for (const path of byPath.keys()) pending.add(path);
      const paths = [...pending];
      const metadata = new Map<string, Repository | null>();
      async function worker() {
        while (paths.length) {
          const path = paths.pop()!;
          let entry = cache.get(path);
          if (!entry || entry.expires <= now) {
            entry = {expires: now + 60000, value: readRepo(path)};
            cache.set(path, entry);
            if (cache.size > 1024) cache.delete(cache.keys().next().value!);
          }
          metadata.set(path, await entry.value);
        }
      }
      await Promise.all(Array.from({length: 4}, worker));
      for (const [path, project] of byPath) {
        candidates.push({project, git: metadata.get(path) ?? null, managed: path.startsWith(worktrees)});
      }
      for (const row of rows) {
        if (!row.lookup || !row.path) continue;
        const id = row.thread.id;
        const hint = id == null ? undefined : hints.get(id);
        const git = metadata.get(row.path);
        row.project = git ? matchProject(git, candidates, hint) ?? undefined : byId.get(hint ?? "");
        if (row.project && id != null) {
          hints.set(id, row.project.id);
          if (hints.size > 1024) hints.delete(hints.keys().next().value!);
        }
      }
    }
    return rows.map(({thread, project}) => project
      ? {...thread, sidebarProject: {id: project.id, name: project.name}}
      : thread);
  }

  return {list, group, invalidate() { expires = 0; hints.clear(); cache.clear(); }};
}
