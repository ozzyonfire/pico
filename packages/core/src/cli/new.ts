// pico new <dir>: create an agent project.
//
// Until @pico-agent/core is published, the project links to this checkout's copy (`link:`), so it must stay where it
// is relative to the checkout, and `pnpm install` runs in the new project.

import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const CORE_DIR = fileURLToPath(new URL('../..', import.meta.url));

export interface NewProjectOptions {
  readonly name?: string;
  /** The model in agent.ts. */
  readonly model?: string;
}

/** The files of a new project, by relative path. */
export function projectFiles(dir: string, options: NewProjectOptions = {}): Record<string, string> {
  const name = options.name ?? slug(basename(resolve(dir)));
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`"${name}" is not a valid agent name; pass --name with lowercase letters, digits and "-"`);
  const model = options.model ?? 'openai-codex/gpt-6-sol';
  const core = relative(resolve(dir), CORE_DIR) || '.';

  return {
    'package.json': `${JSON.stringify(
      {
        name,
        private: true,
        type: 'module',
        engines: { node: '>=22.19.0' },
        scripts: { dev: 'pico dev', test: 'vitest run', typecheck: 'tsc --noEmit' },
        dependencies: { '@pico-agent/core': `link:${core}` },
        devDependencies: { '@types/node': '^22.0.0', typescript: '^5.9.3', vitest: '^4.0.0' },
      },
      null,
      2,
    )}\n`,
    'tsconfig.json': `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          erasableSyntaxOnly: true,
          verbatimModuleSyntax: true,
        },
        include: ['src', 'test'],
      },
      null,
      2,
    )}\n`,
    '.gitignore': 'node_modules/\n.pico/\n',
    'README.md': `# ${name}

A [Pico](https://github.com/ozzyonfire/pico) agent.

\`\`\`sh
pnpm install
pnpm dev     # chat with the agent; it restarts when you save a file
pnpm test
\`\`\`

\`pnpm dev\` needs a model. Sign in once with \`pnpm exec pico login\` (a ChatGPT subscription is \`openai-codex\`), or set an
API key such as \`ANTHROPIC_API_KEY\` and change the model in \`src/agent.ts\`.

| Path | What it is |
| --- | --- |
| \`src/agent.ts\` | The agent's name and model |
| \`src/instructions.md\` | Its instructions |
| \`src/tools/*.ts\` | One tool per file; files starting with \`_\` are helpers |
| \`src/skills/<name>/SKILL.md\` | Instructions the agent loads only when a task needs them; a \`tools/\` folder beside it adds tools that come with the skill |
| \`test/agent.test.ts\` | Tests with a scripted model: no network, no credentials |
`,
    'src/agent.ts': `import { defineAgent } from '@pico-agent/core';

export default defineAgent({
  name: '${name}',
  model: '${model}',
});
`,
    'src/instructions.md': `You are a helpful assistant. Answer briefly.

When the user asks about the date or time, use the get_time tool rather than guessing.
`,
    'src/tools/get-time.ts': `import { defineTool } from '@pico-agent/core';
import { obj, opt, str } from '@pico-agent/core/schema';

export default defineTool({
  name: 'get_time',
  description: 'The current date and time, in a time zone.',
  parameters: obj({ timeZone: opt(str({ description: 'IANA time zone, such as Europe/Oslo. Default UTC.' })) }),
  // A read: rerunning it after a crash is harmless. A tool that changes something outside would be 'unsafe'.
  replay: 'safe',
  async execute({ timeZone = 'UTC' }) {
    try {
      const text = new Date().toLocaleString('en-GB', { timeZone, dateStyle: 'full', timeStyle: 'long' });
      return { output: [{ type: 'text', text }] };
    } catch {
      return { output: [{ type: 'text', text: \`Unknown time zone \${timeZone}\` }], isError: true };
    }
  },
});
`,
    'src/skills/meeting-times/SKILL.md': `---
description: Use when the user wants a meeting time that suits people in several time zones.
---

1. Ask which cities or time zones the people are in, if the user has not said.
2. Call get_time once per time zone to learn the local time now in each.
3. Propose up to three times that fall between 09:00 and 17:00 for everyone, each written in every zone's local time.
4. If no time fits, say so and suggest the time that asks least of the fewest people.
`,
    'test/agent.test.ts': `import { loadAgent, startAgent } from '@pico-agent/core';
import { answer, scriptedModels, toolCalls } from '@pico-agent/core/testing';
import { expect, it } from 'vitest';

it('looks up the time instead of guessing', async () => {
  let toolResult = '';
  const scripted = scriptedModels([
    toolCalls(['get_time', { timeZone: 'Europe/Oslo' }]),
    (ctx) => {
      toolResult = JSON.stringify(ctx.messages.at(-1));
      return answer('It is late.');
    },
  ]);
  const agent = await loadAgent(new URL('../src/', import.meta.url));
  const running = await startAgent(agent, { model: scripted.model, models: scripted.models, storage: 'memory' });

  expect(await running.ask('What time is it in Oslo?')).toEqual({ status: 'done', text: 'It is late.' });
  expect(toolResult).toMatch(/\\d{2}:\\d{2}/);
  await running.close();
});
`,
  };
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export async function createProject(dir: string, options: NewProjectOptions = {}): Promise<string[]> {
  const root = resolve(dir);
  if (existsSync(root) && (await readdir(root)).length > 0) throw new Error(`${root} is not empty`);
  const files = projectFiles(root, options);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return Object.keys(files);
}

export async function newCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: 'string' }, model: { type: 'string' } },
  });
  const [dir] = positionals;
  if (!dir || positionals.length > 1) throw new Error('Usage: pico new <dir> [--name agent-name] [--model provider/id]');
  const files = await createProject(dir, values);
  const rel = relative(process.cwd(), resolve(dir));
  const shown = rel === '' ? '.' : rel.startsWith('..') ? resolve(dir) : rel;
  console.log(`Created ${shown}:\n${files.map((f) => `  ${f}`).join('\n')}\n\nNext:\n  cd ${shown}\n  pnpm install\n  pnpm dev`);
}
