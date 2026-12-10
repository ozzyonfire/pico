// Skills: named packs of instructions, optionally with tools, that the model loads only when it needs them, so the base
// prompt stays small. The prompt lists each skill's name and description; `load_skill` returns a skill's instructions
// into the transcript and offers its tools from the next request on.
//
// A skill's tools are Pi deferred tools: registered, but not offered to the model until `control.addTools` names them,
// which Pi records in the conversation's `pi.agent` (its `modelTools.add`). Which skills a conversation has loaded is a
// Pico document of its own, since a skill without tools leaves no trace in `pi.agent`.

import { defineDoc, section, type PromptSection } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { defineTool, type PicoTool } from './tool.ts';

export interface SkillConfig {
  /** Lowercase name, such as "vacation-mode": what the model passes to `load_skill`. */
  readonly name: string;
  /** One line that tells the model when to load it. Listed in every prompt, so keep it short. */
  readonly description: string;
  /** What the model reads once it loads the skill. */
  readonly instructions: string;
  /** Tools offered to the model only in conversations that loaded the skill. */
  readonly tools?: readonly PicoTool<any, any, any>[];
}

export interface PicoSkill {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly tools: readonly PicoTool<any, any, any>[];
}

export const LOAD_SKILL = 'load_skill';
const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SKILL_BRAND = Symbol.for('pico-agent.skill');

/** Whether `value` came from `defineSkill`. */
export function isPicoSkill(value: unknown): value is PicoSkill {
  return typeof value === 'object' && value !== null && SKILL_BRAND in value;
}

export function defineSkill(config: SkillConfig): PicoSkill {
  const name = config.name?.trim() ?? '';
  if (!SKILL_NAME.test(name)) throw new Error(`Skill name "${config.name}" must be lowercase letters, digits and "-"`);
  const description = config.description?.trim() ?? '';
  if (!description) throw new Error(`Skill "${name}" needs a description`);
  if (description.includes('\n')) throw new Error(`Skill "${name}" description must be one line`);
  const instructions = config.instructions?.trim() ?? '';
  if (!instructions) throw new Error(`Skill "${name}" needs instructions`);
  const tools = config.tools ?? [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`Skill "${name}" has two tools named "${tool.name}"`);
    seen.add(tool.name);
    if (tool.replay !== 'safe' && tool.replay !== 'unsafe') {
      throw new Error(`Tool "${tool.name}" of skill "${name}" must declare replay: "safe" or "unsafe" (use defineTool)`);
    }
  }
  const skill: PicoSkill = { name, description, instructions, tools };
  Object.defineProperty(skill, SKILL_BRAND, { value: true });
  return Object.freeze(skill);
}

/**
 * Split a SKILL.md into its frontmatter fields and body. Frontmatter is `key: value` lines between `---` fences; values
 * may be quoted. Only flat strings: a skill needs no more, and it keeps a YAML parser out of the dependencies.
 */
export function parseSkillFile(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text.replace(/^﻿/, ''));
  if (!match) throw new Error('must start with frontmatter: ---, then name: and description: lines, then ---');
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) throw new Error(`frontmatter line "${line.trim()}" is not "key: value"`);
    let value = line.slice(colon + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    fields[line.slice(0, colon).trim()] = value;
  }
  return { fields, body: text.slice(match[0].length) };
}

/** Skills a conversation has loaded, in load order. Rewindable like `pi.agent`, so a fork sees what was loaded where it forked. */
export const LoadedSkills = defineDoc<{ loaded: string[] }>({
  kind: 'pico.skills',
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: () => ({ loaded: [] }),
  checkpointWhen: () => false,
});

/** The prompt section listing the skills. Fixed text, so it never invalidates the provider's prompt cache. */
export function skillsSection(skills: readonly PicoSkill[]): PromptSection {
  const lines = skills.map((skill) => `- ${skill.name}: ${skill.description}`);
  const text = `Skills are instructions (and sometimes tools) you load when a task needs them. Call ${LOAD_SKILL} with a skill's name before working on such a task.\n${lines.join('\n')}`;
  return section('skills', () => text);
}

/** The `load_skill` tool: records the skill as loaded, returns its instructions, and offers its tools from the next request. */
export function loadSkillTool(skills: readonly PicoSkill[]): PicoTool<any, any, any> {
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  return defineTool({
    name: LOAD_SKILL,
    description: 'Load a skill listed in the system prompt: returns its instructions and makes its tools available.',
    parameters: obj({ name: str({ description: 'The skill name, as listed.' }) }),
    // Loading changes what the model is offered; other tools have no use for it.
    callers: ['model'],
    // Idempotent: a rerun finds the skill already recorded.
    replay: 'safe',
    async execute({ name }, api, context) {
      const skill = byName.get(String(name).trim());
      if (!skill) throw new Error(`No skill named "${name}". Skills: ${[...byName.keys()].join(', ')}`);
      const already = await api.commit(async (tx) => {
        const doc = await tx.doc(LoadedSkills, api.conversationId);
        if (doc.loaded.includes(skill.name)) return true;
        doc.loaded.push(skill.name);
        return false;
      }, context);
      const toolNames = skill.tools.map((tool) => tool.name);
      // A repeat still returns the instructions: a compaction may have summarized the first ones away.
      const header = already ? `Skill "${skill.name}" was already loaded; its instructions again:` : `Skill "${skill.name}" loaded.`;
      const toolsLine = toolNames.length > 0 ? `\n\nIts tools, available from your next call: ${toolNames.join(', ')}.` : '';
      return {
        output: [{ type: 'text', text: `${header}${toolsLine}\n\n${skill.instructions}` }],
        details: { skill: skill.name, alreadyLoaded: already },
        // Re-adding is harmless, and repairs a fork made before the tools were added.
        ...(toolNames.length > 0 ? { control: { addTools: toolNames } } : {}),
      };
    },
  });
}

/** Every tool the skills bring, marked deferred so the model is offered them only once their skill is loaded. */
export function skillTools(skills: readonly PicoSkill[]): PicoTool<any, any, any>[] {
  return skills.flatMap((skill) => skill.tools.map((tool) => ({ ...tool, deferred: true as const })));
}
