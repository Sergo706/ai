import type {
  ToolFactoryContext,
  ToolRegistry,
  ToolRegistryOptions,
} from "../../tools/toolRegistry";
import type { ToolMediaOutput } from "../../tools/toolResult";
import type { HistoryMessage } from "../../types/Compaction";
import type { RoundToolsSnapshot } from "../../types/ToolExecutionTypes";
import type { SkillOptions, TurnSkillInput } from "./config";
import type { SkillSpec } from "./spec";

/** Lightweight metadata entry exposed in skill catalogs and `agent.skills.catalog`. */
export interface SkillCatalogEntry {
  /** Skill name. */
  name: string;
  /** Skill description used for triggering progressive disclosure. */
  description: string;
  /** Optional license metadata. */
  license?: string;
  /** Optional compatibility metadata. */
  compatibility?: string;
  /** Optional key-value metadata. */
  metadata?: Readonly<Record<string, string>>;
  /** Optional experimental `allowed-tools` list. */
  allowedTools?: readonly string[];
  /** Whether this skill is configured for eager injection. */
  eager: boolean;
  /** Whether this skill exposes readable resources (`references/`, `assets/`, `scripts/`). */
  hasResources: boolean;
  /** Whether this skill declares scripts in `scripts/`. */
  hasScripts: boolean;
  /** Whether a script runner is enabled for this skill. */
  scriptsEnabled: boolean;
  /** Names of static `ToolSpec`s attached directly on this skill (empty for function factories). */
  staticToolNames: readonly string[];
}

/** Host-facing handle exposed on `agent.skills` (mirrors `agent.mcp`). */
export interface SkillToolset<TMeta = unknown> {
  /** Currently loaded skill specs (replaced in place by `refresh()`). */
  readonly specs: readonly SkillSpec<TMeta>[];
  /** Lightweight catalog summary (replaced in place by `refresh()`). */
  readonly catalog: readonly SkillCatalogEntry[];
  /** Lookup a loaded skill by name. */
  get(name: string): SkillSpec<TMeta> | undefined;
  /** Read and parse a sandboxed resource from a loaded skill on the host side. */
  readResource(
    skillName: string,
    relativePath: string,
    signal?: AbortSignal,
  ): Promise<string | ToolMediaOutput>;
  /** Re-scan configured `dirs` from disk and update `specs` and `catalog` in place. */
  refresh(): Promise<void>;
}

/** Input arguments for {@link bindTurnSkills}. */
export interface BindTurnSkillsArgs<TMeta = unknown> {
  /** Skills configured on the agent or {@link SkillToolset}. */
  configuredSpecs: readonly SkillSpec<TMeta>[];
  /** Skill discovery, mode, runner, parser, and tool policy options. */
  options: SkillOptions<TMeta>;
  /** Optional per-turn overrides (`activate`, `only`, `exclude`, `mode`, `extra`). */
  turnInput: TurnSkillInput<TMeta> | undefined;
  /** Prior conversation turns used to statelessly reconstruct activated skills. */
  history: readonly HistoryMessage[];
  /**
   * Optional cross-turn compaction watermark (`CompactionState.throughMessageId`).
   *
   * When set, only uncompacted messages (`id > throughMessageId`) are scanned
   * for prior `load_skill` activations so compacted skills revert cleanly to
   * `"on-demand"`.
   */
  throughMessageId?: number | null;
  /** Base tool registry for the turn (common, custom, and MCP tools). */
  baseRegistry: ToolRegistry;
  /** Tool names registered globally on the agent, checked against dynamic skill tools. */
  globalToolNames: ReadonlySet<string>;
  /** Per-turn factory context (`userId`, `conversationId`, `meta`). */
  ctx: ToolFactoryContext<TMeta>;
  /** Optional shared `Set` tracking every tool executed across all registries in the turn. */
  sharedUsedTools?: Set<string>;
  /** Optional registry hooks such as `onConfirm`. */
  registryOptions?: ToolRegistryOptions<TMeta>;
}

/** Bound per-turn skill runtime wired into `agent.chat()` and `executeToolLoop()`. */
export interface BoundTurnSkills {
  /** Formatted `<active_skills>` and/or `<available_skills>` prompt block to append to systemInstructions. */
  promptBlock: string;
  /** Snapshot of the currently visible tools for one round of `runToolRounds`. */
  getRoundTools: () => RoundToolsSnapshot;
  /** Combined set of all tool names executed during this turn (base + skill + unlocked tools). */
  usedTools: ReadonlySet<string>;
}
