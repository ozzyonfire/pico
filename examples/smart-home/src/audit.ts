// Where device changes are recorded. The hook in hooks.ts may record one change twice after a crash (hooks are
// at-least-once), so each entry carries the tool call's id to dedupe by.

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface AuditEntry {
  readonly at: string;
  /** The tool call's id: the same call recorded twice has the same id. */
  readonly callId: string;
  /** The conversation's key; undefined for the main one. */
  readonly conversation: string | undefined;
  readonly device: string;
  readonly on: boolean;
  /** The device's new state as the tool returned it, a person's denial, or why the call did not run. */
  readonly result: string;
  readonly isError: boolean;
}

export interface AuditLog {
  record(entry: AuditEntry): Promise<void>;
}

/** One JSON line per entry. */
export class FileAuditLog implements AuditLog {
  readonly #path: string;
  constructor(path: string) {
    this.#path = path;
  }
  async record(entry: AuditEntry): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    await appendFile(this.#path, `${JSON.stringify(entry)}\n`);
  }
}

/** Keeps entries in memory, for tests. */
export class MemoryAuditLog implements AuditLog {
  readonly entries: AuditEntry[] = [];
  async record(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
  }
}
