import { touchDraftAttachment } from './attachments.ts';
import { createComposerDraftStore, prependDraft, type Draft, type DraftContent, type TextRange } from './composer-drafts.ts';
import { toError } from '../../common/errors.js';
import type { Rpc, AgentData, Thread } from '../types';
import { state, activeTurnId, toast, t, $, escapeHtml, shortPath, currentComposerCwd } from '../core/runtime.ts';
import { createComposerAutocomplete } from './composer-autocomplete.ts';
import { createComposerQueue } from './composer-queue.ts';
import { showComposerStatus } from './composer-status.ts';
import { mountComposerUploads } from './composer-uploads.ts';
import { createComposerDelivery } from './composer-delivery.ts';
import { localImageUrl } from '../conversation/rendering.ts';
import { codexIcon } from '../core/codex-icons.ts';
import { applyComposerSuggestion } from '../core/ui-core.ts';
import {
  bridgeErrorCode,
  NO_ACTIVE_TURN,
  threadInputErrorMessage,
  createBridgeError,
  THREAD_NOT_FOUND,
} from '../core/bridge-errors.ts';

export function createComposer({
  rpc,
  openFolderPicker,
  openModelMenu,
  openSettings,
  openGoal,
  refreshComposerPlaceholder,
  syncPermissionControl,
  renderHeader,
  closePermissionMenu,
  setActiveTurnId,
  scheduleActiveThreadSync,
  syncActiveThread,
  workspaceProjectId,
  permissionThreadPolicy,
  addStartedThread,
  renderThreads,
  rememberActiveThread,
  renderContextUsage,
  upsertItem,
  permissionTurnPolicy,
}: {
  rpc: Rpc;
  openFolderPicker: (event?: Event | string) => void;
  openModelMenu: (view?: string) => void;
  openSettings: (page?: string) => void;
  openGoal: (objective?: string) => void;
  refreshComposerPlaceholder: () => void;
  syncPermissionControl: () => void;
  renderHeader: () => void;
  closePermissionMenu: () => void;
  setActiveTurnId: (turnId?: string) => void;
  scheduleActiveThreadSync: (delay?: number) => void;
  syncActiveThread: () => Promise<void>;
  workspaceProjectId: (path?: string) => string | undefined;
  permissionThreadPolicy: () => AgentData;
  addStartedThread: (thread: Thread) => Thread;
  renderThreads: () => void;
  rememberActiveThread: (threadId?: string | null) => void;
  renderContextUsage: () => void;
  upsertItem: (item: AgentData, turnId: string) => void;
  permissionTurnPolicy: (cwd: string) => AgentData;
}) {
  const compactingThreads = new Set();

  async function compactActiveThread() {
    const thread = state.active;
    if (!thread || compactingThreads.has(thread.id)) return;
    if (activeTurnId()) {
      toast(t('Wait for the current turn to finish'));
      return;
    }
    compactingThreads.add(thread.id);
    try {
      await rpc('thread/resume', { threadId: thread.id, excludeTurns: true });
      await rpc('thread/compact/start', { threadId: thread.id });
      if (compactingThreads.has(thread.id)) toast(t('Compacting conversation…'));
    } catch (cause) {
      const error = toError(cause);
      compactingThreads.delete(thread.id);
      toast(error?.message ? t(error.message) : t('Could not compact the conversation'));
    }
  }
  const { closeComposerAutocomplete, handlePromptInput, handlePromptKeydown } = createComposerAutocomplete({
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
    chooseAttachment: () => uploads.chooseAttachment(),
    chooseFolder: () => uploads.chooseFolder(),
    drawSketch: () => uploads.drawSketch(),
    captureTab: typeof navigator.mediaDevices?.getDisplayMedia === 'function' ? () => void uploads.attachBrowserTab() : null,
    replaceSuggestion,
    setPlanMode,
    openModelMenu,
    openSettings,
    compactActiveThread,
    queueFollowUp,
    openGoal,
    showStatus: () => void showComposerStatus(rpc),
  });
  function setPlanMode(active: boolean) {
    state.planMode = Boolean(active);
    refreshComposerPlaceholder();
    syncPermissionControl();
  }
  function addSkill(skill: AgentData) {
    if (state.composerMentions.some((item) => item.source === 'skill' && item.path === skill.path)) return;
    state.composerMentions.push({ ...skill, id: 'skill:' + skill.path, source: 'skill', icon: 'file' });
    renderContextTray();
  }
  function addPlugin(plugin: AgentData) {
    if (state.composerMentions.some(({ id }) => id === plugin.id)) return;
    state.composerMentions.push(plugin);
    renderContextTray();
  }
  let promptText = '';
  function trackReferenceEdit(value: string, edit?: TextRange) {
    if (value === promptText && !edit) return;
    let start = edit?.start ?? 0;
    let end = edit?.end ?? promptText.length;
    if (!edit) {
      const sharedLength = Math.min(promptText.length, value.length);
      while (start < sharedLength && value[start] === promptText[start]) start++;
      let newEnd = value.length;
      while (end > start && newEnd > start && value[newEnd - 1] === promptText[end - 1]) {
        end--;
        newEnd--;
      }
    }
    const delta = value.length - promptText.length;
    promptText = value;
    state.composerMentions = state.composerMentions.flatMap((item) => {
      const ranges: TextRange[] | undefined = item.ranges;
      if (!ranges) return [item];
      const remaining = ranges.flatMap((range) => {
        if (range.end <= start) return [range];
        if (range.start >= end) return [{ start: range.start + delta, end: range.end + delta }];
        return [];
      });
      return remaining.length ? [{ ...item, ranges: remaining }] : [];
    });
  }
  function replaceSuggestion(match: AgentData, replacement: string, reference?: AgentData) {
    const input = $('#prompt');
    trackReferenceEdit(input.value);
    const result = replacement
      ? applyComposerSuggestion(input.value, match, replacement)
      : { text: input.value.slice(0, match.start) + input.value.slice(match.end), cursor: match.start };
    trackReferenceEdit(result.text, { start: match.start, end: match.end });
    input.value = result.text;
    input.setSelectionRange(result.cursor, result.cursor);
    if (reference) {
      const existing = state.composerMentions.find(({ id }) => id === reference.id);
      const range = { start: match.start, end: result.cursor };
      if (existing) existing.ranges = [...existing.ranges, range];
      else state.composerMentions.push({ ...reference, ranges: [range] });
    }
    renderContextTray();
    resizePrompt();
  }
  function removeComposerMentions(matches: (mention: AgentData) => boolean) {
    const input = $('#prompt');
    trackReferenceEdit(input.value);
    const removed = state.composerMentions.filter(matches);
    const ranges = removed.flatMap<TextRange>((item) => item.ranges || []);
    state.composerMentions = state.composerMentions.filter((item) => !matches(item));
    for (const range of ranges.sort((first, second) => second.start - first.start)) {
      input.setRangeText('', range.start, range.end);
      trackReferenceEdit(input.value, range);
    }
    closeComposerAutocomplete();
    renderContextTray();
    resizePrompt();
  }
  function clearProjectReferences() {
    removeComposerMentions(({ source }) => !['image', 'attachment', 'attachmentFolder'].includes(source));
  }
  function removeSkill(path: string) {
    const matches = (item: AgentData) => item.source === 'skill' && item.path === path;
    for (const draft of drafts.values()) draft.mentions = draft.mentions.filter((item) => !matches(item));
    removeComposerMentions(matches);
  }
  function renderContextTray() {
    const tray = $('#composerContextTray');
    tray.replaceChildren();
    for (const mention of state.composerMentions) {
      const chip = document.createElement('div');
      chip.className = 'composer-context-chip';
      chip.dataset.contextId = mention.id;
      const label = document.createElement('span');
      label.textContent = mention.title;
      label.title = mention.title;

      if (mention.source === 'image') {
        chip.classList.add('composer-image-chip');
        const preview = document.createElement('button');
        preview.type = 'button';
        preview.className = 'composer-image-preview';
        preview.setAttribute('aria-label', t('Preview {file}', { file: mention.title }));
        preview.dataset.imageSrc = localImageUrl(mention.path);
        preview.dataset.imageTitle = mention.title;
        preview.dataset.imagePath = mention.path;
        const thumbnail = document.createElement('img');
        thumbnail.alt = '';
        const unavailable = document.createElement('span');
        unavailable.hidden = true;
        unavailable.textContent = t('Image unavailable');
        thumbnail.addEventListener(
          'error',
          () => {
            thumbnail.hidden = true;
            unavailable.hidden = false;
          },
          { once: true },
        );
        thumbnail.src = preview.dataset.imageSrc + '&thumbnail=1';
        thumbnail.decoding = 'async';
        preview.append(thumbnail, unavailable);
        chip.append(preview);
      } else {
        chip.innerHTML = codexIcon(mention.icon || 'file');
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'composer-context-remove';
      remove.setAttribute('aria-label', t('Remove {file}', { file: mention.title }));
      remove.innerHTML = codexIcon('x');
      remove.onclick = () => {
        if (['image', 'attachment', 'attachmentFolder'].includes(mention.source)) touchDraftAttachment(mention.path, true);
        removeComposerMentions((item) => item.id === mention.id);
        $('#prompt').focus();
      };
      chip.append(label, remove);
      tray.append(chip);
    }
    tray.hidden = !state.composerMentions.length;
    persistDraft();
    syncComposerSubmitState();
  }
  async function resumeActiveThread() {
    const threadId = state.active?.id;
    if (!threadId) return;
    const draft = composerDraftId;
    const resumed = await rpc('thread/resume', { threadId });
    if (composerDraftId !== draft || state.active?.id !== threadId) return;
    state.active = { ...state.active, ...resumed.thread };
    renderHeader();
    return resumed;
  }
  const composer = $('#composer');
  const queue = createComposerQueue(rpc, scheduleActiveThreadSync);
  const queueButton = document.querySelector<HTMLButtonElement>('#composerQueueAdd')!;
  const followUpBehavior = document.querySelector<HTMLSelectElement>('#followUpBehavior')!;
  const followUpKey = 'codex-webui-follow-up';
  followUpBehavior.value = localStorage.getItem(followUpKey) === 'queue' ? 'queue' : 'steer';
  followUpBehavior.onchange = () => {
    localStorage.setItem(followUpKey, followUpBehavior.value);
    syncComposerSubmitState();
  };
  const macShortcuts = /Mac|iPhone|iPad/.test(navigator.platform);
  queueButton.setAttribute('aria-keyshortcuts', macShortcuts ? 'Meta+Enter' : 'Control+Enter');
  const attachmentButton = document.querySelector<HTMLButtonElement>('[data-composer-control="add"]')!;

  let composerDraftId = 0;
  const draftStore = createComposerDraftStore();
  const { drafts, saveDrafts } = draftStore;
  const submittingDrafts = new Set<Draft>();
  let draftThreadId: string | null = null;
  let currentDraft: Draft = { text: '', mentions: [] };
  let draftWorkspace: string | undefined;
  let stoppingTurnId: string | null = null;
  const delivery = createComposerDelivery({
    rpc, drafts, submittingDrafts, getCurrentDraft: () => currentDraft, saveDrafts, restoreDraftContent,
    syncComposerSubmitState, scheduleActiveThreadSync, showSendError,
  });

  function persistDraft() {
    if (!draftStore.isReady()) return;
    currentDraft.text = $('#prompt').value;
    currentDraft.mentions = state.composerMentions;
    drafts.set(draftThreadId, currentDraft);
    saveDrafts();
  }
  function restoreDrafts() {
    if (!draftStore.restoreDrafts()) return;
    currentDraft = drafts.get(null) ?? currentDraft;
    $('#prompt').value = promptText = currentDraft.text;
    state.composerMentions = currentDraft.mentions;
    renderContextTray();
    resizePrompt();
  }
  function restoreDraftContent(draft: Draft, previousContent: DraftContent) {
    if (currentDraft === draft) {
      const input = $('#prompt');
      trackReferenceEdit(input.value);
      draft.text = input.value;
      draft.mentions = state.composerMentions;
      prependDraft(draft, previousContent);
      input.value = promptText = draft.text;
      state.composerMentions = draft.mentions;
      renderContextTray();
      resizePrompt();
    } else {
      prependDraft(draft, previousContent);
      saveDrafts();
    }
  }

  function beginComposerDraft() {
    composerDraftId++;
    stoppingTurnId = null;
    uploads.reset();
    queue.reset();
    closeComposerAutocomplete();
  }
  function switchComposerDraft(threadId: string | null, reset = false) {
    if (threadId === draftThreadId && !reset) return;
    const input = $('#prompt');
    trackReferenceEdit(input.value);
    if (!reset) {
      currentDraft.text = input.value;
      currentDraft.mentions = state.composerMentions;
      if (draftThreadId === null) draftWorkspace = currentComposerCwd();
      if (currentDraft.text || currentDraft.mentions.length || currentDraft.delivery || submittingDrafts.has(currentDraft)) {
        drafts.set(draftThreadId, currentDraft);
      } else drafts.delete(draftThreadId);
    } else drafts.delete(threadId);
    beginComposerDraft();
    draftThreadId = threadId;
    currentDraft = drafts.get(threadId) ?? { text: '', mentions: [] };
    input.value = promptText = currentDraft.text;
    state.composerMentions = currentDraft.mentions;
    renderContextTray();
    resizePrompt();
    if (currentDraft.delivery && state.connected) void delivery.checkDelivery(currentDraft, 6);
  }
  function syncNewDraftWorkspace() {
    if (draftWorkspace !== undefined && draftWorkspace !== currentComposerCwd()) clearProjectReferences();
    draftWorkspace = undefined;
  }
  function hasComposerInput() {
    return Boolean($('#prompt').value.trim()) || state.composerMentions.some(
      (item) => ['image', 'attachment', 'attachmentFolder', 'skill', 'plugin'].includes(item.source),
    );
  }

  function queueByDefault() {
    return followUpBehavior.value === 'queue' && Boolean(activeTurnId()) && hasComposerInput();
  }

  function syncAttachmentUploadControls() {
    const uploading = uploads.isUploading();
    attachmentButton.disabled = uploading;
    const hasInput = hasComposerInput();
    const stopAvailable = Boolean(activeTurnId()) && !hasInput;
    const stopping = stoppingTurnId === activeTurnId();
    $('#sendButton').disabled = !state.connected || stopping || submittingDrafts.has(currentDraft) || (Boolean(currentDraft.delivery) && !stopAvailable)
      || (!stopAvailable && (uploading || !hasInput));
    queueButton.hidden = !activeTurnId() || !hasInput || (!queueByDefault() && !queue.canQueue());
    queueButton.disabled = $('#sendButton').disabled;
    const steer = queueByDefault();
    queueButton.textContent = t(steer ? 'Steer' : 'Queue');
    queueButton.title = t(steer ? 'Steer ({shortcut})' : 'Queue message ({shortcut})', {
      shortcut: macShortcuts ? '⌘+Enter' : 'Ctrl+Enter',
    });
    queue.sync();
    delivery.syncDelivery();
  }

  async function refreshComposerQueue() {
    await queue.refresh();
    syncComposerSubmitState();
  }

  function queueFollowUp(event: KeyboardEvent) {
    if (activeTurnId() && hasComposerInput() && !event.altKey && (macShortcuts ? event.metaKey : event.ctrlKey)) {
      void submitPrompt(event, !queueByDefault());
      return true;
    }
    return false;
  }

  const uploads = mountComposerUploads({
    renderContextTray,
    syncControls: syncAttachmentUploadControls,
    currentDraftId: () => composerDraftId,
  });

  async function submitPrompt(event: Event, queued = queueByDefault()) {
    event.preventDefault();
    const prompt = $('#prompt');
    if (state.active?.id && /^\s*\/status\s*$/i.test(prompt.value)) {
      closeComposerAutocomplete();
      prompt.value = '';
      resizePrompt();
      void showComposerStatus(rpc);
      return;
    }
    const goal = prompt.value.match(/^\s*\/goal(?:\s+([\s\S]*))?\s*$/);
    if (goal) {
      closeComposerAutocomplete();
      openGoal(goal[1]?.trim());
      return;
    }
    // requestSubmit() may follow a programmatic draft change without an input event.
    syncAttachmentUploadControls();
    if ($('#sendButton').disabled) return;
    if (queued && !queue.canQueue()) {
      toast(t('Queue unavailable. Your draft is still here. Try again or choose Steer.'));
      void refreshComposerQueue();
      return;
    }
    const draft = currentDraft;
    submittingDrafts.add(draft);
    syncAttachmentUploadControls();
    try {
      await sendPrompt(queued);
    } finally {
      submittingDrafts.delete(draft);
      delete draft.preparing;
      saveDrafts();
      syncAttachmentUploadControls();
    }
  }

  async function sendPrompt(queued: boolean) {
    closeComposerAutocomplete();
    closePermissionMenu();
    const input = $('#prompt'),
      originalText = input.value,
      text = originalText.trim(),
      turnId = activeTurnId(),
      originThreadId = state.active?.id || null,
      originDraftId = composerDraftId,
      originDraft = currentDraft,
      originCwd = currentComposerCwd();
    const originChanged = () =>
      composerDraftId !== originDraftId || (Boolean(originThreadId) && state.active?.id !== originThreadId);
    const hasInput = hasComposerInput();
    if (uploads.isUploading() && !(turnId && !hasInput)) return;
    if (turnId && !hasInput) {
      if (state.active) {
        stoppingTurnId = turnId;
        syncComposerSubmitState();
        try {
          await rpc('turn/interrupt', { threadId: originThreadId, turnId });
          if (!originChanged()) scheduleActiveThreadSync(0);
        } catch (cause) {
          const error = toError(cause);
          if (originChanged()) return;
          if (stoppingTurnId === turnId) stoppingTurnId = null;
          if (bridgeErrorCode(error) === NO_ACTIVE_TURN) {
            if (activeTurnId() === turnId) setActiveTurnId('');
            scheduleActiveThreadSync(0);
          } else if (!error?.silentTransportSwitch) toast(t(threadInputErrorMessage(error)), 5200);
          syncComposerSubmitState();
        }
      }
      return;
    }
    if (!hasInput) return;
    const model = state.selectedModel;
    const effort = $('#effortSelect').value || undefined;
    const planMode = state.planMode;
    trackReferenceEdit(originalText);
    const mentions = state.composerMentions;
    const attachedFiles = mentions.filter(({ source }) => source === 'attachment' || source === 'attachmentFolder')
      .map(({ path, source }) => `Attached ${source === 'attachmentFolder' ? 'folder' : 'file'}: ${JSON.stringify(path)}`);
    const messageText = [text, ...attachedFiles].filter(Boolean).join('\n');
    const turnInput: AgentData[] = messageText ? [{ type: 'text', text: messageText }] : [];
    for (const { source, name, path } of mentions) {
      if (source === 'skill') turnInput.push({ type: 'skill', name, path });
      if (source === 'plugin') turnInput.push({ type: 'mention', name, path });
      if (source === 'image') turnInput.push({ type: 'localImage', path });
    }
    for (const { source, threadId, title } of mentions) {
      if (source === 'task') turnInput.push({ type: 'mention', name: title, path: 'thread://' + threadId });
    }
    originDraft.preparing = { text: originalText, mentions };
    input.value = promptText = '';
    state.composerMentions = [];
    renderContextTray();
    resizePrompt();
    const restoreInput = () => {
      if (currentDraft === originDraft && !state.active && originCwd !== currentComposerCwd()) return;
      delete originDraft.preparing;
      restoreDraftContent(originDraft, { text: originalText, mentions });
    };
    const submitTracked = (method: string, params: AgentData, optimisticId?: string) =>
      delivery.submitTracked(originDraft, { text: originalText, mentions }, method, params, optimisticId);
    if (queued && originThreadId) {
      try {
        await submitTracked('thread/queue/add', { threadId: originThreadId, input: turnInput });
        if (!originChanged()) await refreshComposerQueue();
      } catch (cause) {
        restoreInput();
        if (originChanged()) return;
        showSendError(toError(cause));
      }
      return;
    }
    if (turnId && state.active) {
      let resumed = false;
      const steer = async (id: string, forceResume = false) => {
        if (forceResume || state.active?.canAcceptDirectInput !== true) {
          await resumeActiveThread();
          resumed = true;
          if (originChanged()) throw createBridgeError('Turn recovery superseded by navigation', NO_ACTIVE_TURN);
        }
        await submitTracked('turn/steer', { threadId: originThreadId, expectedTurnId: id, input: turnInput });
        if (!originChanged()) scheduleActiveThreadSync(0);
      };
      try {
        await steer(turnId);
        return;
      } catch (cause) {
        const error = toError(cause);
        if (originChanged()) {
          restoreInput();
          return;
        }
        let failure = error;
        if (!resumed && bridgeErrorCode(error) === THREAD_NOT_FOUND) {
          try {
            await steer(turnId, true);
            return;
          } catch (resumeError) {
            failure = toError(resumeError);
          }
        }
        if (bridgeErrorCode(failure) !== NO_ACTIVE_TURN) {
          restoreInput();
          showSendError(failure);
          return;
        }
        if (activeTurnId() === turnId) setActiveTurnId('');
        await syncActiveThread();
        if (originChanged()) {
          restoreInput();
          return;
        }
        const refreshed = activeTurnId();
        if (refreshed && refreshed !== turnId) {
          try {
            await steer(refreshed);
            return;
          } catch (reason) {
            const refreshError = toError(reason);
            if (originChanged()) {
              restoreInput();
              return;
            }
            if (bridgeErrorCode(refreshError) !== NO_ACTIVE_TURN) {
              restoreInput();
              showSendError(refreshError);
              return;
            }
            if (activeTurnId() === refreshed) setActiveTurnId('');
          }
        }
      }
    }
    if (originChanged()) {
      restoreInput();
      return;
    }
    if (turnId && !state.active) setActiveTurnId('');
    let optimisticId = null;
    try {
      if (!state.active) {
        if (!await startComposerThread(model, () => !originChanged() && !state.active)) {
          restoreInput();
          return;
        }
      } else if (state.active.canAcceptDirectInput !== true) await resumeActiveThread();
      const thread = state.active;
      if (originChanged() || !thread) {
        restoreInput();
        return;
      }
      const optimistic = { id: 'local-' + Date.now(), type: 'userMessage', content: turnInput };
      optimisticId = optimistic.id;
      upsertItem(optimistic, 'optimistic');
      await submitTracked('turn/start', {
        threadId: thread.id,
        input: turnInput,
        model,
        effort,
        cwd: thread.cwd,
        planMode,
        ...permissionTurnPolicy(thread.cwd),
      }, optimisticId);
    } catch (cause) {
      const error = toError(cause);
      restoreInput();
      if (originChanged()) return;
      if (optimisticId) {
        state.items.get(optimisticId)?.remove();
        state.items.delete(optimisticId);
      }
      showSendError(error);
    }
  }
  async function startComposerThread(model: string | undefined, current: () => boolean) {
    const projectless = state.projectless;
    const cwd = currentComposerCwd() || undefined;
    const { thread } = await rpc('thread/start', {
      cwd,
      projectId: workspaceProjectId(cwd),
      projectless,
      model,
      ...permissionThreadPolicy(),
      sessionStartSource: 'startup',
    });
    const started = addStartedThread({ ...thread, projectless });
    if (!current()) {
      renderThreads();
      return;
    }
    state.active = started;
    drafts.delete(null);
    draftThreadId = started.id;
    persistDraft();
    rememberActiveThread(started.id);
    renderContextUsage();
    renderHeader();
    renderThreads();
    $('#conversation').innerHTML = '';
    return started;
  }

  function startGoalThread() {
    const draft = composerDraftId;
    return startComposerThread(state.selectedModel, () => draft === composerDraftId && !state.active);
  }

  function showSendError(error: ReturnType<typeof toError>) {
    toast(t(error.silentTransportSwitch
      ? 'Delivery could not be confirmed. Check the conversation before sending again.'
      : threadInputErrorMessage(error)), 5200);
  }
  function syncComposerSubmitState() {
    const button = $('#sendButton');
    if (!button) return;
    const turnId = activeTurnId();
    if (stoppingTurnId !== turnId) stoppingTurnId = null;
    const mode = turnId ? (stoppingTurnId || !hasComposerInput() ? 'stop' : queueByDefault() ? 'queue' : 'steer') : 'send';
    const label = stoppingTurnId ? 'Stopping…' : mode === 'stop' ? 'Stop' : mode === 'steer' ? 'Steer' :
      mode === 'queue' ? 'Queue' : 'Send message';
    button.dataset.submitMode = mode;
    button.classList.toggle('stop', mode === 'stop');
    button.classList.toggle('steer', mode === 'steer');
    button.innerHTML = codexIcon(mode === 'stop' ? 'square' : mode === 'queue' ? 'list' : 'arrowUp');
    button.title = t(label);
    button.setAttribute('aria-label', t(label));
    syncAttachmentUploadControls();
  }
  function resizePrompt() {
    const e = $('#prompt');
    persistDraft();
    e.style.height = 'auto';
    e.style.height = Math.min(190, e.scrollHeight) + 'px';
    syncComposerSubmitState();
  }
  composer.addEventListener('submit', (event) => void submitPrompt(event));
  queueButton.onclick = (event) => void submitPrompt(event, !queueByDefault());
  $('#prompt').addEventListener('input', () => {
    const previous = state.composerMentions.length;
    trackReferenceEdit($('#prompt').value);
    persistDraft();
    if (previous !== state.composerMentions.length) renderContextTray();
    handlePromptInput();
  });
  $('#prompt').addEventListener('keydown', handlePromptKeydown);
  return {
    compactingThreads,
    restoreDrafts,
    reconcileDeliveries: delivery.reconcileDeliveries,
    beginComposerDraft,
    switchComposerDraft,
    syncNewDraftWorkspace,
    clearProjectReferences,
    addSkill,
    removeSkill,
    closeComposerAutocomplete,
    setPlanMode,
    renderContextTray,
    resizePrompt,
    syncComposerSubmitState,
    refreshComposerQueue,
    disconnectComposerQueue: queue.disconnect,
    startGoalThread,
  };
}
