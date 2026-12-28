import type { ToolSpec } from "../../tools/toolRegistry";
import { validateMaxResultTokens } from "../../tools/toolRegistry";
import type { SkillScriptRunner, SkillSpec, SkillToolPolicy } from "../types";
import { RESERVED_SKILL_TOOL_NAMES } from "./definitions";

/**
 * Resolve the effective script runner for one skill.
 *
 * - `skill.scriptRunner === false` explicitly blocks execution.
 * - Per-turn `extra` skills never inherit an agent-level `scriptRunner`.
 */
export function resolveSkillScriptRunner<TMeta>(
  skill: SkillSpec<TMeta>,
  agentRunner: SkillScriptRunner<TMeta> | undefined,
  isExtra: boolean,
): SkillScriptRunner<TMeta> | undefined {
  if (skill.scriptRunner === false) return undefined;
  if (typeof skill.scriptRunner === "function") return skill.scriptRunner;
  if (isExtra) return undefined;
  return agentRunner;
}

/** Check whether two tool specs have identical OpenAI definitions (allowing shared reuse). */
export function areCompatibleToolSpecs<TMeta>(
  a: ToolSpec<TMeta>,
  b: ToolSpec<TMeta>,
): boolean {
  if (a === b) return true;
  return JSON.stringify(a.definitions) === JSON.stringify(b.definitions);
}

/**
 * Validate tool names contributed by one or more skills against global tools,
 * reserved skill tool names, and conflicting definitions across skills.
 *
 * Two skills may safely share the same `ToolSpec` (same reference or matching
 * `definitions`); conflicting definitions claiming the same name throw.
 */
export function validateSkillToolSpecs<TMeta>(
  skills: readonly { name: string; tools: readonly ToolSpec<TMeta>[] }[],
  globalToolNames: ReadonlySet<string>,
  existingByName = new Map<string, { owner: string; spec: ToolSpec<TMeta> }>(),
): void {
  for (const { name: skillName, tools } of skills) {
    const seenInSkill = new Set<string>();
    for (const spec of tools) {
      if (spec.maxResultTokens !== undefined) {
        validateMaxResultTokens(spec.name, spec.maxResultTokens);
      }
      if (RESERVED_SKILL_TOOL_NAMES.has(spec.name)) {
        throw new Error(
          `Skill "${skillName}" tool "${spec.name}" collides with a reserved built-in skill tool name.`,
        );
      }
      if (globalToolNames.has(spec.name)) {
        throw new Error(
          `Skill "${skillName}" tool "${spec.name}" duplicates a tool already registered on the agent.`,
        );
      }
      if (seenInSkill.has(spec.name)) {
        throw new Error(
          `Skill "${skillName}" declares duplicate tool name "${spec.name}".`,
        );
      }
      seenInSkill.add(spec.name);

      const prior = existingByName.get(spec.name);
      if (prior === undefined) {
        existingByName.set(spec.name, { owner: skillName, spec });
      } else if (!areCompatibleToolSpecs(prior.spec, spec)) {
        throw new Error(
          `Conflicting definitions for shared tool "${spec.name}" between skills "${prior.owner}" and "${skillName}".`,
        );
      }
    }
  }
}

/** Apply optional policy overrides (`requireConfirmation`, `maxCalls`, etc.) to a built-in skill tool spec. */
export function applySkillToolPolicy<TMeta>(
  base: ToolSpec<TMeta>,
  policy: SkillToolPolicy<TMeta> | undefined,
): ToolSpec<TMeta> {
  if (policy === undefined) return base;

  const merged: ToolSpec<TMeta> = { ...base };
  if (policy.cache !== undefined) merged.cache = policy.cache;
  if (policy.maxCalls !== undefined) merged.maxCalls = policy.maxCalls;
  if (policy.concurrency !== undefined) merged.concurrency = policy.concurrency;
  if (policy.stream !== undefined) merged.stream = policy.stream;
  if (policy.requireConfirmation !== undefined) {
    merged.requireConfirmation = policy.requireConfirmation;
  }
  if (policy.onConfirm !== undefined) merged.onConfirm = policy.onConfirm;
  if (policy.maxResultTokens !== undefined) {
    validateMaxResultTokens(base.name, policy.maxResultTokens);
    merged.maxResultTokens = policy.maxResultTokens;
  }

  return merged;
}
