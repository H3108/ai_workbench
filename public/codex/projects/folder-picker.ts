import { toError } from '../../common/errors.js';
import { createLatestRequestGate } from '../core/ui-core';
import { $, state, t, escapeHtml, currentComposerCwd } from '../core/runtime';
import { codexIcon } from '../core/codex-icons';

export function createFolderPicker(useSelectedFolder: () => Promise<void>) {
  const folderRequestGate = createLatestRequestGate();
  const folderDialog = $('#folderDialog');
  const folderPathInput = $('#folderPathInput');
  const folderList = $('#folderList');
  const cloneUrl = $('#cloneUrl');
  let cloning = false;
  let chooseParent: ((path: string) => void) | undefined;
  let folderPathTimer: ReturnType<typeof setTimeout> | undefined;
  function updateFolderSelection() {
    const selection = $('#folderSelection');
    selection.textContent = state.folderBrowse.selected || t('No folder selected');
    selection.title = state.folderBrowse.selected || '';
    $('#folderConfirm').disabled = chooseParent
      ? !state.folderBrowse.loaded || folderPathInput.value.trim() !== state.folderBrowse.path
      : cloning
      ? !state.folderBrowse.loaded || folderPathInput.value.trim() !== state.folderBrowse.path || !cloneUrl.value.trim()
      : !state.folderBrowse.selected;
    $('#folderSelectCurrent').hidden =
      cloning || !state.folderBrowse.selectable ||
      Boolean(state.folderBrowse.selected) ||
      folderPathInput.value.trim() !== state.folderBrowse.path;
  }
  async function loadFolders(path: string, { select = true } = {}) {
    clearTimeout(folderPathTimer);
    path = path.trim();
    if (!path || !folderDialog.open) return;
    $('#folderCreate').hidden = true;
    const requestId = folderRequestGate.next();
    const previousInput = folderPathInput.value;
    const confirm = $('#folderConfirm'),
      up = $('#folderUp'),
      create = $('#folderCreateOpen');
    const status = $('#folderStatus');
    status.hidden = true;
    state.folderBrowse.selected = null;
    updateFolderSelection();
    $('#folderSelectCurrent').hidden = true;
    confirm.disabled = up.disabled = create.disabled = true;
    if (!state.folderBrowse.loaded) {
      folderList.innerHTML = '<div class="list-state">Loading folders…</div>';
    }
    try {
      const response = await fetch(`/api/folders?path=${encodeURIComponent(path)}`);
      const data = await response.json();
      if (!folderDialog.open || !folderRequestGate.isCurrent(requestId)) return;
      if (!response.ok) throw new Error(data.error || 'Cannot browse folder');
      const selectable = data.selectable !== false;
      state.folderBrowse = {
        path: data.path,
        parent: data.parent,
        selected: select && selectable ? data.path : null,
        loaded: true,
        selectable,
      };
      if (folderPathInput.value === previousInput) {
        if (folderPathInput.value !== data.path) folderPathInput.value = data.path;
        folderPathInput.title = data.path;
      }
      if (!selectable) showFolderStatus('Choose a project folder inside this directory');
      const returnFocus = folderList.contains(document.activeElement);
      folderList.replaceChildren();
      function appendPage(page: typeof data) {
        for (const folder of page.folders) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'folder-item';
          button.innerHTML = `${codexIcon('folderOpen')}<span>${escapeHtml(folder.name)}</span>`;
          button.onclick = () => loadFolders(folder.path);
          folderList.append(button);
        }
        if (page.nextOffset == null) return;
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'folder-item';
        more.textContent = t('Load more');
        more.onclick = async () => {
          more.disabled = true;
          try {
            const response = await fetch(`/api/folders?${new URLSearchParams({ path: data.path, offset: String(page.nextOffset) })}`);
            if (!response.ok) throw new Error('Cannot browse folder');
            const next = await response.json();
            if (!folderDialog.open || !folderRequestGate.isCurrent(requestId)) return;
            more.remove();
            appendPage(next);
          } catch { if (more.isConnected) showFolderStatus('Could not load more files. Try again.'); }
          finally { more.disabled = false; }
        };
        folderList.append(more);
      }
      appendPage(data);
      if (!data.folders.length) folderList.innerHTML = '<div class="list-state">No subfolders</div>';
      if (returnFocus) folderPathInput.focus();
    } catch (cause) {
      const error = toError(cause);
      if (!folderDialog.open || !folderRequestGate.isCurrent(requestId)) return;
      const message = /outside allowed roots/i.test(error.message)
        ? 'This folder is outside the available locations'
        : /ENOENT|directory not found/i.test(error.message)
          ? 'Folder not found'
          : error.message;
      showFolderStatus(message);
    } finally {
      if (folderDialog.open && folderRequestGate.isCurrent(requestId)) {
        updateFolderSelection();
        up.disabled = !state.folderBrowse.parent;
        create.disabled = !state.folderBrowse.loaded;
      }
    }
  }
  folderPathInput.addEventListener('input', (event) => {
    clearTimeout(folderPathTimer);
    folderRequestGate.next();
    $('#folderCreateOpen').disabled = true;
    $('#folderCreate').hidden = true;
    state.folderBrowse.selected = null;
    $('#folderStatus').hidden = true;
    updateFolderSelection();
    if (event instanceof InputEvent && event.isComposing) return;
    const path = folderPathInput.value.trim();
    if (path) folderPathTimer = setTimeout(() => void loadFolders(path), 220);
  });
  folderPathInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void loadFolders(folderPathInput.value);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const folders = Array.from(folderList.querySelectorAll<HTMLButtonElement>('.folder-item'));
      const next = event.key === 'ArrowDown' ? folders[0] : folders.at(-1);
      if (!next) return;
      event.preventDefault();
      next.focus();
    }
  });
  folderList.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const folders = Array.from(folderList.querySelectorAll<HTMLButtonElement>('.folder-item'));
    const current = folders.findIndex((folder) => folder === document.activeElement);
    if (current < 0) return;
    const next = folders[current + (event.key === 'ArrowDown' ? 1 : -1)];
    event.preventDefault();
    (next ?? folderPathInput).focus();
  });
  $('#folderUp').onclick = () => {
    if (state.folderBrowse.parent) void loadFolders(state.folderBrowse.parent);
  };
  cloneUrl.oninput = updateFolderSelection;
  cloneUrl.onkeydown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      $('#folderConfirm').click();
    }
  };
  $('#folderConfirm').onclick = () => {
    if (chooseParent) {
      const selected = chooseParent;
      const { path } = state.folderBrowse;
      folderDialog.close();
      selected(path);
    } else if (cloning) void createProjectFolder(true);
    else void useSelectedFolder();
  };
  function showFolderStatus(message: string) {
    const status = $('#folderStatus');
    status.textContent = t(message);
    status.hidden = false;
  }
  function folderLocations() {
    return (
      state.config.projectLocations ||
      (state.config.projectRoots || []).map((path) => ({
        path,
        kind: path === state.config.home ? 'home' : 'folder',
      }))
    );
  }
  function folderLocationFor(path: string, locations: ReturnType<typeof folderLocations>) {
    return locations.reduce<(typeof locations)[number] | null>((closest, location) => {
      const root = location.path;
      const separator = root.includes('\\') ? '\\' : '/';
      const contains = path === root || path.startsWith(root.endsWith(separator) ? root : root + separator);
      return contains && (!closest || root.length > closest.path.length) ? location : closest;
    }, null);
  }
  function openFolderPicker(eventOrPath?: Event | string, clone = false, onParent?: (path: string) => void) {
    const dialog = $('#folderDialog');
    if (dialog.open || dialog.querySelector('form')!.inert) return;
    clearTimeout(folderPathTimer);
    folderRequestGate.next();
    const browsePath = typeof eventOrPath === 'string' ? eventOrPath : null;
    chooseParent = onParent;
    const browsing = Boolean(browsePath) && !chooseParent;
    const fixed = Boolean(state.config.fixedProject) && !browsePath && !chooseParent;
    const pathInput = $('#folderPathInput');
    const pickingSource = $('#projectCreateDialog').open;
    cloning = clone && !fixed;
    $('#cloneFields').hidden = !cloning;
    cloneUrl.value = '';
    $('#folderConfirm').textContent = t(chooseParent ? 'Use this folder' : cloning ? 'Clone' : 'Use folder');
    dialog.classList.toggle('fixed-project', fixed);
    dialog.classList.toggle('browse-only', browsing);
    $('#folderTitle').textContent = t(
      chooseParent ? 'Choose parent folder' : cloning ? 'Clone Git repository' : browsing ? 'Browse project folders' :
        pickingSource ? 'Choose a source folder' : 'Open existing folder',
    );
    $('#folderHint').hidden = pickingSource || Boolean(browsePath);
    $('#folderHint').textContent = t(
      fixed
        ? 'This instance uses a fixed project. Set AI_WORKBENCH_PROJECT_ROOTS on the server to enable project switching.'
        : cloning ? 'Choose a parent folder for a public GitHub, GitLab.com, Gitee or Bitbucket.org repository.'
        : 'Choose where new tasks should work.',
    );
    $('#folderCancel').textContent = t(fixed || browsing ? 'Close' : 'Cancel');
    pathInput.readOnly = fixed;
    $('#folderCreate').hidden = true;
    $('#folderLocations').hidden = true;
    $('#folderStatus').hidden = true;
    if (fixed) {
      pathInput.value = state.config.defaultCwd;
      pathInput.title = state.config.defaultCwd;
      dialog.showModal();
      return;
    }
    const locations = folderLocations();
    state.folderBrowse = { path: '', parent: null, selected: null };
    const cwd = currentComposerCwd();
    const current = folderLocationFor(cwd, locations);
    const fallback =
      locations.find((location) => location.kind === 'source') ||
      locations.find((location) => location.kind === 'home') ||
      locations[0];
    const initialPath = browsePath || (current ? cwd : state.config.defaultCwd || fallback?.path || '~');
    const shortcuts = $('#folderLocations');
    shortcuts.replaceChildren();
    shortcuts.hidden = locations.length < 2 || browsing;
    if (!shortcuts.hidden) {
      for (const location of locations) {
        const jump = document.createElement('button');
        jump.type = 'button';
        jump.title = jump.textContent = location.path;
        jump.onclick = () => loadFolders(location.path, { select: false });
        shortcuts.append(jump);
      }
    }
    pathInput.value = pathInput.title = initialPath;
    dialog.showModal();
    if (cloning) cloneUrl.focus();
    loadFolders(initialPath, { select: false });
  }
  $('#folderSelectCurrent').onclick = () => {
    if (!state.folderBrowse.selectable) return;
    state.folderBrowse.selected = state.folderBrowse.path;
    $('#folderStatus').hidden = true;
    updateFolderSelection();
    $('#folderConfirm').focus();
  };
  $('#folderCreateOpen').onclick = () => {
    clearTimeout(folderPathTimer);
    folderRequestGate.next();
    $('#folderStatus').hidden = true;
    $('#folderPathInput').value = state.folderBrowse.path;
    $('#folderCreate').hidden = false;
    const input = $('#folderNameInput');
    input.value = '';
    input.focus();
  };
  $('#folderCreateCancel').onclick = () => {
    $('#folderCreate').hidden = true;
    $('#folderCreateOpen').focus();
  };
  async function createProjectFolder(clone = false) {
    const parent = state.folderBrowse.path;
    const repository = clone ? cloneUrl.value.trim() : undefined;
    const name = repository?.replace(/\/$/, '').split('/').pop()?.replace(/\.git$/i, '') ?? $('#folderNameInput').value.trim();
    if (!name) return showFolderStatus(clone ? 'Enter a public HTTPS repository URL without credentials' : 'Invalid folder name');
    if (!state.folderBrowse.loaded || parent !== folderPathInput.value.trim()) return;
    const form = folderDialog.querySelector('form')!;
    if (form.inert) return;
    const request = folderRequestGate.next();
    const confirm = $('#folderConfirm');
    form.inert = true;
    if (clone) confirm.textContent = t('Cloning…');
    try {
      const response = await fetch('/api/folders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent, name, repository }),
      });
      const data = await response.json();
      if (!folderDialog.open || !folderRequestGate.isCurrent(request)) return;
      if (!response.ok) throw new Error(/EEXIST/.test(data.error) ? 'A folder with this name already exists' : data.error);
      if (clone) {
        cloning = false;
        $('#cloneFields').hidden = true;
        $('#folderTitle').textContent = t('Open existing folder');
        $('#folderHint').hidden = true;
      }
      await loadFolders(data.path);
      if (clone && state.folderBrowse.selected === data.path) await useSelectedFolder();
    } catch (cause) {
      if (folderDialog.open && folderRequestGate.isCurrent(request)) showFolderStatus(toError(cause).message);
    } finally {
      form.inert = false;
      confirm.textContent = t(chooseParent ? 'Use this folder' : cloning ? 'Clone' : 'Use folder');
    }
  }
  $('#folderCreateConfirm').onclick = () => createProjectFolder();
  $('#folderNameInput').onkeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void createProjectFolder();
    }
  };
  return { openFolderPicker, loadFolders };
}
