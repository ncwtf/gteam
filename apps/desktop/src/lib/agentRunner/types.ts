export type RunnerMode = 'builtin_readonly' | 'cli';

export type RunnerTaskStatus =
  | 'queued'
  | 'dispatched'
  | 'running'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'escalated';

export interface RunnerAttachmentRef {
  id: string;
  mimeType: string;
  url: string;
  filename?: string;
}

export interface RunnerContextMessage {
  id: string;
  senderName: string;
  senderType: 'user' | 'agent';
  content: string;
  attachments?: RunnerAttachmentRef[];
}

export interface RunnerTaskAssignedPayload {
  taskId: string;
  idempotencyKey: string;
  projectId: string;
  seatId: string;
  triggerMessageId: string;
  replyToMessageId?: string | null;
  rootThreadId: string;
  round: number;
  maxRounds?: number;
  messages: RunnerContextMessage[];
  contextSummary?: string;
}

export interface RunnerCancelPayload {
  taskId: string;
  projectId: string;
  reason?: string;
}

export interface RunnerHelloMessage {
  type: 'runner:hello';
  projectIds: string[];
  runnerMode: RunnerMode;
}

export interface RunnerTaskStatusMessage {
  type: 'runner:task_status';
  taskId: string;
  status: 'running' | 'failed' | 'canceled';
  error?: string;
}

export interface RunnerListFilesResult {
  entries: string[];
  truncated: boolean;
}

export interface RunnerReadFileResult {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  content: string;
}

export interface RunnerGrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface RunnerGrepResult {
  matches: RunnerGrepMatch[];
  truncated: boolean;
}

export interface RunnerGitResult {
  mode: string;
  output: string;
  truncated: boolean;
}

export interface RunnerToolExecutor {
  listFiles(repoRoot: string, subdir?: string, maxEntries?: number): Promise<RunnerListFilesResult>;
  readFile(repoRoot: string, relPath: string, startLine?: number, endLine?: number): Promise<RunnerReadFileResult>;
  grep(repoRoot: string, query: string, subdir?: string, maxMatches?: number): Promise<RunnerGrepResult>;
  gitLogDiff(
    repoRoot: string,
    mode: 'log' | 'status' | 'diff' | 'show',
    commit?: string,
    limit?: number,
  ): Promise<RunnerGitResult>;
}

export interface RunnerRuntimeConfig {
  serverUrl: string;
  token: string;
  resolveProjectRepoRoot: (projectId: string) => Promise<string | null> | string | null;
  sendWs: (payload: RunnerHelloMessage | RunnerTaskStatusMessage) => void;
  toolExecutor?: RunnerToolExecutor;
  fetchImpl?: typeof fetch;
  maxToolTurns?: number;
  taskTimeoutMs?: number;
  maxImageBytes?: number;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}
