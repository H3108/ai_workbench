import type { Timer, AgentData, Thread, Rpc, Translator } from '../types';
import { fitComposerPopup, getComposerAutocomplete } from '../core/ui-core.ts';
import { codexIcon } from '../core/codex-icons.ts';
import { titleOf } from '../conversation/thread-sidebar.ts';

const slashCommandCatalog = [
  { id: 'model', title: 'Model', description: 'Choose model and reasoning effort', icon: 'wrench' },
  { id: 'plan', title: 'Plan mode', description: 'Turn plan mode on', icon: 'list' },
  { id: 'goal', title: 'Goal', description: 'Set a goal for Codex to work toward', icon: 'check' },
  { id: 'project', title: 'Project', description: 'Choose project for new tasks', icon: 'folderOpen' },
  { id: 'reasoning', title: 'Reasoning', description: 'Choose reasoning effort', icon: 'wrench' },
  { id: 'init', title: 'Init', description: 'Create an AGENTS.md file with instructions for Codex', icon: 'file' },
  { id: 'mcp', title: 'MCP', description: 'Show MCP server status', icon: 'wrench' },
  { id: 'skills', title: 'Skills', description: 'Choose a skill for the next message', icon: 'file' },
  {
    id: 'compact',
    title: 'Compact',
    description: "Compact this task's context",
    icon: 'list',
    requiresThread: true,
  },
  {
    id: 'status',
    title: 'Status',
    description: 'Show task id, context usage, and rate limits',
    icon: 'info',
    requiresThread: true,
  },
];

export function createComposerAutocomplete({
  state,
  $,
  t,
  rpc,
  escapeHtml,
  shortPath,
  currentComposerCwd,
  resizePrompt,
  openFolderPicker,
  addSkill,
  addPlugin,
  chooseAttachment,
  chooseFolder,
  drawSketch,
  captureTab,
  replaceSuggestion,
  setPlanMode,
  openModelMenu,
  openSettings,
  compactActiveThread,
  queueFollowUp,
  openGoal,
  showStatus,
}: {
  state: ReturnType<typeof import('../core/state').createAppState>;
  $: typeof import('../core/runtime').$;
  t: Translator;
  rpc: Rpc;
  escapeHtml: (value?: unknown) => string;
  shortPath: (path?: string) => string;
  currentComposerCwd: () => string;
  resizePrompt: () => void;
  openFolderPicker: (event?: Event | string) => void;
  addSkill: (skill: AgentData) => void;
  addPlugin: (plugin: AgentData) => void;
  chooseAttachment: () => void;
  chooseFolder: () => void;
  drawSketch: () => void;
  captureTab: (() => void) | null;
  replaceSuggestion: (match: AgentData, replacement: string, reference?: AgentData) => void;
  setPlanMode: (active: boolean) => void;
  openModelMenu: (view?: string) => void;
  openSettings: (page?: string) => void;
  compactActiveThread: () => void;
  queueFollowUp: (event: KeyboardEvent) => boolean;
  openGoal: (objective?: string) => void;
  showStatus: () => void;
}) {
  const addButton = $('#composerAddButton');
  const autocompleteState = {
    match: null as AgentData | null,
    items: [] as AgentData[],
    selected: 0,
    requestId: 0,
    message: '',
  };
  let searchTimer: Timer | undefined, searchRequest: AbortController | null | undefined;
  let pluginCatalog: { cwd: string; request: Promise<AgentData> } | undefined;
  let skillCatalog: { cwd: string; request: Promise<AgentData> } | undefined;
  let insertedTrigger: { original: string; value: string } | undefined;
  function cancelSearch() {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    searchRequest = null;
    autocompleteState.requestId++;
  }
  function closeComposerAutocomplete() {
    const menu = $('#composerAutocomplete');
    cancelSearch();
    pluginCatalog = undefined;
    skillCatalog = undefined;
    insertedTrigger = undefined;
    menu.hidden = true;
    menu.replaceChildren();
    delete menu.dataset.type;
    addButton.setAttribute('aria-expanded', 'false');
    autocompleteState.match = null;
    autocompleteState.items = [];
    autocompleteState.selected = 0;
    autocompleteState.message = '';
  }
  function renderComposerAutocomplete() {
    const menu = $('#composerAutocomplete'),
      items = autocompleteState.items;
    menu.innerHTML = '';
    menu.dataset.type = autocompleteState.match?.type || '';
    addButton.setAttribute('aria-expanded', String(menu.dataset.type === 'add'));
    menu.setAttribute(
      'aria-label',
      t(menu.dataset.type === 'add' ? 'Add' : menu.dataset.type === 'skill' ? 'Skill picker' :
        menu.dataset.type === 'slash' ? 'Slash command menu' : 'Mention menu'),
    );
    const mention = menu.dataset.type === 'mention';
    if (!items.length || (mention && autocompleteState.message)) {
      const empty = document.createElement('div');
      empty.className = 'autocomplete-empty';
      empty.textContent = t(
        autocompleteState.message ||
        (mention ? 'Type to search for files or chats' : 'No commands'));
      menu.append(empty);
    }
    if (items.length) {
      let group = '';
      for (const [index, item] of items.entries()) {
        if (item.group && item.group !== group) {
          group = item.group;
          const label = document.createElement('div');
          label.className = 'autocomplete-group-label';
          label.setAttribute('role', 'presentation');
          label.textContent = t(group);
          menu.append(label);
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'autocomplete-item' + (index === autocompleteState.selected ? ' selected' : '');
        button.dataset.autocompleteId = item.id;
        button.role = 'option';
        button.setAttribute('aria-selected', String(index === autocompleteState.selected));
        const titleIsInterfaceText = menu.dataset.type === 'slash' || item.source === 'action' || item.source === 'add-action';
        button.innerHTML = `${codexIcon(item.icon || 'file')}<span class="autocomplete-copy"><strong class="autocomplete-title"${titleIsInterfaceText ? ' data-i18n-ui' : ''}>${escapeHtml(item.title)}</strong><small class="autocomplete-description">${escapeHtml(item.description)}</small></span>`;
        button.onpointerdown = (event) => event.preventDefault();
        button.onclick = () => selectComposerAutocomplete(index);
        menu.append(button);
      }
    }
    menu.hidden = false;
    fitComposerPopup(menu);
  }
  async function availablePlugins(cwd: string, query = '') {
    if (!state.connected) return [];
    if (pluginCatalog?.cwd !== cwd) {
      const request = rpc('plugin/list', {
        cwd: cwd || undefined, projectless: !state.active && state.projectless, installedOnly: true,
      }).catch((error) => {
        if (pluginCatalog?.request === request) pluginCatalog = undefined;
        throw error;
      });
      pluginCatalog = { cwd, request };
    }
    const { plugins } = await pluginCatalog.request;
    const results = new Map<string, AgentData>();
    for (const plugin of plugins as AgentData[]) {
      if (!plugin.installed || !plugin.enabled || plugin.availability === 'DISABLED_BY_ADMIN' ||
          typeof plugin.id !== 'string' || !plugin.id) continue;
      const title = plugin.title || plugin.name || plugin.id;
      if (!title.toLowerCase().includes(query) && !plugin.id.toLowerCase().includes(query)) continue;
      results.set(plugin.id, {
        id: 'plugin:' + plugin.id, source: 'plugin', name: title, title, icon: 'wrench',
        description: plugin.description || plugin.marketplace || '',
        path: 'plugin://' + plugin.id,
      });
    }
    return [...results.values()];
  }
  function toggleComposerAddMenu() {
    const wasOpen = autocompleteState.match?.type === 'add';
    closeComposerAutocomplete();
    if (wasOpen) return;
    const action = (id: string, title: string, icon: string, description = '', group = 'Add') =>
      ({ id, source: 'add-action', title: t(title), icon, description: description ? t(description) : '', group });
    const actions = [
      action('attach', 'Attach files', 'paperclip', 'Attach files from this device'),
      action('attach-folder', 'Attach a folder', 'folderOpen'),
      ...(captureTab ? [action('capture-tab', 'Attach browser tab image', 'monitor')] : []),
      action('goal', 'Goal', 'check', 'Set a goal for Codex to work toward'),
      action('plan', 'Plan mode', state.planMode ? 'check' : 'list'),
      action('sketch', 'Sketch', 'squarePen'),
      action('skills', 'Skills', 'file', 'Select a skill for this message'),
    ];
    const search = action('search', 'Search files and chats', 'search', '', 'Files and chats');
    autocompleteState.match = { type: 'add' };
    autocompleteState.items = [...actions, search];
    renderComposerAutocomplete();
    const cwd = currentComposerCwd();
    const requestId = autocompleteState.requestId;
    void availablePlugins(cwd).then((plugins) => {
      if (requestId !== autocompleteState.requestId || cwd !== currentComposerCwd() || !plugins.length) return;
      const selectedId = autocompleteState.items[autocompleteState.selected]?.id;
      autocompleteState.items = [...actions, ...plugins.map((item) => ({ ...item, group: 'Plugins' })), search];
      autocompleteState.selected = Math.max(0, autocompleteState.items.findIndex(({ id }) => id === selectedId));
      renderComposerAutocomplete();
    }).catch(() => {});
  }
  function searchSkillSuggestions(match: AgentData) {
    const cwd = currentComposerCwd();
    const requestId = autocompleteState.requestId;
    const query = match.query.toLowerCase();
    const current = () => requestId === autocompleteState.requestId && cwd === currentComposerCwd();
    autocompleteState.items = [];
    autocompleteState.message = t('Loading…');
    renderComposerAutocomplete();
    searchTimer = setTimeout(async () => {
      if (!current()) return;
      try {
        if (skillCatalog?.cwd !== cwd) {
          const request = rpc('skills/list', {
            cwd: cwd || undefined,
            projectless: !state.active && state.projectless,
          }).catch(error => {
            if (skillCatalog?.request === request) skillCatalog = undefined;
            throw error;
          });
          skillCatalog = { cwd, request };
        }
        const { skills, hasErrors } = await skillCatalog.request;
        if (!current()) return;
        autocompleteState.items = (skills as AgentData[])
          .filter((skill) => skill.enabled && [skill.name, skill.title].some(
            (value) => typeof value === 'string' && value.toLowerCase().includes(query),
          ))
          .map((skill) => ({
            ...skill,
            id: 'skill:' + skill.path,
            source: 'skill',
            title: skill.title || skill.name,
            description: skill.description || '$' + skill.name,
          }));
        autocompleteState.message = t(hasErrors ? 'Some entries could not be loaded' : 'No skills found');
      } catch {
        if (!current()) return;
        autocompleteState.message = t('Could not load the list');
      }
      renderComposerAutocomplete();
    }, 120);
  }
  function searchMentionSuggestions(match: AgentData) {
    const query = match.query.trim();
    const requestId = autocompleteState.requestId;
    const cwd = currentComposerCwd();
    const pickProject = {
      id: 'choose-project',
      source: 'action',
      title: t('Choose project'),
      description: t('Select a project to search its files'),
      icon: 'folderOpen',
    };
    if (!query) {
      autocompleteState.items = cwd ? [] : [pickProject];
      autocompleteState.message = cwd ? 'Type to search for files or chats' : 'Type a chat name to search';
      renderComposerAutocomplete();
      return;
    }
    const current = () => requestId === autocompleteState.requestId && cwd === currentComposerCwd();
    const matches = new Map<string, Thread>();
    for (const thread of state.threads) {
      if (titleOf(thread).toLowerCase().includes(query.toLowerCase())) matches.set(thread.id, thread);
    }
    let files: AgentData[] = [], plugins: AgentData[] = [];
    let pendingFiles = Boolean(cwd), pendingChats = state.connected;
    let fileSearchFailed = false, chatSearchFailed = false;
    function showResults() {
      if (!current()) return;
      const chats = [...matches.values()]
        .filter(thread => thread.id !== state.active?.id)
        .slice(0, 5)
        .map(thread => ({
          id: `task:${thread.id}`,
          source: 'task',
          threadId: thread.id,
          title: titleOf(thread),
          description: t('Chat · {path}', { path: shortPath(thread.cwd) }),
          icon: 'messageSquare',
        }));
      const selectedId = autocompleteState.items[autocompleteState.selected]?.id;
      const items = [...files, ...chats, ...plugins.slice(0, 8)];
      const searching = pendingFiles || pendingChats;
      autocompleteState.message = items.length ? '' :
        searching ? cwd ? 'Searching files and chats…' : 'Searching chats…' :
        fileSearchFailed || chatSearchFailed ? 'Search incomplete. Try again.' :
        cwd ? 'No files or chats found' : 'No matching chats';
      autocompleteState.items = cwd ? items : [...items, pickProject];
      autocompleteState.selected = Math.max(0, items.findIndex(({ id }) => id === selectedId));
      renderComposerAutocomplete();
    }
    autocompleteState.items = [];
    showResults();
    searchTimer = setTimeout(async () => {
      if (!current()) return;
      if (pendingChats) {
        void rpc('thread/list', { searchTerm: query, limit: 12, sortKey: 'recency_at', sortDirection: 'desc' })
          .then(page => {
            for (const thread of page.data) matches.set(thread.id, thread);
          }).catch(() => { chatSearchFailed = true; }).finally(() => {
            pendingChats = false;
            showResults();
          });
      }
      void availablePlugins(cwd, query.toLowerCase()).then((items) => {
        if (!items.length) return;
        plugins = items;
        showResults();
      }).catch(() => {});
      if (!cwd) return;
      const request = new AbortController();
      searchRequest = request;
      try {
        const response = await fetch(
            `/api/files/search?cwd=${encodeURIComponent(cwd)}&query=${encodeURIComponent(query)}`,
            { cache: 'no-store', signal: request.signal },
          ),
          data = await response.json();
        if (!response.ok) throw new Error('File search unavailable');
        if (!current()) return;
        files = (data.items || []).map((item: AgentData) => {
          const parts = item.path.split('/');
          return {
            id: `${item.kind}:${item.path}`,
            source: item.kind,
            path: item.path,
            title: parts.at(-1),
            description:
              parts.length > 1 ? parts.slice(0, -1).join('/') : t(item.kind === 'folder' ? 'Folder' : 'File'),
            icon: item.kind === 'folder' ? 'folderOpen' : 'file',
          };
        });
      } catch {
        fileSearchFailed = true;
      } finally {
        if (searchRequest === request) searchRequest = null;
        pendingFiles = false;
        showResults();
      }
    }, 120);
  }
  function updateComposerAutocomplete() {
    const input = $('#prompt'),
      match = getComposerAutocomplete(input.value, input.selectionStart ?? input.value.length);
    if (!match) {
      closeComposerAutocomplete();
      return;
    }
    cancelSearch();
    autocompleteState.match = match;
    autocompleteState.selected = 0;
    if (match.type === 'slash') {
      const query = match.query.trim().toLowerCase();
      autocompleteState.items = slashCommandCatalog.filter(
        (item) =>
          (!item.requiresThread || state.active) &&
          (item.id.includes(query) || item.title.toLowerCase().includes(query) || t(item.title).toLowerCase().includes(query)),
      );
      autocompleteState.message = '';
      renderComposerAutocomplete();
      return;
    }
    if (match.type === 'skill') searchSkillSuggestions(match);
    else searchMentionSuggestions(match);
  }
  function moveComposerAutocomplete(delta: number) {
    if (!autocompleteState.items.length) return;
    autocompleteState.selected =
      (autocompleteState.selected + delta + autocompleteState.items.length) % autocompleteState.items.length;
    renderComposerAutocomplete();
    $('#composerAutocomplete').querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  }
  function matchAtCursor(match: AgentData | null) {
    if (match?.type === 'add') return true;
    const input = $('#prompt');
    const current = getComposerAutocomplete(input.value, input.selectionStart);
    return Boolean(match && current && input.selectionStart === input.selectionEnd &&
      current.type === match.type && current.start === match.start && current.query === match.query);
  }
  function selectComposerAutocomplete(index = autocompleteState.selected) {
    const item = autocompleteState.items[index],
      match = autocompleteState.match;
    if (!item || !match || !matchAtCursor(match)) {
      closeComposerAutocomplete();
      return;
    }
    const id = item.id;
    if (match.type === 'add') {
      closeComposerAutocomplete();
      if (item.source === 'plugin') addPlugin(item);
      else if (id === 'attach') {
        chooseAttachment();
        return;
      } else if (id === 'attach-folder') {
        chooseFolder();
        return;
      } else if (id === 'capture-tab') {
        captureTab?.();
        return;
      } else if (id === 'sketch') {
        drawSketch();
        return;
      } else if (id === 'goal') {
        openGoal();
        return;
      } else if (id === 'plan') setPlanMode(!state.planMode);
      else {
        const input = $('#prompt');
        const end = input.value.length;
        const space = end && !/\s$/.test(input.value) ? ' ' : '';
        const original = input.value;
        input.focus();
        input.setRangeText(space + (id === 'skills' ? '$' : '@'), end, end, 'end');
        insertedTrigger = { original, value: input.value };
        handlePromptInput();
        return;
      }
    } else if (item.source === 'action' && id === 'choose-project') {
      const trigger = insertedTrigger;
      const input = $('#prompt');
      const draft = input.value;
      closeComposerAutocomplete();
      openFolderPicker();
      const dialog = $('#folderDialog');
      if (dialog.open) dialog.addEventListener('close', () => {
        if (input.value !== draft) return;
        input.focus();
        input.setSelectionRange(match.end, match.end);
        insertedTrigger = trigger;
        handlePromptInput();
      }, { once: true });
    } else if (item.source === 'skill' || item.source === 'plugin') {
      replaceSuggestion(match, '');
      if (item.source === 'skill') addSkill(item);
      else addPlugin(item);
      closeComposerAutocomplete();
    } else if (item.source === 'file' || item.source === 'folder' || item.source === 'task') {
      replaceSuggestion(match, `@${item.path || item.title}`, item);
      closeComposerAutocomplete();
    } else {
      if (id === 'init') replaceSuggestion(match, '/init');
      closeComposerAutocomplete();
      if (id === 'plan') {
        setPlanMode(!state.planMode);
        $('#prompt').value = '';
        resizePrompt();
      } else if (id === 'model') {
        $('#prompt').value = '';
        resizePrompt();
        openModelMenu();
      } else if (id === 'reasoning') {
        $('#prompt').value = '';
        resizePrompt();
        openModelMenu();
      } else if (id === 'project') {
        $('#prompt').value = '';
        resizePrompt();
        openFolderPicker();
      } else if (id === 'mcp' || id === 'skills') {
        $('#prompt').value = '';
        resizePrompt();
        openSettings(id === 'mcp' ? 'connections' : 'skills-settings');
        return;
      } else if (id === 'compact') {
        $('#prompt').value = '';
        resizePrompt();
        void compactActiveThread();
      } else if (id === 'goal') {
        $('#prompt').value = '';
        resizePrompt();
        openGoal();
        return;
      } else if (id === 'status') {
        $('#prompt').value = '';
        resizePrompt();
        showStatus();
        return;
      }
    }
    requestAnimationFrame(() => $('#prompt').focus());
  }
  function handlePromptInput() {
    if (insertedTrigger && $('#prompt').value !== insertedTrigger.value) insertedTrigger = undefined;
    resizePrompt();
    updateComposerAutocomplete();
  }
  function handlePromptKeydown(event: KeyboardEvent) {
    // Some browsers report an IME key as 229 at the composition boundary.
    if (event.isComposing || event.keyCode === 229) return;
    if (!$('#composerAutocomplete').hidden) {
      const canSelect = autocompleteState.items.length > 0 && matchAtCursor(autocompleteState.match);
      if (canSelect && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        moveComposerAutocomplete(event.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (canSelect && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
          (event.key === 'Enter' || event.key === 'Tab')) {
        event.preventDefault();
        selectComposerAutocomplete();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        const input = $('#prompt');
        if (insertedTrigger && input.value === insertedTrigger.value) {
          input.setRangeText('', insertedTrigger.original.length, input.value.length, 'end');
          resizePrompt();
        }
        closeComposerAutocomplete();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (queueFollowUp(event)) return;
      event.preventDefault();
      $('#composer').requestSubmit();
    }
  }
  addButton.addEventListener('keydown', (event) => {
    if (autocompleteState.match?.type === 'add') handlePromptKeydown(event);
    else if (event.key === 'ArrowDown') {
      event.preventDefault();
      toggleComposerAddMenu();
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (autocompleteState.match?.type === 'add' && event.target instanceof Node &&
        !addButton.contains(event.target) && !$('#composerAutocomplete').contains(event.target)) {
      closeComposerAutocomplete();
    }
  });
  addButton.addEventListener('blur', () => {
    if (autocompleteState.match?.type === 'add') closeComposerAutocomplete();
  });
  addButton.addEventListener('click', toggleComposerAddMenu);
  return { closeComposerAutocomplete, handlePromptInput, handlePromptKeydown };
}
