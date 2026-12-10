// Messages between `pico dev` (the chat) and its agent process, over Node's IPC channel.

import type { PendingApproval } from '../approval.ts';
import type { AgentEvent } from '../events.ts';
import type { AskResult, HistoryMessage } from '../runtime.ts';
import type { Delivery, ScheduledMessage } from '../schedule.ts';

export interface WorkerOptions {
  readonly dir: string;
  /** Overrides the agent's model. */
  readonly model?: string;
  /** SQLite path; default `<storageDir>/<agent name>.sqlite`. */
  readonly storage?: string;
  readonly storageDir: string;
}

export type ToWorker =
  | { readonly type: 'ask'; readonly id: number; readonly key?: string; readonly message: string; readonly requestId: string }
  | { readonly type: 'conversations'; readonly id: number }
  | { readonly type: 'history'; readonly id: number; readonly key?: string; readonly limit: number }
  | { readonly type: 'approvals'; readonly id: number }
  | { readonly type: 'stop'; readonly id: number; readonly key?: string }
  | { readonly type: 'decide'; readonly id: number; readonly approval: string; readonly approved: boolean; readonly note?: string }
  | { readonly type: 'schedules'; readonly id: number }
  | { readonly type: 'cancel_schedule'; readonly id: number; readonly schedule: string }
  | { readonly type: 'close' };

export type FromWorker =
  | { readonly type: 'ready'; readonly name: string; readonly model: string; readonly tools: string[]; readonly storage: string }
  | { readonly type: 'load_error'; readonly message: string }
  | { readonly type: 'event'; readonly id: number; readonly event: AgentEvent }
  | { readonly type: 'result'; readonly id: number; readonly result: AskResult }
  | { readonly type: 'conversations'; readonly id: number; readonly keys: string[] }
  | { readonly type: 'history'; readonly id: number; readonly messages: HistoryMessage[] }
  | { readonly type: 'approvals'; readonly id: number; readonly approvals: PendingApproval[] }
  | { readonly type: 'decided'; readonly id: number; readonly ok: boolean }
  | { readonly type: 'stopped'; readonly id: number }
  | { readonly type: 'schedules'; readonly id: number; readonly schedules: ScheduledMessage[] }
  /** A schedule delivered its message: the agent is answering it on its own. */
  | { readonly type: 'delivery'; readonly delivery: Delivery }
  | { readonly type: 'failed'; readonly id: number; readonly message: string };
