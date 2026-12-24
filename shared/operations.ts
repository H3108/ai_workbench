import type { TaskStatus } from "./task-lifecycle";

export type TaskSource = "web" | "feishu" | "dingtalk" | "schedule";
export interface Execution {
  id: string;
  source: TaskSource;
  cwd: string;
  prompt: string;
  model: string;
  scheduleId: string | null;
  threadId: string | null;
  turnId: string | null;
  status: TaskStatus;
  result: string;
  createdAt: number;
  finishedAt: number | null;
  failures?: number;
  checkedAt?: number | null;
  conversationTurn?: number;
}
export interface TaskMatch {
  field: "prompt" | "result" | "task" | "conversation";
  id: string;
  count: number;
  excerpt: string;
}
export interface TaskConversation {
  match?: TaskMatch;
  id: string;
  imId: number | null;
  title: string;
  count: number;
  offset: number;
  pageSize: number;
  turns: Execution[];
}
export interface TaskPage {
  total?: number;
  facets?: { all: number; running: number; approval: number; failed: number; queued?: number; cancelled?: number };
  tasks: (Execution & { conversation?: TaskConversation })[];
  more: boolean;
  projects: string[];
}
export interface TaskCounts {
  active: number;
  approval: number;
  queued: number;
  failed: number;
  completed: number;
  cancelled: number;
}

export interface MetricPoint {
  at: number;
  cpu: number | null;
  memory: number;
  disk: number | null;
  tasks: number;
  rssBytes?: number | null;
}
export interface BotConnectionStatus {
  platform: "feishu" | "dingtalk";
  state: "unconfigured" | "paused" | "connecting" | "online" | "waiting";
  ownerBound: boolean;
}
export interface HistoryListMetrics {
  /** Number of queries in the rolling sample, capped at 128. */
  historyListRequests: number;
  historyListP95Ms: number | null;
}
export interface Monitoring extends Partial<HistoryListMetrics> {
  at: number;
  uptimeSeconds: number;
  codexReady: boolean;
  codexRestarts: number;
  codexProtocol?: { userAgent?: string; platformFamily?: string; platformOs?: string; dynamicTools?: boolean } | null;
  modelState: ScheduleModelState;
  modelVerifiedAt?: string | null;
  bots: BotConnectionStatus[];
  webSockets: number;
  eventStreams: number;
  terminals: number;
  httpP95Ms?: number | null;
  httpSampleCount?: number;
  wsRttMs?: number | null;
  realtimeBytes?: number;
  filteredEvents?: number;
  wsHeartbeatTimeouts?: number;
  terminalResumes?: number;
  detachedTerminals?: number;
  firstResponseP95Ms?: number | null;
  pendingChecks: number;
  cpuPercent: number;
  hostCpuPercent: number | null;
  hostFreeBytes: number;
  hostTotalBytes: number;
  rssBytes: number;
  appServerRssBytes?: number | null;
  eventLoopDelayMaxMs?: number | null;
  rpcPending?: number;
  rpcQueued?: number;
  rpcOverloaded?: number;
  rpcTimeouts?: number;
  runtimeBrowserAvailable?: boolean;
  runtimeComputerAvailable?: boolean;
  runtimeBrowserSessions?: number;
  runtimeBusyOperations?: number;
  runtimeFailures?: number;
  runtimeCancellations?: number;
  runtimeTimeouts?: number;
  resourceLimits?: { memoryLimitBytes: number; cpuCores?: number; terminalSessions: number; rpcConcurrent: number; rpcQueue: number };
  memoryPressure?: number;
  pressureReclaims?: number;
  lastDatabaseMaintenanceAt?: number | null;
  storageUsage?: { at: number; attachments: number; sessions: number; databases: number; logs: number; partial: boolean } | null;
  disk: { diskFreeBytes: number; diskTotalBytes: number } | null;
  counts: TaskCounts;
  series: MetricPoint[];
}

export type Cadence = "once" | "hourly" | "daily" | "weekly" | "interval";
export interface Schedule {
  id: string;
  revision: number;
  cwd: string;
  prompt: string;
  name: string;
  nextAt: number | null;
  intervalMinutes: number;
  enabled: number;
  status: TaskStatus | "pending" | "starting" | "unconfirmed";
  threadId: string | null;
  turnId: string | null;
  runId: string | null;
  cadence: Cadence;
  zone: string;
  anchor: number;
  permission: "read-only" | "workspace-write";
  model: string;
  timeoutMinutes: number;
  dailyLimit: number;
  note: string;
}
export type ScheduleModelState =
  "disconnected" | "needs-account" | "unchecked" | "checking" | "ready" | "timeout" | "failed";

export interface AutomationPage {
  schedules: Schedule[];
  projects: string[];
  ready: boolean;
  modelState: ScheduleModelState;
}

export interface VerificationDetails {
  finishedAt: string;
  durationMs: number;
  httpStatus?: number;
  modelId?: string;
  reason?: "quota" | "rate_limit";
}
export interface WorkbenchStatus {
  appServer: boolean;
  runtime?: { hostname: string; platform: string };
  build?: { version: string; id: string | null; builtAt: string | null };
  account: string | null;
  model: "unchecked" | "checking" | "ready" | "timeout" | "failed";
  verification: VerificationDetails | null;
  login: { url: string; code: string } | null;
  loginError: string;
  gateway: { baseUrl: string; model: string; extraModels: string[] } | null;
  project: { name: string; directory: string; ready: boolean } | null;
  desktop: { target: string; port: number; project: string } | null;
}
