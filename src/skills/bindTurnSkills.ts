import {
  buildToolRegistry,
  type ToolRegistry,
  type ToolRegistryOptions,
  type ToolSpec,
} from "../tools/toolRegistry";
import type { HistoryMessage } from "../types/Compaction";
import type { RoundToolsSnapshot } from "../types/ToolExecutionTypes";
import { validateSkillSpec } from "./parser/validateSpec";
import {
  formatAvailableSkillsCatalog,
  formatEagerSkillsBlock,
  type EagerSkillPromptItem,
} from "./prompt/formatSkillsPrompt";
import {
  resolveSkillScriptRunner,
  validateSkillToolSpecs,
} from "./tools/buildSkillTools";
import {
  createBuiltInSkillToolSpecs,
  type TurnSkillRecord,
} from "./tools/createBuiltInSkillTools";
import { LOAD_SKILL_TOOL } from "./tools/definitions";
import { buildSkillManifestFooter } from "./tools/manifestFooter";
import { projectRoundTools } from "./tools/projectRoundTools";
import type {
  BindTurnSkillsArgs,
  BoundTurnSkills,
  SkillCatalogEntry,
  SkillOptions,
  SkillResourceEntry,
  SkillSpec,
  TurnSkillInput,
} from "./types";

export function buildCatalogEntry<TMeta>(
  spec: SkillSpec<TMeta>,
  agentRunner: SkillOptions<TMeta>["scriptRunner"],
  isExtra: boolean,
  defaultEager: boolean,
): SkillCatalogEntry {
  const scripts = spec.scripts ?? [];
  const runner = resolveSkillScriptRunner(spec, agentRunner, isExtra);
  const staticToolNames =
    typeof spec.tools === "function"
      ? []
      : (spec.tools ?? []).map((tool) => tool.name);

  return {
    name: spec.name,
    description: spec.description,
    ...(spec.license === undefined ? {} : { license: spec.license }),
    ...(spec.compatibility === undefined
      ? {}
      : { compatibility: spec.compatibility }),
    ...(spec.metadata === undefined ? {} : { metadata: spec.metadata }),
    ...(spec.allowedTools === undefined
      ? {}
      : { allowedTools: spec.allowedTools }),
    eager: defaultEager || spec.eager === true,
    hasResources: spec.readResource !== undefined,
    hasScripts: scripts.length > 0,
    scriptsEnabled: scripts.length > 0 && runner !== undefined,
    staticToolNames,
  };
}

/**
 * Reconstruct skill names that were successfully loaded via `load_skill` in
 * earlier uncompacted turns of the same conversation, statelessly from `history`.
 */
export function extractPreviouslyActivatedSkills(
  history: readonly HistoryMessage[],
  throughMessageId?: number | null,
): Set<string> {
  const watermark = throughMessageId ?? Number.NEGATIVE_INFINITY;
  const activated = new Set<string>();
  for (const message of history) {
    if (message.role !== "assistant") continue;
    if (message.id <= watermark) continue;
    for (const step of message.trace?.steps ?? []) {
      if (step.name !== LOAD_SKILL_TOOL || !step.ok) continue;
      if (
        typeof step.args === "object" &&
        step.args !== null &&
        "name" in step.args &&
        typeof (step.args as { name?: unknown }).name === "string"
      ) {
        activated.add((step.args as { name: string }).name);
      }
    }
  }
  return activated;
}

function selectTurnSkills<TMeta>(
  configuredSpecs: readonly SkillSpec<TMeta>[],
  options: SkillOptions<TMeta>,
  turnInput: TurnSkillInput<TMeta> | undefined,
  defaultEager: boolean,
): Map<string, TurnSkillRecord<TMeta>> {
  const onlySet = turnInput?.only ? new Set(turnInput.only) : undefined;
  const excludeSet = turnInput?.exclude
    ? new Set(turnInput.exclude)
    : undefined;

  const records = new Map<string, TurnSkillRecord<TMeta>>();

  for (const spec of configuredSpecs) {
    if (onlySet !== undefined && !onlySet.has(spec.name)) continue;
    if (excludeSet?.has(spec.name)) continue;
    records.set(spec.name, {
      spec,
      isExtra: false,
      entry: buildCatalogEntry(spec, options.scriptRunner, false, defaultEager),
    });
  }

  for (const extra of turnInput?.extra ?? []) {
    validateSkillSpec(extra, options.validation ?? "strict");
    if (records.has(extra.name)) {
      throw new Error(
        `Per-turn extra skill "${extra.name}" duplicates a skill already available on this turn.`,
      );
    }
    records.set(extra.name, {
      spec: extra,
      isExtra: true,
      entry: buildCatalogEntry(extra, options.scriptRunner, true, defaultEager),
    });
  }

  return records;
}

function isToolAlreadyActive(
  toolName: string,
  registries: ReadonlyMap<string, ToolRegistry>,
): boolean {
  for (const registry of registries.values()) {
    if (Object.hasOwn(registry.definitions, toolName)) return true;
  }
  return false;
}

/**
 * Bind skills for one standalone turn: resolves eager or explicitly activated
 * skills, statelessly restores prior turn activations from `history`, builds
 * the `<active_skills>` / `<available_skills>` system-prompt block, and returns
 * a per-round `getRoundTools()` callback for `executeToolLoop()`.
 *
 * @param args - Configured skills, turn overrides, history, base tool registry,
 *   and per-turn factory context.
 * @returns The formatted `promptBlock`, dynamic `getRoundTools()` projector,
 *   and combined `usedTools` set for the turn.
 * @throws If `turnInput.activate` references an unavailable skill, an `extra`
 *   skill duplicates an existing skill, or dynamic skill tools conflict.
 *
 * @example
 * ```ts
 * import {
 *   bindTurnSkills,
 *   buildToolRegistry,
 *   createSkillToolset,
 *   executeToolLoop,
 * } from "@riavzon/ai";
 *
 * const toolset = await createSkillToolset({ dirs: ["./skills"] });
 * const ctx = { userId: "u_1" };
 * const baseRegistry = buildToolRegistry(ctx, []);
 *
 * const bound = await bindTurnSkills({
 *   configuredSpecs: toolset.specs,
 *   options: { mode: "on-demand" },
 *   turnInput: undefined,
 *   history: [],
 *   baseRegistry,
 *   globalToolNames: new Set(),
 *   ctx,
 * });
 *
 * const initial = bound.getRoundTools();
 * const completion = await executeToolLoop({
 *   client,
 *   model: "gpt-4o-mini",
 *   messages: [
 *     { role: "system", content: `You are helpful.\n\n${bound.promptBlock}` },
 *     { role: "user", content: "Merge these PDFs" },
 *   ],
 *   availableTools: initial.availableTools,
 *   resolveRoundTools: bound.getRoundTools,
 *   handlers: initial.handlers,
 *   tools: { temperature: 0.1, maxTokens: 4096 },
 *   chat: { temperature: 0.4, maxTokens: 4096 },
 * });
 * ```
 */
export async function bindTurnSkills<TMeta = unknown>(
  args: BindTurnSkillsArgs<TMeta>,
): Promise<BoundTurnSkills> {
  const {
    configuredSpecs,
    options,
    turnInput,
    history,
    throughMessageId,
    baseRegistry,
    globalToolNames,
    ctx,
    sharedUsedTools,
    registryOptions,
  } = args;

  const mode = turnInput?.mode ?? options.mode ?? "on-demand";
  const discovery = options.discovery ?? "system-prompt";
  const defaultEager = mode === "eager";
  const usedTools = sharedUsedTools ?? new Set<string>();
  const childRegistryOptions: ToolRegistryOptions<TMeta> = {
    ...registryOptions,
    usedTools,
  };

  const records = selectTurnSkills(
    configuredSpecs,
    options,
    turnInput,
    defaultEager,
  );

  const forcedActivate = new Set<string>();
  for (const name of turnInput?.activate ?? []) {
    if (!records.has(name)) {
      throw new Error(
        `ChatInput.skills.activate references unknown or unavailable skill "${name}".`,
      );
    }
    forcedActivate.add(name);
  }

  const activeSkills = new Set<string>();
  const unlockedRegistries = new Map<string, ToolRegistry>();
  const resolvedToolNames = new Map<string, readonly string[]>();
  const knownSkillTools = new Map<
    string,
    { owner: string; spec: ToolSpec<TMeta> }
  >();

  const activateSkill = async (
    record: TurnSkillRecord<TMeta>,
  ): Promise<readonly string[]> => {
    activeSkills.add(record.spec.name);
    const cachedNames = resolvedToolNames.get(record.spec.name);
    if (cachedNames !== undefined) return cachedNames;

    const rawTools =
      typeof record.spec.tools === "function"
        ? await record.spec.tools(ctx)
        : (record.spec.tools ?? []);

    if (rawTools.length === 0) {
      resolvedToolNames.set(record.spec.name, []);
      return [];
    }

    validateSkillToolSpecs(
      [{ name: record.spec.name, tools: rawTools }],
      globalToolNames,
      knownSkillTools,
    );

    const newSpecs = rawTools.filter(
      (spec) => !isToolAlreadyActive(spec.name, unlockedRegistries),
    );
    if (newSpecs.length > 0) {
      unlockedRegistries.set(
        record.spec.name,
        buildToolRegistry(ctx, newSpecs, childRegistryOptions),
      );
    }
    const names = rawTools.map((spec) => spec.name);
    resolvedToolNames.set(record.spec.name, names);
    return names;
  };

  const renderSkillPayload = async (
    record: TurnSkillRecord<TMeta>,
    unlockedToolNames: readonly string[],
  ): Promise<{ instructions: string; footer: string }> => {
    const instructions =
      typeof record.spec.instructions === "function"
        ? await record.spec.instructions(ctx)
        : record.spec.instructions;
    const resources: readonly SkillResourceEntry[] =
      record.spec.listResources === undefined
        ? []
        : await record.spec.listResources();
    const runner = resolveSkillScriptRunner(
      record.spec,
      options.scriptRunner,
      record.isExtra,
    );
    const runnableScripts =
      runner !== undefined ? (record.spec.scripts ?? []) : [];
    const footer = buildSkillManifestFooter({
      skillName: record.spec.name,
      resources,
      runnableScripts,
      unlockedTools: unlockedToolNames,
    });
    return { instructions, footer };
  };

  for (const priorName of extractPreviouslyActivatedSkills(
    history,
    throughMessageId,
  )) {
    const record = records.get(priorName);
    if (record !== undefined) await activateSkill(record);
  }

  const eagerPromptItems: EagerSkillPromptItem[] = [];
  const onDemandCatalog: SkillCatalogEntry[] = [];

  for (const record of records.values()) {
    const isEager =
      defaultEager ||
      record.spec.eager === true ||
      forcedActivate.has(record.spec.name);
    if (isEager) {
      const unlockedToolNames = await activateSkill(record);
      const { instructions, footer } = await renderSkillPayload(
        record,
        unlockedToolNames,
      );
      eagerPromptItems.push({
        name: record.spec.name,
        description: record.spec.description,
        instructions,
        ...(footer.length > 0 ? { footer } : {}),
      });
    } else {
      onDemandCatalog.push(record.entry);
    }
  }

  const builtInSkillRegistry = buildToolRegistry(
    ctx,
    createBuiltInSkillToolSpecs({
      records,
      activeSkills,
      options,
      ctx,
      activateSkill,
      renderPayload: async (record, unlockedToolNames) => {
        const { instructions, footer } = await renderSkillPayload(
          record,
          unlockedToolNames,
        );
        return footer.length > 0
          ? `${instructions}\n\n${footer}`
          : instructions;
      },
    }),
    childRegistryOptions,
  );

  const promptBlocks: string[] = [];
  const eagerBlock = formatEagerSkillsBlock(eagerPromptItems);
  if (eagerBlock.length > 0) promptBlocks.push(eagerBlock);

  const hasOnDemandSkills = onDemandCatalog.length > 0;
  if (
    hasOnDemandSkills &&
    (discovery === "system-prompt" || discovery === "both")
  ) {
    const catalogBlock = formatAvailableSkillsCatalog(
      onDemandCatalog,
      options.formatPrompt,
    );
    if (catalogBlock.length > 0) promptBlocks.push(catalogBlock);
  }

  const getRoundTools = (): RoundToolsSnapshot =>
    projectRoundTools({
      baseRegistry,
      builtInSkillRegistry,
      unlockedRegistries,
      records,
      activeSkills,
      hasOnDemandSkills,
      discovery,
      agentScriptRunner: options.scriptRunner,
    });

  return {
    promptBlock: promptBlocks.join("\n\n"),
    getRoundTools,
    usedTools,
  };
}
