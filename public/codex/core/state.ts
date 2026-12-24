import type { AgentData, Thread, Project, ModelInfo } from '../types';
import type { WorkspaceConfig } from '../../../shared/contracts';
import { createTransportState } from './transport.ts';

export function createAppState() {
  return {
    ...createTransportState(),
    threadListRevision: 0,
    folderBrowse: { path: '~', parent: null, selected: null } as {
      path: string;
      parent: string | null;
      selected: string | null;
      loaded?: boolean;
      selectable?: boolean;
    },
    workspaceProjects: [] as Project[],
    pendingFullAccessAction: 'select',
    threads: [] as Thread[],
    active: null as Thread | null,
    models: [] as ModelInfo[],
    selectedModel: '',
    workspaceContext: null as AgentData | null,
    projectless: false,
    planMode: false,
    permissionMode: localStorage.getItem('codex-webui-permission-mode') || 'default',
    permissionProfiles: [] as AgentData[],
    permissionVisibility: {
      autoReview: true,
      fullAccess: localStorage.getItem('codex-webui-permission-full-access') !== 'false',
    },
    composerMentions: [] as AgentData[],
    tokenUsage: new Map<string, AgentData>(),
    items: new Map<string, HTMLElement>(),
    turns: new Map<string, HTMLElement>(),
    activities: new Map<string, HTMLElement>(),
    activityItems: new Map<string, Map<string, AgentData>>(),
    sideTasks: new Map<string, AgentData>(),
    dividers: new Map<string, HTMLElement>(),
    changes: new Map<string, AgentData>(),
    requestCards: new Map<number, { card: HTMLElement; group: HTMLElement; itemId?: string; turnId?: string }>(),
    motion: new Map<Element, import('lottie-web').AnimationItem>(),
    turnDiffs: new Map<string, AgentData>(),
    activeReview: null as AgentData | null,
    account: null as AgentData | null,
    config: {
      home: '',
      defaultCwd: '',
      projectless: false,
      reviewRoot: '',
      fixedProject: false,
      projectRoots: [],
      projectLocations: [],
    } as WorkspaceConfig,
  };
}
