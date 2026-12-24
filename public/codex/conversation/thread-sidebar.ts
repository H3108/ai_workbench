import type { Translator, Thread, Project, AgentData } from '../types';
import { codexIcon } from '../core/codex-icons.ts';

interface SidebarThread {
  id?: string;
  cwd?: string;
  sidebarProject?: { id: string; name?: string };
  projectless?: boolean;
  workspaceKind?: string;
  recencyAt?: number;
  updatedAt?: number;
}

export function titleOf(t: { name?: string | null; preview?: string | null }) {
  return (t.name || t.preview || 'Untitled task').replace(/\s+/g, ' ').trim().slice(0, 110);
}
export function sidebarProjectKey(thread: SidebarThread = {}, unregisteredAsTasks = false) {
  if (thread.sidebarProject) return 'project:' + thread.sidebarProject.id;
  return unregisteredAsTasks || thread.projectless || thread.workspaceKind === 'projectless' || !thread.cwd
    ? '__tasks__'
    : String(thread.cwd).replace(/\/+$/, '');
}
function formatAge(ts: number) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return new Date(ts * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function groupThreads<T extends SidebarThread, P extends { id: string; name?: string; cwd?: string }>(
  threads: T[],
  projects: P[],
  { unregisteredAsTasks = false, pinnedProjects = new Set(), pinnedThreads = new Set() } = {},
) {
  const groups = new Map<
    string,
    { key: string; threads: T[]; name?: string; cwd?: string; recency: number; project?: P }
  >();
  for (const thread of threads) {
    const key = sidebarProjectKey(thread, unregisteredAsTasks);
    const group = groups.get(key) || { key, name: thread.sidebarProject?.name, threads: [] as T[], recency: 0 };
    group.threads.push(thread);
    group.recency = Math.max(group.recency, Number(thread.recencyAt || thread.updatedAt) || 0);
    groups.set(key, group);
  }
  for (const project of projects) {
    const key = 'project:' + project.id;
    const group = groups.get(key) || { key, threads: [], recency: 0 };
    Object.assign(group, { name: project.name ?? group.name, cwd: project.cwd, project });
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.threads.sort((a, b) => Number(pinnedThreads.has(b.id)) - Number(pinnedThreads.has(a.id)));
  }
  return [...groups.values()].sort(
    (a, b) =>
      Number(pinnedProjects.has(b.project?.id)) - Number(pinnedProjects.has(a.project?.id)) ||
      b.recency - a.recency,
  );
}

type SidebarGroup = {
  key: string;
  threads: Thread[];
  name?: string;
  cwd?: string;
  project?: Project;
  recency: number;
};
export function createThreadSidebar({
  t,
  shortPath,
  sidebarProjectName,
  openThread,
  selectProjectFolder,
  showProjectActions,
  showProjectDetails,
  toggleThreadPin,
  archiveThread,
  pinnedThreads,
  pinnedProjects,
  sidebarProjectExpansion,
  saveSidebarProjectExpansion,
}: {
  t: Translator;
  shortPath: (path?: string) => string;
  sidebarProjectName: (key: string) => string;
  openThread: (id: string, thread?: Thread) => Promise<boolean | undefined>;
  selectProjectFolder: (cwd: string, projectId?: string) => void;
  showProjectActions: (project: Project, anchor: HTMLElement) => void;
  showProjectDetails: (project: Project, anchor: HTMLElement) => Promise<void>;
  toggleThreadPin: (id: string) => void;
  archiveThread: (thread: Thread) => void;
  pinnedThreads: Set<string>;
  pinnedProjects: Set<string>;
  sidebarProjectExpansion: Record<string, boolean>;
  saveSidebarProjectExpansion: () => void;
}) {
  function action(icon: string, label: string, onClick: (event: MouseEvent) => void, className = '') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `sidebar-action ${className}`.trim();
    button.title = button.ariaLabel = t(label);
    button.innerHTML = codexIcon(icon);
    button.onclick = onClick;
    return button;
  }
  function syncThreadWorkingRow(row: HTMLElement | null, status: AgentData) {
    if (!row) return;
    const waiting = status?.activeFlags?.some(
      (flag: string) => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput',
    );
    const working = status?.type === 'active' && !waiting;
    row.querySelector<HTMLElement>('.thread-working-spinner')!.hidden = !working;
    if (working) row.setAttribute('aria-description', t('Working'));
    else row.removeAttribute('aria-description');
  }

  function createRow(thread: Thread, activeId: string | undefined) {
    const title = titleOf(thread);
    const row = document.createElement('div');
    row.className = 'thread-item' + (activeId === thread.id ? ' active' : '');
    row.dataset.id = thread.id;
    row.title = [title, shortPath(thread.cwd)].filter(Boolean).join(' — ');
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    const name = document.createElement('span');
    name.className = 'thread-name';
    name.textContent = title;
    const meta = document.createElement('span');
    meta.className = 'thread-meta';
    const time = document.createElement('time');
    time.textContent = formatAge(thread.recencyAt || thread.updatedAt);
    meta.append(time);
    const pinned = pinnedThreads.has(thread.id);
    const pin = action(
      'pin',
      pinned ? 'Unpin chat' : 'Pin chat',
      () => toggleThreadPin(thread.id),
      'sidebar-thread-pin',
    );
    pin.setAttribute('aria-pressed', String(pinned));
    const archive = action('archiveBox', 'Archive chat', () => archiveThread(thread), 'sidebar-thread-archive');
    const spinner = document.createElement('span');
    spinner.className = 'turn-working-spinner thread-working-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    row.append(spinner, name, meta, pin, archive);
    syncThreadWorkingRow(row, thread.status);
    const open = () => {
      openThread(thread.id, thread);
    };
    row.onclick = (event) => {
      if ((event.target as Element).closest('button')) return;
      open();
    };
    row.onkeydown = (event) => {
      if ((event.target as Element).closest('button')) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    };
    return row;
  }

  function createSection(group: SidebarGroup, activeId: string | undefined, currentKey: string, q: string) {
    const expanded =
        Boolean(q) ||
        (Object.hasOwn(sidebarProjectExpansion, group.key)
          ? sidebarProjectExpansion[group.key]
          : group.key === currentKey),
      section = document.createElement('section');
    section.className = 'sidebar-project-group';
    section.dataset.project = group.key;
    const heading = document.createElement('button');
    heading.type = 'button';
    heading.className = 'sidebar-project-row';
    heading.toggleAttribute('data-has-threads', group.threads.length > 0);
    heading.setAttribute('aria-expanded', String(expanded));
    heading.title = group.name || (group.key === '__tasks__' ? t('Tasks') : shortPath(group.key));
    heading.innerHTML = `${codexIcon(group.key === '__tasks__' ? 'messageSquare' : 'folderOpen')}<span class="project-label"></span>`;
    heading.querySelector<HTMLElement>('.project-label')!.textContent =
      group.name || sidebarProjectName(group.key);
    const header = document.createElement('div');
    header.className = 'sidebar-project-header';
    header.append(heading);
    const project = group.project;
    if (project) {
      if (pinnedProjects.has(project.id))
        heading.insertAdjacentHTML('beforeend', codexIcon('pin', 'sidebar-project-pin'));
      const actions = action(
        'ellipsis',
        'Project actions',
        (event) => showProjectActions(project, event.currentTarget as HTMLButtonElement),
        'sidebar-project-menu-button',
      );
      actions.setAttribute('aria-haspopup', 'true');
      actions.setAttribute('aria-controls', 'sidebarProjectMenu');
      const edit = action(
        'squarePen',
        'Edit project',
        (event) => {
          void showProjectDetails(project, event.currentTarget as HTMLButtonElement);
        },
        'sidebar-project-edit-button',
      );
      edit.setAttribute('aria-controls', 'sidebarProjectDetails');
      header.append(actions, edit);
    }
    section.append(header);
    const threads = document.createElement('div');
    threads.className = 'sidebar-project-threads' + (expanded ? ' expanded' : '');
    threads.setAttribute('aria-hidden', String(!expanded));
    threads.inert = !expanded;
    threads.style.setProperty('--sidebar-thread-count', String(group.threads.length));
    function populate() {
      if (threads.childElementCount) return;
      for (const thread of group.threads) threads.append(createRow(thread, activeId));
    }
    heading.onclick = () => {
      if (!group.threads.length && group.cwd) {
        selectProjectFolder(group.cwd, group.project?.id);
        return;
      }
      const next = heading.getAttribute('aria-expanded') !== 'true';
      if (next) populate();
      sidebarProjectExpansion[group.key] = next;
      saveSidebarProjectExpansion();
      heading.setAttribute('aria-expanded', String(next));
      threads.setAttribute('aria-hidden', String(!next));
      threads.inert = !next;
      threads.classList.toggle('expanded', next);
    };
    // Defer large, closed project histories until the first expansion.
    if (expanded || group.threads.length <= 20) populate();
    section.append(threads);
    return section;
  }

  function render(
    list: HTMLElement,
    groups: SidebarGroup[],
    activeId: string | undefined,
    currentKey: string,
    query: string,
    status: string,
  ) {
    const fragment = document.createDocumentFragment();
    // The list may already reflect a move while a thread/read snapshot still names the old project.
    const activeGroup = activeId && groups.find(group => group.threads.some(thread => thread.id === activeId));
    const expandedKey = activeGroup ? activeGroup.key : currentKey;
    for (const group of groups) fragment.append(createSection(group, activeId, expandedKey, query));
    const message = (query && status) || (!groups.length && (query ? 'No matching chats' : 'No chats yet'));
    if (message) {
      const node = document.createElement('div');
      node.className = 'list-state';
      node.setAttribute('role', 'status');
      node.textContent = t(message);
      fragment.append(node);
    }
    const focused = document.activeElement;
    const previous = focused instanceof HTMLElement && list.contains(focused) ? focused : null;
    const threadId = previous?.matches('.thread-item') ? previous.dataset.id : undefined;
    const project = previous?.closest<HTMLElement>('.sidebar-project-group')?.dataset.project;
    list.replaceChildren(fragment);
    if (project && (threadId || previous?.matches('.sidebar-project-row'))) {
      const row = threadId && list.querySelector<HTMLElement>(`.expanded .thread-item[data-id="${CSS.escape(threadId)}"]`);
      const header = list.querySelector<HTMLElement>(`[data-project="${CSS.escape(project)}"] .sidebar-project-row`);
      (row || header)?.focus({ preventScroll: true });
    }
    list.onkeydown = event => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.matches('.sidebar-project-row, .thread-item') ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
      if (event.key === 'ArrowLeft' && target.matches('.thread-item')) {
        event.preventDefault();
        target.closest('section')?.querySelector<HTMLElement>('.sidebar-project-row')?.focus();
        return;
      }
      if (target.matches('.sidebar-project-row[data-has-threads]') &&
          ((event.key === 'ArrowRight' && target.ariaExpanded === 'false') ||
           (event.key === 'ArrowLeft' && target.ariaExpanded === 'true'))) {
        event.preventDefault();
        target.click();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const rows = [...list.querySelectorAll<HTMLElement>('.sidebar-project-row, .expanded .thread-item')];
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 :
        rows.indexOf(target) + (event.key === 'ArrowDown' ? 1 : -1);
      rows[index]?.focus();
    };
  }

  return { render, syncThreadWorkingRow };
}
