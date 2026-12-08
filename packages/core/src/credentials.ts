// Model credentials, kept outside any project so they are never committed: ~/.pico/credentials.json by default.
// Holds API keys saved by login and OAuth tokens from subscription logins (ChatGPT/Codex, Claude, Copilot, ...), which
// pi-ai refreshes in place. Environment variables still work for providers with nothing stored here.

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CreateModelsOptions, Models } from '@earendil-works/pi-ai/models';

// pi-ai does not export these types from a public entry point, so derive them from ones it does.
export type CredentialStore = NonNullable<CreateModelsOptions['credentials']>;
export type Credential = NonNullable<Awaited<ReturnType<CredentialStore['read']>>>;
type Options = Parameters<CredentialStore['read']>[1];

/** `$PICO_HOME`, or `~/.pico`. */
export function picoHome(): string {
  return process.env.PICO_HOME || join(homedir(), '.pico');
}

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 30_000;
/** A lock older than this is from a process that died while holding it. Refreshes are bounded well below it. */
const LOCK_STALE_MS = 120_000;

/**
 * A `CredentialStore` in one JSON file, readable by the user only. Writes are serialized per process and, through a
 * lock file, across processes, so two agents refreshing one OAuth token cannot both spend its refresh token.
 */
export class FileCredentialStore implements CredentialStore {
  readonly path: string;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(path = join(picoHome(), 'credentials.json')) {
    this.path = path;
  }

  async read(providerId: string, options?: Options): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    return (await this.#load())[providerId];
  }

  async list(options?: Options) {
    options?.signal?.throwIfAborted();
    return Object.entries(await this.#load()).map(([providerId, credential]) => ({ providerId, type: credential.type }));
  }

  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: Options) {
    return this.#exclusive(async () => {
      const all = await this.#load();
      const next = await fn(all[providerId]);
      if (next === undefined) return all[providerId];
      all[providerId] = next;
      await this.#save(all);
      return next;
    }, options);
  }

  async delete(providerId: string, options?: Options): Promise<void> {
    await this.#exclusive(async () => {
      const all = await this.#load();
      if (!(providerId in all)) return;
      delete all[providerId];
      await this.#save(all);
    }, options);
  }

  async #load(): Promise<Record<string, Credential>> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${this.path} is not a JSON object`);
    return Object.assign(Object.create(null), parsed) as Record<string, Credential>;
  }

  async #save(all: Record<string, Credential>): Promise<void> {
    // Write a private temp file, then rename over the old one, so a reader never sees half a file.
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
      await rename(temp, this.path);
    } finally {
      await rm(temp, { force: true });
    }
  }

  /** Run `task` alone: after earlier tasks in this process, and holding the lock file against other processes. */
  #exclusive<T>(task: () => Promise<T>, options?: Options): Promise<T> {
    const run = this.#chain.then(async () => {
      options?.signal?.throwIfAborted();
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const release = await this.#lock(options?.signal);
      try {
        return await task();
      } finally {
        await release();
      }
    });
    this.#chain = run.catch(() => {});
    return run;
  }

  async #lock(signal: AbortSignal | undefined): Promise<() => Promise<void>> {
    const lock = `${this.path}.lock`;
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      signal?.throwIfAborted();
      try {
        const handle = await open(lock, 'wx', 0o600);
        await handle.close();
        return () => rm(lock, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const age = await stat(lock).then(
        (s) => Date.now() - s.mtimeMs,
        () => 0,
      );
      if (age > LOCK_STALE_MS) await rm(lock, { force: true });
      else if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}; delete it if no Pico process is running`);
      else await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}

/** This installation's stable id, which some login flows (such as OpenAI's) send as the agent host id. */
export async function deviceId(home = picoHome()): Promise<string> {
  const path = join(home, 'device-id');
  try {
    const id = (await readFile(path, 'utf8')).trim();
    if (id) return id;
  } catch {}
  await mkdir(home, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  await writeFile(path, `${id}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return id;
}

export type LoginInteraction = Parameters<Models['login']>[2];

/** Run a provider's sign-in flow (such as "openai-codex" for ChatGPT) and save the credential in `models`' store. */
export async function login(models: Models, providerId: string, interaction: LoginInteraction): Promise<Credential> {
  const id = await deviceId();
  return models.login(providerId, 'oauth', interaction, { getDeviceId: () => id, agentName: 'pico' });
}
