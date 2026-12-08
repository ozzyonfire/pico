import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Credential, deviceId, FileCredentialStore } from './credentials.ts';

const oauth = (access: string): Credential => ({ type: 'oauth', access, refresh: `r-${access}`, expires: 1 });

describe('FileCredentialStore', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pico-credentials-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('saves, lists and deletes credentials in a private file', async () => {
    const path = join(dir, 'home', 'credentials.json');
    const store = new FileCredentialStore(path);
    expect(await store.read('openai-codex')).toBeUndefined();

    await store.modify('openai-codex', async () => oauth('a'));
    await store.modify('anthropic', async () => ({ type: 'api_key', key: 'k' }));
    expect(await new FileCredentialStore(path).read('openai-codex')).toEqual(oauth('a')); // another instance sees it
    expect(await store.list()).toEqual([
      { providerId: 'openai-codex', type: 'oauth' },
      { providerId: 'anthropic', type: 'api_key' },
    ]);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'home'))).mode & 0o777).toBe(0o700);

    // Returning undefined leaves the entry unchanged.
    expect(await store.modify('openai-codex', async () => undefined)).toEqual(oauth('a'));
    await store.delete('openai-codex');
    expect(await store.read('openai-codex')).toBeUndefined();
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ anthropic: { type: 'api_key', key: 'k' } });
  });

  it('serializes read-modify-write across store instances', async () => {
    const path = join(dir, 'credentials.json');
    const stores = [new FileCredentialStore(path), new FileCredentialStore(path)];
    // Each write reads the current token and appends to it; a lost update would drop a step.
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        stores[i % 2]!.modify('p', async (current) => {
          const before = current?.type === 'oauth' ? current.access : '';
          await new Promise((resolve) => setTimeout(resolve, 1));
          return oauth(`${before}x`);
        }),
      ),
    );
    expect(await stores[0]!.read('p')).toMatchObject({ access: 'x'.repeat(20) });
  });

  it('clears a stale lock left by a dead process', async () => {
    const path = join(dir, 'credentials.json');
    await writeFile(`${path}.lock`, '');
    const { utimes } = await import('node:fs/promises');
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(`${path}.lock`, old, old);
    await new FileCredentialStore(path).modify('p', async () => oauth('a'));
    expect(await new FileCredentialStore(path).read('p')).toEqual(oauth('a'));
  });

  it('keeps one device id per installation', async () => {
    const id = await deviceId(dir);
    expect(await deviceId(dir)).toBe(id);
  });
});
