// pico doctor [dir]: check an agent directory's configuration and say how to fix each problem (see doctor.ts).

import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { type CheckResult, runDoctor } from '../doctor.ts';
import { projectRoot, resolveAgentDir } from './dev.ts';

const USAGE = 'Usage: pico doctor [dir] [--live] [--model provider/id] [--storage path]';

const tty = process.stdout.isTTY;
const paint = (code: number, text: string) => (tty ? `\x1b[${code}m${text}\x1b[39m` : text);
const LABEL: Record<CheckResult['status'], string> = {
  ok: paint(32, 'ok  '),
  warn: paint(33, 'warn'),
  fail: paint(31, 'fail'),
  skip: paint(90, 'skip'),
};

export function formatResults(results: readonly CheckResult[]): string {
  const width = Math.max(...results.map((r) => r.name.length));
  const lines: string[] = [];
  for (const result of results) {
    lines.push(`  ${LABEL[result.status]}  ${result.name.padEnd(width)}  ${result.message}`);
    if (result.fix && (result.status === 'fail' || result.status === 'warn')) lines.push(`        ${' '.repeat(width)}  fix: ${result.fix}`);
  }
  const failed = results.filter((r) => r.status === 'fail').length;
  const warned = results.filter((r) => r.status === 'warn').length;
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  lines.push('', failed > 0 ? `${count(failed, 'problem')} to fix${warned ? `, ${count(warned, 'warning')}` : ''}.` : warned ? `Ready, with ${count(warned, 'warning')}.` : 'Ready.');
  return lines.join('\n');
}

export async function doctorCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { live: { type: 'boolean' }, model: { type: 'string' }, storage: { type: 'string' } },
  });
  if (positionals.length > 1) throw new Error(USAGE);
  // The same directory and store `pico dev` and `pico serve` would use.
  const dir = resolveAgentDir(positionals[0] ?? '.');
  console.log(`Checking ${relative(process.cwd(), dir) || '.'}${values.live ? ' (with a live model call, and live channel checks)' : ''}\n`);
  const results = await runDoctor({
    dir,
    storageDir: join(projectRoot(dir), '.pico'),
    ...(values.storage ? { storage: values.storage } : {}),
    ...(values.model ? { model: values.model } : {}),
    ...(values.live ? { live: true } : {}),
  });
  // Paths in messages are absolute; inside the working directory, shorter is clearer.
  console.log(formatResults(results).replaceAll(`${process.cwd()}${sep}`, ''));
  if (results.some((r) => r.status === 'fail')) process.exitCode = 1;
}
