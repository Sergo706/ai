import type { ToolFactoryContext } from "../../tools/toolRegistry";

/** Input handed to a {@link SkillScriptRunner} when the model invokes `run_skill_script`. */
export interface SkillScriptRunRequest {
  /** Activated skill name. */
  skill: string;
  /** Normalized POSIX relative path inside `scripts/`, e.g. `"extract.py"`. */
  script: string;
  /** Canonical path to the script on disk (when filesystem-backed). */
  scriptPath?: string;
  /** Canonical root directory of the skill (exposed to scripts as `SKILL_DIR`). */
  skillDir?: string;
  /** CLI arguments passed to the script (never includes interpreter name). */
  args: readonly string[];
  /** Optional standard input piped to the script. */
  stdin?: string;
  /** Working directory for resolving workspace file arguments. */
  cwd?: string;
  /** Cancellation token from the active tool loop turn. */
  signal?: AbortSignal;
}

/** Structured output returned by a {@link SkillScriptRunner}. */
export interface SkillScriptRunResult {
  /** Process exit code, or `null` when terminated by a signal/timeout. */
  exitCode: number | null;
  /** Captured standard output (capped to `maxOutputBytes`). */
  stdout: string;
  /** Captured standard error (capped to `maxOutputBytes`). */
  stderr: string;
  /** `true` when the script exceeded `timeoutMs` and was terminated. */
  timedOut?: boolean;
  /** `true` when either `stdout` or `stderr` was truncated at `maxOutputBytes`. */
  truncated?: boolean;
}

/** Opt-in executor for scripts bundled in an activated skill's `scripts/` folder. */
export type SkillScriptRunner<TMeta = unknown> = (
  request: SkillScriptRunRequest,
  ctx: ToolFactoryContext<TMeta>,
) => Promise<SkillScriptRunResult>;

/** Command and prefix arguments resolved for launching one script. */
export interface ResolvedScriptCommand {
  /** Executable to spawn (`shell: false`). */
  command: string;
  /** Prefix arguments placed before the script path and model arguments. */
  args?: readonly string[];
  /**
   * Append `scriptPath` and `request.args` after `args`.
   *
   * Set to `false` when `resolveInterpreter` builds the complete argument vector
   * itself (for example, wrapping execution inside a container command).
   *
   * @default true
   */
  appendScriptPath?: boolean;
}

/** Custom programmatic interpreter resolver for {@link LocalScriptRunnerOptions}. */
export type SkillInterpreterResolver = (
  request: SkillScriptRunRequest,
) => ResolvedScriptCommand | null | Promise<ResolvedScriptCommand | null>;

/** Configuration for {@link createLocalScriptRunner}. */
export interface LocalScriptRunnerOptions {
  /**
   * Working directory for spawned scripts, or a getter evaluated per invocation
   * (useful for interactive shells with dynamic `/cd`).
   *
   * @default process.cwd()
   */
  cwd?: string | (() => string);
  /**
   * Maximum execution time in milliseconds before the child process is killed.
   *
   * @default 30000
   */
  timeoutMs?: number;
  /**
   * Maximum bytes buffered per stream (`stdout` and `stderr` separately).
   *
   * @default 65536
   */
  maxOutputBytes?: number;
  /**
   * Extra environment variables merged over the minimal safe allowlist and
   * `SKILL_DIR`. Ambient secrets in `process.env` are not inherited unless
   * explicitly supplied here.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * Extension-to-interpreter mapping merged over the built-in defaults
   * (`.py`, `.js`, `.mjs`, `.cjs`, `.sh`). Keys match case-insensitively with
   * or without a leading dot, so callers can override built-in binaries or
   * register any custom extension (e.g. `{ ".rb": "ruby", ".ts": ["npx", "tsx"] }`).
   */
  interpreters?: Readonly<Record<string, string | readonly string[]>>;
  /**
   * Optional custom resolver evaluated before the `interpreters` map and
   * shebang fallback. Return `null` to fall through to default resolution.
   */
  resolveInterpreter?: SkillInterpreterResolver;
}
