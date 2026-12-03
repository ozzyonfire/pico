export interface AgentDefinition {
  name: string;
  model: string;
  storage?: { driver: 'sqlite'; path: string };
}

export function defineAgent<const T extends AgentDefinition>(definition: T): T {
  if (!definition.name.trim() || !definition.model.trim()) {
    throw new Error('Agent name and model are required');
  }
  return definition;
}

// Runtime-neutral declaration; schema integration is a future milestone.
export interface ToolDefinition<I, O> {
  description: string;
  execute: (input: I) => Promise<O>;
}

export function defineTool<I, O>(definition: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return definition;
}
