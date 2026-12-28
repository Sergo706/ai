import type { ChatCompletionTool } from "openai/resources";
import type { ToolRegistry } from "../../tools/toolRegistry";
import type {
  RoundToolsSnapshot,
  ToolHandler,
  ToolStreamPolicy,
} from "../../types/ToolExecutionTypes";
import type { SkillDiscoveryMode, SkillOptions } from "../types";
import { resolveSkillScriptRunner } from "./buildSkillTools";
import type { TurnSkillRecord } from "./createBuiltInSkillTools";
import {
  LIST_SKILLS_TOOL,
  LOAD_SKILL_TOOL,
  READ_SKILL_RESOURCE_TOOL,
  RUN_SKILL_SCRIPT_TOOL,
} from "./definitions";

/** Inputs for projecting the active tool set on one round of `runToolRounds`. */
export interface ProjectRoundToolsInput<TMeta> {
  baseRegistry: ToolRegistry;
  builtInSkillRegistry: ToolRegistry;
  unlockedRegistries: ReadonlyMap<string, ToolRegistry>;
  records: ReadonlyMap<string, TurnSkillRecord<TMeta>>;
  activeSkills: ReadonlySet<string>;
  hasOnDemandSkills: boolean;
  discovery: SkillDiscoveryMode;
  agentScriptRunner: SkillOptions<TMeta>["scriptRunner"];
}

/**
 * Project the exact tool definitions, handlers, and per-tool policies visible
 * to the model for the current round of `runToolRounds`.
 */
export function projectRoundTools<TMeta>(
  input: ProjectRoundToolsInput<TMeta>,
): RoundToolsSnapshot {
  const {
    baseRegistry,
    builtInSkillRegistry,
    unlockedRegistries,
    records,
    activeSkills,
    hasOnDemandSkills,
    discovery,
    agentScriptRunner,
  } = input;

  const definitions: ChatCompletionTool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  const toolConcurrency: Record<string, number> = {};
  const toolStreaming: Record<string, ToolStreamPolicy> = {};
  const toolMaxResultTokens: Record<string, number> = {};
  const included = new Set<string>();

  const includeFromRegistry = (
    registry: ToolRegistry,
    onlyNames?: readonly string[],
  ): void => {
    const names = onlyNames ?? Object.keys(registry.definitions);
    for (const name of names) {
      if (included.has(name)) continue;
      if (
        !Object.hasOwn(registry.definitions, name) ||
        !Object.hasOwn(registry.handlers, name)
      ) {
        continue;
      }
      included.add(name);
      definitions.push(registry.definitions[name]);
      handlers[name] = registry.handlers[name];
      if (Object.hasOwn(registry.toolConcurrency, name)) {
        toolConcurrency[name] = registry.toolConcurrency[name];
      }
      if (Object.hasOwn(registry.toolStreaming, name)) {
        toolStreaming[name] = registry.toolStreaming[name];
      }
      if (Object.hasOwn(registry.toolMaxResultTokens, name)) {
        toolMaxResultTokens[name] = registry.toolMaxResultTokens[name];
      }
    }
  };

  includeFromRegistry(baseRegistry);

  const visibleBuiltIns: string[] = [];
  if (hasOnDemandSkills && (discovery === "tool" || discovery === "both")) {
    visibleBuiltIns.push(LIST_SKILLS_TOOL);
  }
  if (hasOnDemandSkills) {
    visibleBuiltIns.push(LOAD_SKILL_TOOL);
  }

  let anyActiveResources = false;
  let anyActiveScripts = false;
  for (const activeName of activeSkills) {
    const record = records.get(activeName);
    if (record === undefined) continue;
    if (record.spec.readResource !== undefined) anyActiveResources = true;
    if (
      (record.spec.scripts?.length ?? 0) > 0 &&
      resolveSkillScriptRunner(
        record.spec,
        agentScriptRunner,
        record.isExtra,
      ) !== undefined
    ) {
      anyActiveScripts = true;
    }
  }

  if (anyActiveResources) visibleBuiltIns.push(READ_SKILL_RESOURCE_TOOL);
  if (anyActiveScripts) visibleBuiltIns.push(RUN_SKILL_SCRIPT_TOOL);

  includeFromRegistry(builtInSkillRegistry, visibleBuiltIns);

  for (const activeName of activeSkills) {
    const registry = unlockedRegistries.get(activeName);
    if (registry !== undefined) includeFromRegistry(registry);
  }

  return {
    availableTools: definitions,
    handlers,
    toolConcurrency,
    toolStreaming,
    toolMaxResultTokens,
  };
}
