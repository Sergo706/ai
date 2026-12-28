import type { ToolFactoryContext, ToolSpec } from "../../tools/toolRegistry";
import type { SkillScriptRunner } from "./runner";

/** Standard `agentskills.io` resource bucket for a file inside a skill directory. */
export type SkillResourceKind = "reference" | "asset" | "script" | "other";

/** One discoverable file inside a skill. */
export interface SkillResourceEntry {
  /** Normalized POSIX relative path inside the skill, e.g. `"references/schema.md"`. */
  path: string;
  /** Standard `agentskills.io` resource category. */
  kind: SkillResourceKind;
  /** Byte size on disk when known. */
  bytes?: number;
}

/** Raw text or binary payload returned by {@link SkillSpec.readResource}. */
export type SkillResourceContent =
  | string
  | {
      /** Raw file bytes. */
      data: Buffer | Uint8Array;
      /** Display filename used in `<file>` or `<image>` tags. */
      name?: string;
      /** Optional MIME type hint; inferred from extension or magic bytes when omitted. */
      mimeType?: string;
    };

/**
 * Validation strictness for `SKILL.md` frontmatter and directory checks.
 *
 * - `"strict"` (default): fails fast on any `agentskills.io` spec violation.
 * - `"lenient"`: follows `agentskills.io/integrate-skills` guidance by warning
 *   on `name` format/length or directory-name mismatches while only hard-failing
 *   on missing `description` or unparseable frontmatter.
 */
export type SkillValidationMode = "strict" | "lenient";

/**
 * One reusable Agent Skill following the `agentskills.io` specification, with
 * optional `@riavzon/ai` dynamic tools, sandboxed resources, and opt-in scripts.
 */
export interface SkillSpec<TMeta = unknown> {
  /** 1–64 chars, Unicode lowercase alphanumeric + single hyphens; matches dir name on disk. */
  name: string;
  /** 1–1024 chars, non-empty; describes what the skill does and when to trigger it. */
  description: string;
  /** Optional license identifier or reference to a bundled license file. */
  license?: string;
  /** Optional environment/package requirements (max 500 chars). */
  compatibility?: string;
  /** Optional string-to-string supplementary metadata (author, version, etc.). */
  metadata?: Readonly<Record<string, string>>;
  /** Optional experimental `allowed-tools` metadata parsed from frontmatter. */
  allowedTools?: readonly string[];

  /** Markdown body of `SKILL.md`, or a per-turn async resolver. */
  instructions:
    string | ((ctx: ToolFactoryContext<TMeta>) => string | Promise<string>);

  /** Force eager injection of this skill even when agent `skills.mode` is `"on-demand"`. */
  eager?: boolean;

  /** Optional native `@riavzon/ai` tools unlocked when this skill is activated. */
  tools?:
    | readonly ToolSpec<TMeta>[]
    | ((
        ctx: ToolFactoryContext<TMeta>,
      ) => readonly ToolSpec<TMeta>[] | Promise<readonly ToolSpec<TMeta>[]>);

  /** Lists discoverable relative paths so `load_skill` can emit a manifest footer. */
  listResources?: () =>
    readonly SkillResourceEntry[] | Promise<readonly SkillResourceEntry[]>;

  /** Safe reader for a relative path inside the skill (`references/`, `assets/`, `scripts/`). */
  readResource?: (relativePath: string) => Promise<SkillResourceContent>;

  /** Known runnable script paths relative to `scripts/`, e.g. `["extract.py", "merge.sh"]`. */
  scripts?: readonly string[];

  /**
   * Per-skill script runner override:
   * - function: run this skill's scripts with this runner.
   * - `false`: explicitly block execution even if an agent-level `scriptRunner` is set.
   * - omitted: inherit the agent-level `scriptRunner` (never inherited by per-turn `extra` skills).
   */
  scriptRunner?: SkillScriptRunner<TMeta> | false;

  /** Canonical root directory populated by `loadSkillFromDir` (exposed as `SKILL_DIR`). */
  rootDir?: string;
}
