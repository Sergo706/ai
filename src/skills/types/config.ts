import type { ToolSpec } from "../../tools/toolRegistry";
import type { ImageDetail } from "../../types/MessageContent";
import type { ParseFileLimits } from "../../utils/documentParser";
import type { ParseImagesOptions } from "../../utils/imageTypeTob64";
import type { ParseAudioOptions } from "../../utils/parseAudioFiles/parseAudioFiles";
import type { SkillScriptRunner } from "./runner";
import type { SkillSpec, SkillValidationMode } from "./spec";
import type { SkillCatalogEntry } from "./toolset";

/** Controls whether skills are progressively disclosed or injected upfront. */
export type SkillMode = "on-demand" | "eager";

/** Controls how available skills are advertised in `"on-demand"` mode. */
export type SkillDiscoveryMode = "system-prompt" | "tool" | "both";

/** Policy overrides applicable to any built-in skill tool. */
export type SkillToolPolicy<TMeta = unknown> = Partial<
  Pick<
    ToolSpec<TMeta>,
    | "cache"
    | "maxCalls"
    | "concurrency"
    | "stream"
    | "requireConfirmation"
    | "onConfirm"
    | "maxResultTokens"
  >
>;

/** Parser limits forwarded to `parseFiles()` when reading skill resources and assets. */
export interface SkillResourceParserOptions {
  /** Document/text limits (PDF pages, byte cap, MIME allowlist). */
  documents?: ParseFileLimits;
  /** Image parser limits and OpenAI vision `detail` hint. */
  images?: ParseImagesOptions & { detail?: ImageDetail };
  /** Audio transcription parser limits. */
  audio?: ParseAudioOptions;
  /**
   * Shared maximum raw file size in bytes applied before parsing.
   *
   * @default 10485760 (10 MB)
   */
  maxBytes?: number;
}

/** Options for loading a single skill directory with `loadSkillFromDir`. */
export interface LoadSkillOptions<TMeta = unknown> {
  /** Native `@riavzon/ai` tools unlocked when this skill is activated. */
  tools?: SkillSpec<TMeta>["tools"];
  /** Force eager injection of this skill regardless of the agent default mode. */
  eager?: boolean;
  /** Per-skill script runner override, or `false` to block script execution. */
  scriptRunner?: SkillScriptRunner<TMeta> | false;
  /**
   * Frontmatter and directory-name validation mode.
   *
   * @default "strict"
   */
  validation?: SkillValidationMode;
  /**
   * Optional cap on discovered resource files inside the skill directory.
   *
   * @default Infinity
   */
  maxFiles?: number;
}

/** Options for scanning one or more skill directories with `loadSkillsFromDir`. */
export interface LoadSkillsFromDirOptions<TMeta = unknown> {
  /**
   * Frontmatter and directory-name validation mode.
   *
   * @default "strict"
   */
  validation?: SkillValidationMode;
  /**
   * Behavior when a scanned skill directory fails validation or parsing.
   *
   * @default "throw"
   */
  onInvalid?: "throw" | "warn";
  /**
   * Optional cap on discovered resource files per skill directory.
   *
   * @default Infinity
   */
  maxFiles?: number;
  /** Per-skill load overrides keyed by skill `name` (or directory basename). */
  overrides?: Readonly<Record<string, LoadSkillOptions<TMeta>>>;
}

/** Agent-level Skills configuration on `AgentConfig.skills`. */
export interface SkillOptions<TMeta = unknown> {
  /** Pre-built `SkillSpec` objects (programmatic or from `loadSkillFromDir`). */
  specs?: readonly SkillSpec<TMeta>[];
  /** Directories containing `SKILL.md` skills to discover at `createAgent()` startup. */
  dirs?: readonly string[];
  /** Validation mode used when scanning `dirs`. @default "strict" */
  validation?: SkillValidationMode;
  /** Invalid-skill handling when scanning `dirs`. @default "throw" */
  onInvalid?: "throw" | "warn";
  /** Optional per-skill resource file cap when scanning `dirs`. @default Infinity */
  maxFiles?: number;
  /** Per-skill overrides applied to skills discovered from `dirs`. */
  overrides?: Readonly<Record<string, LoadSkillOptions<TMeta>>>;
  /**
   * Disclosure mode across turns.
   *
   * @default "on-demand"
   */
  mode?: SkillMode;
  /**
   * How available skills are exposed in `"on-demand"` mode.
   *
   * @default "system-prompt"
   */
  discovery?: SkillDiscoveryMode;
  /** Custom formatter replacing the default `<available_skills>` XML catalog block. */
  formatPrompt?: (skills: readonly SkillCatalogEntry[]) => string;
  /** Parser limits used when `read_skill_resource` parses `references/` and `assets/`. */
  resourceParsers?: SkillResourceParserOptions;
  /** Default opt-in script runner for configured skills with `scripts/`. */
  scriptRunner?: SkillScriptRunner<TMeta>;
  /** Policy overrides for built-in skill tools (`requireConfirmation`, `maxResultTokens`, etc.). */
  toolPolicies?: {
    listSkills?: SkillToolPolicy<TMeta>;
    loadSkill?: SkillToolPolicy<TMeta>;
    readResource?: SkillToolPolicy<TMeta>;
    runScript?: SkillToolPolicy<TMeta>;
  };
}

/** Per-turn skill overrides passed on `ChatInput.skills`. */
export interface TurnSkillInput<TMeta = unknown> {
  /** Force-activate specific configured skills upfront for this turn (e.g. `/skill` command). */
  activate?: readonly string[];
  /** Restrict visible configured skills to only these names on this turn. */
  only?: readonly string[];
  /** Hide specific configured skills on this turn. */
  exclude?: readonly string[];
  /** Override disclosure mode for this turn only. */
  mode?: SkillMode;
  /**
   * Ephemeral per-turn skills (e.g. host-DB prompt packs).
   *
   * Never inherit the agent-level `scriptRunner`; scripts only run if explicitly
   * attached on the individual `SkillSpec`.
   */
  extra?: readonly SkillSpec<TMeta>[];
}
