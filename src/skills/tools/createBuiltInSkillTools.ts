import { realpath } from "node:fs/promises";
import path from "node:path";
import { RequestAbortedError } from "../../tools/execution/errors";
import { toolError } from "../../tools/execution/protocol";
import { withToolCache } from "../../tools/execution/toolCacher";
import type { ToolFactoryContext, ToolSpec } from "../../tools/toolRegistry";
import {
  normalizeRelativeSkillPath,
  resolveSandboxedFile,
} from "../loader/pathSandbox";
import { parseSkillResource } from "../resources/parseSkillResource";
import type {
  SkillCatalogEntry,
  SkillOptions,
  SkillSpec,
  SkillToolPolicy,
} from "../types";
import {
  applySkillToolPolicy,
  resolveSkillScriptRunner,
} from "./buildSkillTools";
import {
  LIST_SKILLS_DEFINITION,
  LIST_SKILLS_TOOL,
  LOAD_SKILL_DEFINITION,
  LOAD_SKILL_TOOL,
  READ_SKILL_RESOURCE_DEFINITION,
  READ_SKILL_RESOURCE_TOOL,
  RUN_SKILL_SCRIPT_DEFINITION,
  RUN_SKILL_SCRIPT_TOOL,
  listSkillsParams,
  loadSkillParams,
  readSkillResourceParams,
  runSkillScriptParams,
} from "./definitions";

/** Per-turn record tracked for each visible skill. */
export interface TurnSkillRecord<TMeta> {
  spec: SkillSpec<TMeta>;
  isExtra: boolean;
  entry: SkillCatalogEntry;
}

/** Collaborators needed to wire the four built-in skill tool specs for a turn. */
export interface BuiltInSkillToolsDeps<TMeta> {
  records: ReadonlyMap<string, TurnSkillRecord<TMeta>>;
  activeSkills: ReadonlySet<string>;
  options: SkillOptions<TMeta>;
  ctx: ToolFactoryContext<TMeta>;
  activateSkill: (record: TurnSkillRecord<TMeta>) => Promise<readonly string[]>;
  renderPayload: (
    record: TurnSkillRecord<TMeta>,
    unlockedToolNames: readonly string[],
  ) => Promise<string>;
}

function normalizeScriptArg(
  rawScript: string,
  knownScripts: readonly string[] | undefined,
): string {
  const normalized = normalizeRelativeSkillPath(rawScript);
  if (
    normalized.startsWith("scripts/") &&
    !(knownScripts?.includes(normalized) ?? false)
  ) {
    return normalized.slice("scripts/".length);
  }
  return normalized;
}

/** Build the 4 built-in skill `ToolSpec`s (`list_skills`, `load_skill`, `read_skill_resource`, `run_skill_script`). */
export function createBuiltInSkillToolSpecs<TMeta>(
  deps: BuiltInSkillToolsDeps<TMeta>,
): ToolSpec<TMeta>[] {
  const { records, activeSkills, options, ctx, activateSkill, renderPayload } =
    deps;

  const listSpec = applySkillToolPolicy<TMeta>(
    {
      name: LIST_SKILLS_TOOL,
      definitions: LIST_SKILLS_DEFINITION,
      make: () => (rawArgs) => {
        const parsed = listSkillsParams.safeParse(rawArgs);
        if (!parsed.success) {
          return toolError("INVALID_ARGUMENTS", "query must be a string.");
        }
        const query = parsed.data.query?.trim().toLowerCase();
        const skills = [...records.values()]
          .filter((record) => {
            if (!query) return true;
            return (
              record.spec.name.toLowerCase().includes(query) ||
              record.spec.description.toLowerCase().includes(query)
            );
          })
          .map((record) => ({
            name: record.spec.name,
            description: record.spec.description,
            ...(record.spec.compatibility === undefined
              ? {}
              : { compatibility: record.spec.compatibility }),
            active: activeSkills.has(record.spec.name),
            hasResources: record.entry.hasResources,
            hasScripts: record.entry.scriptsEnabled,
          }));
        return { skills };
      },
    },
    options.toolPolicies?.listSkills,
  );

  // Separate `cache` from the outer ToolSpec policy so activation ALWAYS runs
  // for this turn even when rendered instructions are served from cache.
  const loadPolicy = options.toolPolicies?.loadSkill;
  const loadCache = loadPolicy?.cache;
  const loadPolicyWithoutCache: SkillToolPolicy<TMeta> | undefined =
    loadPolicy === undefined ? undefined : { ...loadPolicy, cache: undefined };

  const loadSpec = applySkillToolPolicy<TMeta>(
    {
      name: LOAD_SKILL_TOOL,
      definitions: LOAD_SKILL_DEFINITION,
      concurrency: 1,
      make: (factoryCtx) => {
        const renderByRecord = new Map<
          string,
          { record: TurnSkillRecord<TMeta>; unlockedTools: readonly string[] }
        >();

        const renderHandler = async (args: Record<string, unknown>) => {
          const entry = renderByRecord.get(String(args.name));
          if (entry === undefined) {
            return toolError(
              "SKILL_NOT_FOUND",
              `Unknown skill "${String(args.name)}".`,
            );
          }
          return await renderPayload(entry.record, entry.unlockedTools);
        };

        const cachedRender =
          loadCache === undefined
            ? renderHandler
            : withToolCache(
                LOAD_SKILL_TOOL,
                renderHandler,
                loadCache.ttl,
                loadCache.scoped ? factoryCtx.userId : "global",
                loadCache.normalizeArgs,
              );

        return async (rawArgs, execCtx) => {
          const parsed = loadSkillParams.safeParse(rawArgs);
          if (!parsed.success) {
            return toolError(
              "INVALID_ARGUMENTS",
              "Skill `name` must be a non-empty string.",
            );
          }
          const record = records.get(parsed.data.name);
          if (record === undefined) {
            const available = [...records.keys()].join(", ");
            return toolError(
              "SKILL_NOT_FOUND",
              `Unknown skill "${parsed.data.name}". Available skills: ${available || "(none)"}.`,
            );
          }
          const unlockedTools = await activateSkill(record);
          renderByRecord.set(record.spec.name, { record, unlockedTools });
          return await cachedRender(parsed.data, execCtx);
        };
      },
    },
    loadPolicyWithoutCache,
  );

  const readResourceSpec = applySkillToolPolicy<TMeta>(
    {
      name: READ_SKILL_RESOURCE_TOOL,
      definitions: READ_SKILL_RESOURCE_DEFINITION,
      make: () => async (rawArgs, execCtx) => {
        const parsed = readSkillResourceParams.safeParse(rawArgs);
        if (!parsed.success) {
          return toolError(
            "INVALID_ARGUMENTS",
            "Both `skill` and `path` must be non-empty strings.",
          );
        }
        const record = records.get(parsed.data.skill);
        if (record === undefined) {
          return toolError(
            "SKILL_NOT_FOUND",
            `Unknown skill "${parsed.data.skill}".`,
          );
        }
        if (!activeSkills.has(record.spec.name)) {
          return toolError(
            "SKILL_NOT_ACTIVE",
            `Skill "${record.spec.name}" must be activated via load_skill before reading its resources.`,
          );
        }
        if (record.spec.readResource === undefined) {
          return toolError(
            "RESOURCES_UNAVAILABLE",
            `Skill "${record.spec.name}" does not expose any readable resources.`,
          );
        }
        try {
          const normalizedPath = normalizeRelativeSkillPath(parsed.data.path);
          const content = await record.spec.readResource(normalizedPath);
          return await parseSkillResource(
            normalizedPath,
            content,
            options.resourceParsers,
            execCtx.signal,
          );
        } catch (err) {
          if (err instanceof RequestAbortedError) throw err;
          return toolError(
            "RESOURCE_READ_FAILED",
            err instanceof Error ? err.message : String(err),
          );
        }
      },
    },
    options.toolPolicies?.readResource,
  );

  const runScriptSpec = applySkillToolPolicy<TMeta>(
    {
      name: RUN_SKILL_SCRIPT_TOOL,
      definitions: RUN_SKILL_SCRIPT_DEFINITION,
      requireConfirmation: false,
      make: () => async (rawArgs, execCtx) => {
        const parsed = runSkillScriptParams.safeParse(rawArgs);
        if (!parsed.success) {
          return toolError(
            "INVALID_ARGUMENTS",
            "`skill` and `script` must be non-empty strings, and `args` must be an array of strings.",
          );
        }
        const record = records.get(parsed.data.skill);
        if (record === undefined) {
          return toolError(
            "SKILL_NOT_FOUND",
            `Unknown skill "${parsed.data.skill}".`,
          );
        }
        if (!activeSkills.has(record.spec.name)) {
          return toolError(
            "SKILL_NOT_ACTIVE",
            `Skill "${record.spec.name}" must be activated via load_skill before running scripts.`,
          );
        }
        const runner = resolveSkillScriptRunner(
          record.spec,
          options.scriptRunner,
          record.isExtra,
        );
        if (runner === undefined || (record.spec.scripts?.length ?? 0) === 0) {
          return toolError(
            "SCRIPTS_UNAVAILABLE",
            `Script execution is not enabled for skill "${record.spec.name}".`,
          );
        }
        try {
          const normalizedScript = normalizeScriptArg(
            parsed.data.script,
            record.spec.scripts,
          );
          let scriptPath: string | undefined;
          let skillDir: string | undefined;

          if (record.spec.rootDir !== undefined) {
            skillDir = await realpath(record.spec.rootDir);
            const scriptsRoot = await realpath(path.join(skillDir, "scripts"));
            const verified = await resolveSandboxedFile(
              scriptsRoot,
              normalizedScript,
            );
            scriptPath = verified.filePath;
          }

          return await runner(
            {
              skill: record.spec.name,
              script: normalizedScript,
              ...(scriptPath === undefined ? {} : { scriptPath }),
              ...(skillDir === undefined ? {} : { skillDir }),
              args: parsed.data.args ?? [],
              ...(parsed.data.stdin === undefined
                ? {}
                : { stdin: parsed.data.stdin }),
              ...(execCtx.signal === undefined
                ? {}
                : { signal: execCtx.signal }),
            },
            ctx,
          );
        } catch (err) {
          if (err instanceof RequestAbortedError) throw err;
          return toolError(
            "SCRIPT_EXECUTION_FAILED",
            err instanceof Error ? err.message : String(err),
          );
        }
      },
    },
    options.toolPolicies?.runScript,
  );

  return [listSpec, loadSpec, readResourceSpec, runScriptSpec];
}
