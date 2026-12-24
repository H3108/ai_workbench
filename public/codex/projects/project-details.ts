import { codexIcon } from '../core/codex-icons.ts';
import type { Rpc, Project } from '../types';
import { $, t } from '../core/runtime.ts';
export function mountProjectDetails({
  rpc,
  pinnedProjects,
  togglePin,
  openFolderPicker,
  openProjectCreation,
}: {
  rpc: Rpc;
  pinnedProjects: Set<string>;
  togglePin: (id: string) => void;
  openFolderPicker: (path: string) => void;
  openProjectCreation: (project: Project) => void;
}) {
  const projectDetails = $('#sidebarProjectDetails');

  let detailsProject: { project: Project } | null = null;
  function closeProjectDetails() {
    detailsProject = null;
    if (projectDetails.matches(':popover-open')) projectDetails.hidePopover();
  }

  async function showProjectDetails(project: Project, anchor: HTMLElement) {
    closeProjectDetails();
    // Track each opening separately so an earlier request cannot fill a reopened card.
    const current = (detailsProject = { project });
    const pinned = pinnedProjects.has(project.id);
    const pin = $('#sidebarProjectDetailsPin');
    pin.title = pin.ariaLabel = t(pinned ? 'Unpin project' : 'Pin project');
    pin.setAttribute('aria-pressed', String(pinned));
    pin.innerHTML = codexIcon('pin');
    $('#sidebarProjectDetailsName').textContent = project.name;
    const path = $('#sidebarProjectDetailsPath');
    path.textContent = path.title = project.cwd;
    const summary = $('#sidebarProjectChatSummary');
    const counts = $('#sidebarProjectChatCounts');
    counts.textContent = t('Loading…');
    summary.hidden = false;
    (projectDetails as HTMLElement & { showPopover(options: { source: HTMLElement }): void }).showPopover({
      source: anchor,
    });
    const rect = anchor.getBoundingClientRect();
    const left = Math.min(
      $('#sidebar').getBoundingClientRect().right - 3,
      innerWidth - projectDetails.offsetWidth - 8,
    );
    const top = Math.max(8, Math.min(rect.top, innerHeight - projectDetails.offsetHeight - 8));
    Object.assign(projectDetails.style, { left: `${Math.max(8, left)}px`, top: `${top}px` });
    $('#sidebarProjectDetailsEdit').focus();
    try {
      const { total, active } = await rpc('host/project/chat-counts', { projectId: project.id });
      if (detailsProject !== current || !projectDetails.matches(':popover-open')) return;
      const totalLabel = t(total === 1 ? '1 chat' : '{count} chats', { count: total });
      const activeLabel = t(active === 1 ? '1 active chat' : '{count} active chats', { count: active });
      counts.textContent = active ? `${totalLabel} · ${activeLabel}` : totalLabel;
    } catch {
      if (detailsProject === current) summary.hidden = true;
    }
  }

  $('#sidebarProjectDetailsPin').onclick = () => {
    const project = detailsProject?.project;
    closeProjectDetails();
    if (project) togglePin(project.id);
  };
  $('#sidebarProjectDetailsFolder').onclick = () => {
    const project = detailsProject?.project;
    closeProjectDetails();
    if (project) openFolderPicker(project.cwd);
  };
  $('#sidebarProjectDetailsEdit').onclick = () => {
    const project = detailsProject?.project;
    closeProjectDetails();
    if (project) openProjectCreation(project);
  };

  return { showProjectDetails, closeProjectDetails };
}
