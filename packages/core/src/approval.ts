// Approvals: a tool call that waits for a person before it runs.
//
// A tool with `approval` records a pending approval and parks on a Pi signal, so it holds no process while it waits and
// survives restarts. `approve()`/`deny()` deliver the decision; the call then runs (or tells the model it was denied).
// Pending approvals live in one agent-wide document, so any client can list and answer them.

import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { type ConversationId, defineDoc, defineSignal, type TaskId, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import { SubagentLink } from './keys.ts';

/** When a tool's calls need a person's approval. */
export interface ApprovalPolicy<Args = never, Api = never> {
  /** Whether this call needs approval; default always. Runs once per call, before anything is recorded. */
  readonly when?: (args: Args, api: Api, context: Context) => boolean | Promise<boolean>;
  /** What the person is asked, such as "Turn on the kitchen light?". Default: the tool name and arguments. */
  readonly message?: (args: Args) => string;
  /** How long to wait before telling the model nobody answered. Default 24 hours. */
  readonly timeoutMs?: number;
}

/** An approval waiting for a person. */
export interface PendingApproval {
  /** Pass to `approve()` or `deny()`. */
  readonly id: string;
  readonly tool: string;
  readonly args: JsonValue;
  readonly message: string;
  /** The conversation's key; undefined for the main conversation. For a subagent's call, the parent's conversation. */
  readonly conversation: string | undefined;
  /** The subagent whose tool asks, when a subagent's does. */
  readonly subagent?: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
}

type StoredApproval = Omit<PendingApproval, 'id' | 'conversation'> & { readonly conversationId: number };

export const ApprovalsDoc = defineDoc<{ pending: Record<string, StoredApproval> }>({
  kind: 'pico.approvals',
  version: 1,
  scope: 'session',
  initial: () => ({ pending: {} }),
  checkpointWhen: () => false,
});

export const ApprovalSignal = defineSignal({
  name: 'pico.approval',
  version: 1,
  schema: obj({ approved: bool(), note: opt(str()) }),
});

const KEY = 'approval';
const DEFAULT_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** The approval id of a tool call: its task id. */
export const approvalId = (taskId: TaskId) => String(taskId);

type Execute = (args: any, api: any, context: Context) => Promise<any>;

/**
 * Wrap a tool's execute with `policy`: on a fresh call that needs approval, record it and park; once woken, run the
 * tool if approved, or tell the model it was denied or nobody answered.
 */
export function withApproval(name: string, policy: ApprovalPolicy<any, any>, execute: Execute, picoApi: (api: ToolExecutionApi) => unknown): Execute {
  const timeoutMs = policy.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`Tool "${name}" approval timeoutMs must be positive`);

  return async (args, api: ToolExecutionApi, context) => {
    const id = approvalId(api.taskId);
    const decision = await api.readSignal(ApprovalSignal, KEY, context);

    if (decision === undefined) {
      // A fresh call (or a rerun of one cut off before it parked).
      if (policy.when && !(await policy.when(args, picoApi(api), context))) return execute(args, picoApi(api), context);
      // A subagent's call is attributed to the conversation it works for, where a person is following along.
      const link = await api.snapshot(SubagentLink, api.conversationId, context);
      const owner = link?.subagent ? { conversationId: link.parent, subagent: link.subagent } : { conversationId: api.conversationId as unknown as number };
      const requestedAt = api.now();
      const expiresAt = requestedAt + timeoutMs;
      await api.commit(async (tx) => {
        (await tx.doc(ApprovalsDoc)).pending[id] = {
          tool: name,
          args: args as JsonValue,
          message: policy.message?.(args) ?? `Run ${name} with ${JSON.stringify(args)}?`,
          ...owner,
          requestedAt,
          expiresAt,
        };
      }, context);
      return { kind: 'sleep', signals: [ApprovalSignal.key(KEY)], until: expiresAt };
    }

    await forget(api, id, context);
    if (decision.kind !== 'value') {
      return { output: [{ type: 'text', text: `Nobody approved ${name} in time, so it did not run.` }], isError: true };
    }
    if (!decision.value.approved) {
      const note = decision.value.note ? ` They said: ${decision.value.note}` : '';
      return { output: [{ type: 'text', text: `A person denied ${name}, so it did not run.${note}` }] };
    }
    return execute(args, picoApi(api), context);
  };
}

/** Remove a pending approval, as when its call is stopped while waiting. */
export async function forget(api: Pick<ToolExecutionApi, 'commit'>, id: string, context: Context): Promise<void> {
  await api.commit(async (tx) => {
    delete (await tx.doc(ApprovalsDoc)).pending[id];
  }, context);
}

export function toPending(id: string, stored: StoredApproval, keyOf: (conversationId: ConversationId) => string | undefined): PendingApproval {
  const { conversationId, ...rest } = stored;
  return { id, ...rest, conversation: keyOf(conversationId as unknown as ConversationId) };
}
