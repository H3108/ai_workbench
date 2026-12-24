import type { AgentData } from '../types';

function shellWords(command = '') {
  return (
    String(command)
      .match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s]+/g)
      ?.map((word) => word.replace(/^(['"])(.*)\1$/, '$2')) || []
  );
}

function hasShellControl(command = '') {
  let quote = null;
  const value = String(command);
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char === '\\' && quote !== "'") {
      index++;
      continue;
    }
    if (char === "'" || char === '"') {
      if (quote === char) quote = null;
      else if (quote == null) quote = char;
      continue;
    }
    if (quote !== "'" && (char === '`' || (char === '$' && value[index + 1] === '('))) return true;
    if (quote == null && ';&|<>\n\r'.includes(char)) return true;
  }
  return false;
}

function explorationCommand(command = '') {
  if (hasShellControl(command)) return null;
  const words = shellWords(command);
  const name = words[0]?.split('/').at(-1);
  const hasOption = (options: AgentData) =>
    words.some((word) => options.some((option: string) => word === option || word.startsWith(`${option}=`)));
  if (
    name === 'find' &&
    hasOption(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'])
  )
    return null;
  if (name === 'fd' && hasOption(['-x', '-X', '--exec', '--exec-batch'])) return null;
  if (['cat', 'head', 'tail', 'bat', 'less'].includes(name ?? '')) {
    const target = [...words.slice(1)].reverse().find((word) => !word.startsWith('-')) || 'file';
    return {
      category: 'read',
      detail: target,
      activeLabel: 'Reading',
      completedLabel: 'Read',
      animation: 'local-context',
    };
  }
  if (['rg', 'grep', 'ag', 'ack'].includes(name ?? '')) {
    const values = words.slice(1).filter((word) => !word.startsWith('-'));
    const query = values[0];
    return {
      category: 'search',
      detail: query ? `for ${query}` : 'files',
      activeLabel: 'Searching',
      completedLabel: 'Searched',
      animation: 'searching',
    };
  }
  if (['ls', 'find', 'fd'].includes(name ?? '')) {
    const target = words.slice(1).find((word) => !word.startsWith('-')) || 'files';
    return {
      category: 'list',
      detail: target === 'files' ? 'files' : `files in ${target}`,
      activeLabel: 'Listing',
      completedLabel: 'Listed',
      animation: 'local-context',
    };
  }
  return null;
}

export function summarizeActivity(item: AgentData) {
  const status = item.status || 'completed';
  const active = status === 'inProgress' || status === 'running' || status === 'pendingInit';
  const failed = ['failed', 'declined', 'errored', 'interrupted', 'cancelled', 'canceled'].includes(status);
  if (item.type === 'imageView') {
    const paths = item.imagePaths || [];
    const count = paths.length;
    return {
      label: active
        ? 'Viewing images'
        : failed
          ? 'Image view failed'
          : count === 1
            ? 'Viewed image'
            : 'Viewed images',
      detail: count === 1 ? paths[0] : count ? `${count} images` : '',
      category: 'image',
      animation: 'local-context',
      active,
      tone: failed ? 'error' : active ? 'active' : 'success',
    };
  }
  if (item.type === 'commandExecution') {
    const command =
      item.command ||
      (item.commandActions || [])
        .map((action: AgentData) => action?.command)
        .filter(Boolean)
        .join('\n');
    const exploration = explorationCommand(command);
    if (exploration && !failed)
      return {
        label: active ? exploration.activeLabel : exploration.completedLabel,
        detail: exploration.detail,
        category: exploration.category,
        animation: exploration.animation,
        active,
        tone: active ? 'active' : 'success',
      };
    return {
      label: active ? 'Running command' : failed ? 'Command failed' : 'Ran command',
      detail: command || '',
      category: 'command',
      animation: 'run-command',
      active,
      tone: failed ? 'error' : active ? 'active' : 'success',
    };
  }
  if (item.type === 'fileChange') {
    const count = item.changes?.length || 0;
    return {
      label: active
        ? 'Editing files'
        : failed
          ? 'File edit failed'
          : count === 1
            ? 'Edited a file'
            : 'Edited files',
      detail: (item.changes || [])
        .map((change: AgentData) => change.path || change.filePath)
        .filter(Boolean)
        .join(', '),
      animation: 'edit-files',
      active,
      tone: failed ? 'error' : active ? 'active' : 'success',
    };
  }
  if (item.type === 'collabAgentToolCall') {
    const receivers = item.receiverThreadIds || [];
    const count = receivers.length;
    const labels = {
      spawnAgent: ['Starting side task', 'Started side task'],
      sendInput: ['Sending input to side task', 'Sent input to side task'],
      resumeAgent: ['Resuming side task', 'Resumed side task'],
      wait: ['Waiting for side tasks', 'Waited for side tasks'],
      closeAgent: ['Closing side task', 'Closed side task'],
    };
    const [activeLabel, completedLabel] = labels[item.tool as keyof typeof labels] || [
      'Updating side task',
      'Updated side task',
    ];
    return {
      label: active ? activeLabel : failed ? 'Side task failed' : completedLabel,
      detail: item.prompt || (count ? `${count} side task${count === 1 ? '' : 's'}` : ''),
      category: 'side-task',
      animation: 'local-context',
      active,
      tone: failed ? 'error' : active ? 'active' : 'success',
    };
  }
  if (item.type === 'subAgentActivity')
    return {
      label:
        item.kind === 'interrupted'
          ? 'Side task interrupted'
          : item.kind === 'interacted'
            ? 'Side task active'
            : 'Side task started',
      detail: item.agentPath || item.agentThreadId || '',
      category: 'side-task',
      animation: 'local-context',
      active: item.kind !== 'interrupted' && active,
      tone: item.kind === 'interrupted' ? 'error' : active ? 'active' : 'success',
    };
  if (item.type === 'webSearch')
    return {
      label: active ? 'Searching the web' : failed ? 'Search failed' : 'Searched the web',
      detail: item.query || '',
      animation: 'searching',
      active,
      tone: failed ? 'error' : active ? 'active' : 'success',
    };
  if (item.type === 'reasoning')
    return {
      label: active ? 'Thinking' : 'Thought',
      detail: '',
      animation: 'local-context',
      active,
      tone: failed ? 'error' : active ? 'active' : 'success',
    };
  return {
    label: active ? 'Working' : failed ? 'Tool failed' : 'Completed',
    detail: item.tool || item.type || '',
    animation: 'local-context',
    active,
    tone: failed ? 'error' : active ? 'active' : 'success',
  };
}
