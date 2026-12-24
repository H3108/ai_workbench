import {mountProjectDetails} from './project-details.ts';
import { createFolderPicker } from './folder-picker';
import { toError } from '../../common/errors.js';
import type { Rpc, Project } from '../types';
import { createLatestRequestGate } from '../core/ui-core.ts';
import { $, state, t, escapeHtml, currentComposerCwd, shortPath, toast, confirmAction } from '../core/runtime.ts';
import { codexIcon } from '../core/codex-icons.ts';

const DRAFT_PROJECT_KEY = 'codex-webui-project-id';

export function createProjects({
  showEmpty,
  sidebarProjectName,
  closeModelMenu,
  closePermissionMenu,
  rpc,
  renderThreads,
  syncManagedThreads,
  syncSummaryPanel,
  loadPermissionProfiles,
  renderSideFiles,
  syncTerminalWorkspace,
  startNewTask,
  beginComposerDraft,
  clearProjectReferences,
  applyArchivedThreads,
}: {
  showEmpty: () => void;
  sidebarProjectName: (key: string) => string;
  closeModelMenu: () => void;
  closePermissionMenu: () => void;
  rpc: Rpc;
  renderThreads: () => void;
  syncManagedThreads: () => void;
  syncSummaryPanel: () => void;
  loadPermissionProfiles: () => Promise<void>;
  renderSideFiles: () => void;
  syncTerminalWorkspace: (cwd?: string) => void;
  startNewTask: () => void;
  beginComposerDraft: () => void;
  clearProjectReferences: () => void;
  applyArchivedThreads: (ids: string[]) => void;
}) {
  const workspaceContextRequestGate = createLatestRequestGate();
  let workspaceContextController: AbortController | undefined;
  let workspaceContextRefreshedAt = 0;
  const { openFolderPicker } = createFolderPicker(useSelectedFolder);
  const projectRequestGate = createLatestRequestGate();
  let projectListRequest: { revision: number; promise: Promise<void> } | undefined;
  let selectedWorkspaceProjectId: string | null = null;
  let projectSourceFolders: string[] = [];
  async function syncWorkspaceContext(path: string) {
    const requestId = workspaceContextRequestGate.next();
    workspaceContextController?.abort();
    const controller = new AbortController();
    workspaceContextController = controller;
    workspaceContextRefreshedAt = Date.now();
    try {
      const response = await fetch(`/api/workspace/context?cwd=${encodeURIComponent(path)}`, {
          cache: 'no-store', signal: controller.signal,
        }),
        context = await response.json();
      if (!response.ok) throw new Error(context.error || 'Workspace context unavailable');
      if (!workspaceContextRequestGate.isCurrent(requestId) || state.projectless) return;
      state.workspaceContext = context;
      if (!state.active) showEmpty();
    } catch {
      if (!controller.signal.aborted && workspaceContextRequestGate.isCurrent(requestId) && !state.projectless) {
        state.workspaceContext = {
          cwd: path,
          project: path.split('/').filter(Boolean).at(-1) || path,
          environment: 'Local',
          branch: 'No branch',
        };
        if (!state.active) showEmpty();
      }
    } finally {
      if (workspaceContextController === controller) workspaceContextController = undefined;
    }
  }
  function syncProjectControl() {
    const strip = $('#composerWorkspace'),
      button = $('#composerProjectButton');
    strip.hidden = button.hidden = Boolean(state.active);
    const path = currentComposerCwd();
    const selectedId = workspaceProjectId(path);
    $('#composerProjectLabel').textContent =
      state.workspaceProjects.find((project) => project.id === selectedId)?.name ||
      (state.projectless ? t('Select project') : $('#projectName').textContent || t('Select project'));
    button.title = path;
    if (state.active) closeProjectMenu();
  }

  function closeProjectMenu() {
    $('#composerProjectMenu').hidden = true;
    $('#composerProjectButton').setAttribute('aria-expanded', 'false');
  }

  function workspaceProjectId(path?: string) {
    if (!path) return;
    return (
      state.workspaceProjects.find(
        (project) => project.id === selectedWorkspaceProjectId && (project.roots || [project.cwd]).includes(path),
      )?.id || state.workspaceProjects.find((project) => project.cwd === path)?.id
    );
  }

  function renderProjectMenu() {
    const menu = $('#composerProjectOptions'),
      cwd = currentComposerCwd();
    const query = $('#composerProjectSearch').value.trim().toLowerCase();
    const projects: { id?: string; cwd: string; name: string }[] = [...state.workspaceProjects];
    if (state.config.fixedProject && !projects.some((project) => project.cwd === state.config.defaultCwd)) {
      const path = state.config.defaultCwd;
      projects.push({ cwd: path, name: sidebarProjectName(path) });
    }
    menu.replaceChildren();
    const selected = workspaceProjectId(cwd);
    for (const project of projects.filter(
      (project) => project.name.toLowerCase().includes(query) || project.cwd.toLowerCase().includes(query),
    )) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'composer-project-option';
      button.title = project.cwd;
      const checked = project.id ? project.id === selected : project.cwd === cwd;
      button.innerHTML = `${codexIcon('folderOpen')}<span class="composer-project-option-label">${escapeHtml(project.name)}<small dir="auto">${escapeHtml(project.cwd)}</small></span>${checked ? codexIcon('check') : ''}`;
      button.onclick = () => selectProjectFolder(project.cwd, project.id);
      menu.append(button);
    }
    if (!menu.children.length) {
      const empty = document.createElement('div');
      empty.className = 'composer-project-empty';
      empty.textContent = t('No projects found');
      menu.append(empty);
    }
    $('#composerAddProject').hidden = $('#composerOpenFolder').hidden = $('#composerClone').hidden =
      Boolean(state.config.fixedProject);
    $('#projectlessOption').hidden = Boolean(state.config.fixedProject);
    $('#composerProjectlessCheck').hidden = !state.projectless;
  }

  function positionProjectMenu() {
    const menu = $('#composerProjectMenu'),
      strip = $('#composerWorkspace'),
      button = $('#composerProjectButton');
    if (menu.hidden) return;
    menu.style.setProperty(
      '--project-menu-left',
      Math.min(button.offsetLeft, Math.max(0, strip.clientWidth - menu.offsetWidth)) + 'px',
    );
    menu.style.setProperty('--project-menu-max-height', Math.max(0, strip.getBoundingClientRect().top - 11) + 'px');
  }

  window.addEventListener('resize', positionProjectMenu);

  function toggleProjectMenu() {
    const menu = $('#composerProjectMenu');
    if (!menu.hidden) {
      closeProjectMenu();
      return;
    }
    closeModelMenu();
    closePermissionMenu();
    $('#composerProjectSearch').value = '';
    renderProjectMenu();
    menu.hidden = false;
    positionProjectMenu();
    $('#composerProjectButton').setAttribute('aria-expanded', 'true');
    $('#composerProjectSearch').focus();
    void refreshWorkspaceProjects();
  }

  function refreshWorkspaceProjects() {
    if (projectListRequest && projectRequestGate.isCurrent(projectListRequest.revision)) return projectListRequest.promise;
    const revision = projectRequestGate.next();
    const promise = rpc('host/project/list').then(({ data }) => {
      if (!projectRequestGate.isCurrent(revision) || !Array.isArray(data)) return;
      const changed = JSON.stringify(data) !== JSON.stringify(state.workspaceProjects);
      state.workspaceProjects = data;
      if (!state.active && !state.config.fixedProject) restoreComposerProject();
      if (!changed) return;
      syncProjectControl();
      renderThreads();
      if (!$('#composerProjectMenu').hidden) renderProjectMenu();
    }).catch(() => {
      /* Directory picking stays available on older app-servers. */
    }).finally(() => {
      if (projectListRequest?.promise === promise) projectListRequest = undefined;
    });
    projectListRequest = { revision, promise };
    return promise;
  }

  $('#composerProjectSearch').oninput = renderProjectMenu;
  $('#composerOpenFolder').onclick = () => {
    closeProjectMenu();
    openFolderPicker();
  };
  $('#composerClone').onclick = () => {
    closeProjectMenu();
    openFolderPicker(undefined, true);
  };
  $('#composerAddProject').onclick = () => {
    closeProjectMenu();
    openProjectCreation();
  };
  document.addEventListener('click', (event) => {
    if (!event.composedPath().includes($('#composerWorkspace'))) closeProjectMenu();
  });
  $('#composerWorkspace').addEventListener('keydown', (event) => {
    if ($('#composerProjectMenu').hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeProjectMenu();
      $('#composerProjectButton').focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const items: HTMLElement[] = [
        $('#composerProjectSearch'),
        ...$('#composerProjectMenu').querySelectorAll<HTMLButtonElement>('button:not([hidden])'),
      ];
      const index = items.indexOf(document.activeElement as HTMLElement);
      event.preventDefault();
      items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1) + items.length) % items.length]?.focus();
    } else if (event.key === 'Enter' && event.target === $('#composerProjectSearch')) {
      event.preventDefault();
      $('#composerProjectOptions button')?.click();
    }
  });
  function renderProjectSources() {
    const rows = $('#projectSourceRows'),
      empty = !projectSourceFolders.length;
    $('#projectSourceEmpty').hidden = !empty;
    $('#projectSourceHost').hidden = empty || Boolean(editingProject);
    $('#projectSourceAddMore').hidden = empty;
    rows.hidden = empty;
    rows.replaceChildren();
    for (const [index, path] of projectSourceFolders.entries()) {
      const row = document.createElement('div'),
        name = sidebarProjectName(path);
      row.className = 'project-source-row';
      row.title = path;
      const showPrimary = index === 0 && (!editingProject || projectSourceFolders.length > 1);
      row.innerHTML = `${codexIcon('folderOpen')}<span>${escapeHtml(name)}</span>${showPrimary ? '<span class="project-source-primary">' + escapeHtml(t('Primary')) + '</span>' : ''}`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'icon-button';
      remove.setAttribute('aria-label', t('Remove {name}', { name }));
      remove.innerHTML = codexIcon('x');
      remove.onclick = () => {
        projectSourceFolders = projectSourceFolders.filter((folder) => folder !== path);
        renderProjectSources();
        $(projectSourceFolders.length ? '#projectSourceAddMore' : '#projectSourceAddFirst').focus();
      };
      row.append(remove);
      rows.append(row);
    }
  }
  let editingProject: Project | null = null;
  function openProjectCreation(project: Project | null = null) {
    editingProject = project;
    projectSourceFolders = project ? [...project.roots] : [];
    const dialog = $('#projectCreateDialog');
    const remove = $('#projectEditRemove');
    dialog.classList.toggle('editing', Boolean(project));
    remove.hidden = !project;
    remove.textContent = t(
      ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) ? 'Remove local project' : 'Remove project',
    );
    $('#projectCreateName').value = project?.name || '';
    $('#projectCreateTitle').textContent = t(project ? 'Edit project' : 'Create project');
    $('#projectCreateSubmit').textContent = t(project ? 'Save' : 'Create project');
    $('#projectCreateError').hidden = true;
    renderProjectSources();
    dialog.showModal();
  }
  for (const id of ['#projectSourceAddFirst', '#projectSourceAddMore']) $(id).onclick = openFolderPicker;
  for (const id of ['#projectCreateClose', '#projectCreateCancel'])
    $(id).onclick = () => $('#projectCreateDialog').close();
  $('#projectCreateForm').onsubmit = async (event) => {
    event.preventDefault();
    const dialog = $('#projectCreateDialog'),
      button = $('#projectCreateSubmit'),
      errorLabel = $('#projectCreateError');
    if (button.disabled || projectActionInFlight) return;
    const name = $('#projectCreateName').value.trim();
    const original = editingProject;
    errorLabel.hidden = true;
    try {
      if (!name) throw new Error('Enter a project name');
      if (!projectSourceFolders.length) throw new Error('Add at least one source folder');
      button.disabled = true;
      const fields = { name, roots: projectSourceFolders };
      const project = (
        original
          ? await rpc('host/project/update', { ...fields, projectId: original.id })
          : await rpc('host/project/add', fields)
      ) as Project;
      projectRequestGate.next();
      state.workspaceProjects = [project, ...state.workspaceProjects.filter((item) => item.id !== project.id)];
      if (dialog.open) {
        dialog.close();
        if (!original) selectProjectFolder(project.cwd, project.id);
        else {
          if (!state.active) restoreComposerProject();
          syncProjectControl();
          renderThreads();
          syncManagedThreads();
        }
      }
    } catch (cause) {
      const error = toError(cause);
      if (dialog.open) {
        errorLabel.textContent = t(error.message);
        errorLabel.hidden = false;
      }
    } finally {
      button.disabled = false;
    }
  };
  function setWorkspace(path: string, projectId: string | null | undefined = workspaceProjectId(path)) {
    const resolved = path.replace(/^~/, state.config.home);
    const name = resolved.split(/[\\/]/).filter(Boolean).at(-1) || resolved;
    const changedWorkspace = state.projectless || state.workspaceContext?.cwd !== resolved;
    state.projectless = false;
    selectedWorkspaceProjectId = projectId || null;
    if (changedWorkspace) state.workspaceContext = { cwd: resolved, project: name, environment: 'Local', branch: null };
    $('#projectPath').textContent = shortPath(resolved);
    $('#projectName').textContent = name;
    const threadPath = $('#threadPath') as HTMLButtonElement;
    threadPath.textContent = shortPath(resolved);
    threadPath.title = resolved;
    threadPath.setAttribute('aria-label', t('Select project'));
    threadPath.hidden = false;
    threadPath.disabled = state.config.fixedProject;
    syncProjectControl();
    if (!state.active) {
      $('#threadPath').textContent = shortPath(resolved);
      showEmpty();
    }
    if (!$('#summaryPanel').hidden) syncSummaryPanel();
    if (changedWorkspace || Date.now() - workspaceContextRefreshedAt >= 10000) {
      void syncWorkspaceContext(resolved);
      if (state.connected) void loadPermissionProfiles();
    }
    renderSideFiles();
    syncTerminalWorkspace(resolved);
  }
  function setProjectless() {
    const changedWorkspace = !state.projectless || state.workspaceContext !== null;
    workspaceContextRequestGate.next();
    workspaceContextController?.abort();
    state.projectless = true;
    state.workspaceContext = null;
    selectedWorkspaceProjectId = null;
    $('#projectPath').textContent = '~';
    $('#projectName').textContent = t('Tasks');
    const threadPath = $('#threadPath') as HTMLButtonElement;
    threadPath.textContent = '';
    threadPath.title = '';
    threadPath.hidden = true;
    if (!state.active) {
      $('#threadPath').textContent = '';
      showEmpty();
    }
    syncProjectControl();
    if (!$('#summaryPanel').hidden) syncSummaryPanel();
    if (changedWorkspace && state.connected) void loadPermissionProfiles();
    renderSideFiles();
    syncTerminalWorkspace();
  }

  function restoreComposerProject() {
    if (state.config.fixedProject) return;
    const draftProjectId = sessionStorage.getItem(DRAFT_PROJECT_KEY);
    const project = state.workspaceProjects.find((item) => item.id === draftProjectId);
    if (project) {
      if (selectedWorkspaceProjectId !== project.id || currentComposerCwd() !== project.cwd)
        setWorkspace(project.cwd, project.id);
    } else if (!state.projectless) setProjectless();
  }

  function resetComposerProject() {
    sessionStorage.removeItem(DRAFT_PROJECT_KEY);
    if (state.config.fixedProject) setWorkspace(state.config.defaultCwd);
    else setProjectless();
  }
  function selectProjectFolder(path: string, projectId?: string) {
    closeProjectMenu();
    if (state.active) startNewTask();
    if (path !== currentComposerCwd()) {
      beginComposerDraft();
      clearProjectReferences();
    }
    setWorkspace(path, projectId);
    if (selectedWorkspaceProjectId) sessionStorage.setItem(DRAFT_PROJECT_KEY, selectedWorkspaceProjectId);
    else sessionStorage.removeItem(DRAFT_PROJECT_KEY);
    renderThreads();
    $('#prompt').focus();
  }
  async function useSelectedFolder() {
    let path = state.folderBrowse.selected;
    if (!path) return;
    const selected = path;
    const dialog = $('#folderDialog'),
      button = $('#folderConfirm');
    if ($('#projectCreateDialog').open) {
      if (!projectSourceFolders.includes(path)) projectSourceFolders = [...projectSourceFolders, path];
      $('#projectCreateError').hidden = true;
      dialog.close();
      renderProjectSources();
      $('#projectSourceAddMore').focus();
      return;
    }
    button.disabled = true;
    try {
      const project = (await rpc('host/project/add', { cwd: path })) as Project;
      path = project.cwd;
      projectRequestGate.next();
      state.workspaceProjects = [project, ...state.workspaceProjects.filter((item) => item.id !== project.id)];
    } catch (cause) {
      const error = toError(cause);
      if (!/method.*(?:not found|not available|unknown)|unknown.*method/i.test(error.message)) {
        if (dialog.open) {
          $('#folderStatus').hidden = false;
          $('#folderStatus').textContent = t(error.message);
        }
        return;
      }
    } finally {
      button.disabled = false;
    }
    if (!dialog.open || state.folderBrowse.selected !== selected) return;
    dialog.close();
    if (path) selectProjectFolder(path);
  }
  function useProjectless() {
    closeProjectMenu();
    if (state.active) startNewTask();
    if (!state.projectless) {
      beginComposerDraft();
      clearProjectReferences();
    }
    resetComposerProject();
    renderThreads();
    $('#prompt').focus();
  }
  function readPinnedItems(key: string): Set<string> {
    try {
      const ids = JSON.parse(localStorage.getItem(key) || '[]');
      if (Array.isArray(ids)) return new Set(ids.filter((id) => typeof id === 'string'));
    } catch {}
    return new Set();
  }
  const PINNED_PROJECTS_KEY = 'codex-webui-pinned-projects';
  const PINNED_THREADS_KEY = 'codex-webui-pinned-threads';
  const pinnedProjects = readPinnedItems(PINNED_PROJECTS_KEY);
  const pinnedThreads = readPinnedItems(PINNED_THREADS_KEY);
  function toggleSidebarPin(items: Set<string>, key: string, id: string) {
    if (!items.delete(id)) items.add(id);
    localStorage.setItem(key, JSON.stringify([...items]));
    renderThreads();
  }

  const sidebarProjectMenu = $('#sidebarProjectMenu');
  const {showProjectDetails,closeProjectDetails}=mountProjectDetails({rpc,pinnedProjects,openFolderPicker,openProjectCreation,togglePin:(id)=>toggleSidebarPin(pinnedProjects,PINNED_PROJECTS_KEY,id)});
  let projectMenuTarget: { project: Project; anchor: HTMLElement } | null = null;
  let projectActionInFlight = false;
  function showProjectActions(project: Project, anchor: HTMLElement) {
    if (projectActionInFlight) return;
    closeProjectDetails();
    if (sidebarProjectMenu.matches(':popover-open')) {
      sidebarProjectMenu.hidePopover();
      if (projectMenuTarget?.project.id === project.id) return;
    }
    projectMenuTarget = { project, anchor };
    const pin = sidebarProjectMenu.querySelector<HTMLElement>('[data-project-action="pin"]')!;
    pin.replaceChildren();
    pin.insertAdjacentHTML('beforeend', codexIcon('pin'));
    pin.append(t(pinnedProjects.has(project.id) ? 'Unpin project' : 'Pin project'));
    (sidebarProjectMenu as HTMLElement & { showPopover(options: { source: HTMLElement }): void }).showPopover({
      source: anchor,
    });
    const rect = anchor.getBoundingClientRect();
    const left = Math.min(rect.left, innerWidth - sidebarProjectMenu.offsetWidth - 8);
    const top =
      rect.bottom + sidebarProjectMenu.offsetHeight + 8 <= innerHeight
        ? rect.bottom
        : Math.max(8, rect.top - sidebarProjectMenu.offsetHeight);
    Object.assign(sidebarProjectMenu.style, { left: `${Math.max(8, left)}px`, top: `${top}px` });
    pin.focus();
  }
  sidebarProjectMenu.onclick = (event) => {
    const action = (event.target as Element).closest<HTMLElement>('[data-project-action]')?.dataset.projectAction;
    if (!action || !projectMenuTarget || projectActionInFlight) return;
    const { project, anchor } = projectMenuTarget;
    sidebarProjectMenu.hidePopover();
    if (action === 'new-chat') return selectProjectFolder(project.cwd, project.id);
    if (action === 'pin') return toggleSidebarPin(pinnedProjects, PINNED_PROJECTS_KEY, project.id);
    if (action === 'edit') {
      const currentAnchor = anchor.isConnected
        ? anchor
        : document.querySelector<HTMLElement>(
            `[data-project="project:${CSS.escape(project.id)}"] .sidebar-project-menu-button`,
          );
      void showProjectDetails(project, currentAnchor ?? $('#sidebar'));
      return;
    }
    if (action === 'folders') return openFolderPicker(project.cwd);
    void runProjectAction(action, project);
  };

  $('#projectEditRemove').onclick = async (event) => {
    const project = editingProject;
    const button = event.currentTarget as HTMLButtonElement;
    const submit = $('#projectCreateSubmit');
    if (!project || submit.disabled || projectActionInFlight) return;
    button.disabled = true;
    try {
      if ((await runProjectAction('remove', project)) && editingProject?.id === project.id) {
        $('#projectCreateDialog').close();
      }
    } finally {
      button.disabled = false;
    }
  };

  async function runProjectAction(action: string, project: Project) {
    const archive = action === 'archive';
    if (
      !await confirmAction(
        t(archive ? 'Archive all chats in “{name}”?' : 'Remove “{name}” from the project list?', {
          name: project.name,
        }),
        archive ? 'Archive' : 'Remove',
      )
    )
      return false;
    projectActionInFlight = true;
    try {
      const { archivedThreadIds, error } = await rpc(
        archive ? 'host/project/archive-threads' : 'host/project/remove',
        { projectId: project.id },
      );
      if (archive) {
        applyArchivedThreads(archivedThreadIds);
        if (error) throw new Error(error);
      } else {
        projectRequestGate.next();
        state.workspaceProjects = state.workspaceProjects.filter((item) => item.id !== project.id);
        if (sessionStorage.getItem(DRAFT_PROJECT_KEY) === project.id)
          sessionStorage.removeItem(DRAFT_PROJECT_KEY);
        if (pinnedProjects.delete(project.id))
          localStorage.setItem(PINNED_PROJECTS_KEY, JSON.stringify([...pinnedProjects]));
        if (!state.active) restoreComposerProject();
        syncProjectControl();
        renderThreads();
        syncManagedThreads();
      }
      toast(t(archive ? 'Project chats archived' : 'Project removed'));
      return true;
    } catch (cause) {
      const error = toError(cause);
      toast(t(error.message));
      return false;
    } finally {
      projectActionInFlight = false;
    }
  }
  return {
    refreshWorkspaceProjects,
    closeProjectMenu,
    resetComposerProject,
    restoreComposerProject,
    syncProjectControl,
    setProjectless,
    setWorkspace,
    toggleProjectMenu,
    useProjectless,
    workspaceProjectId,
    openFolderPicker,
    selectProjectFolder,
    showProjectActions,
    showProjectDetails,
    toggleSidebarPin,
    pinnedThreads,
    PINNED_THREADS_KEY,
    pinnedProjects,
  };
}
