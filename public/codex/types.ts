import type { WorkspaceProject, Params, TaskTurn } from '../../shared/contracts';
import type { WebSearchSettings } from '../../shared/web-search';
import type { AgentData } from '../common/types';
export type { AgentData, Timer, Translator } from '../common/types';

export interface QueuedSubmission {
  id: string;
  input: AgentData[];
  clientUserMessageId: string;
}
export interface ThreadGoal {
  threadId: string;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
  tokenBudget: number | null;
  tokensUsed: number;
}
export interface ModelInfo {
  model: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: { reasoningEffort: string; description?: string }[];
}
export interface RpcResults {
  'host/web-search/read': WebSearchSettings;
  'host/web-search/save': WebSearchSettings;
  'model/list': { data: ModelInfo[]; nextCursor?: string | null };
  'host/project/list': { data: WorkspaceProject[] };
  'host/project/add': WorkspaceProject;
  'host/project/update': WorkspaceProject;
  'host/project/chat-counts': { total: number; active: number };
  'thread/turns/list': { data: Turn[]; nextCursor?: string | null };
  'thread/queue/list': { data: QueuedSubmission[]; nextCursor: string | null };
  'thread/goal/get': { goal: ThreadGoal | null };
  'thread/goal/set': { goal: ThreadGoal };
  'thread/goal/clear': { cleared: boolean };
  'thread/read': { thread: Thread };
  'thread/start': { thread: Thread };
  'thread/list': { data: Thread[]; nextCursor?: string | null };
  'turn/start': { turn: Turn };
  'turn/interrupt': unknown;
}
export type Rpc = <M extends string>(
  method: M,
  params?: Params,
) => Promise<M extends keyof RpcResults ? RpcResults[M] : AgentData>;
export type Thread = AgentData & {
  id: string;
  cwd: string;
  name?: string;
  sidebarProject?: Pick<WorkspaceProject, 'id' | 'name'>;
  projectId?: string | null;
  turns?: Turn[];
};
export type Turn = AgentData & TaskTurn & { items?: AgentData[] };
export type Project = WorkspaceProject;
