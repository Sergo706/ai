import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  RequestAbortedError,
  throwIfAborted,
} from "../../tools/execution/errors";
import { resolveSandboxedFile } from "../loader/pathSandbox";
import type {
  LocalScriptRunnerOptions,
  SkillScriptRunRequest,
  SkillScriptRunResult,
  SkillScriptRunner,
} from "../types";
import { buildInterpreterMap, resolveScriptSpawn } from "./interpreters";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const KILL_GRACE_MS = 500;

const SAFE_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "USER",
  "LOGNAME",
  "SystemRoot",
  "COMSPEC",
];

function buildSafeEnv(
  skillDir: string | undefined,
  extra: Readonly<Record<string, string>> | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (skillDir !== undefined) env.SKILL_DIR = skillDir;
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      env[key] = value;
    }
  }
  return env;
}

function validateRunnerOptions(options: LocalScriptRunnerOptions): {
  timeoutMs: number;
  maxOutputBytes: number;
} {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `createLocalScriptRunner: timeoutMs must be a positive number, received ${String(timeoutMs)}.`,
    );
  }
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new RangeError(
      `createLocalScriptRunner: maxOutputBytes must be a positive safe integer, received ${String(maxOutputBytes)}.`,
    );
  }
  return { timeoutMs, maxOutputBytes };
}

class BoundedCollector {
  private readonly chunks: Buffer[] = [];
  private total = 0;
  public truncated = false;

  public constructor(private readonly limit: number) {}

  public push(chunk: Buffer): void {
    if (this.total >= this.limit) {
      if (chunk.byteLength > 0) this.truncated = true;
      return;
    }
    const remaining = this.limit - this.total;
    if (chunk.byteLength > remaining) {
      this.chunks.push(chunk.subarray(0, remaining));
      this.total = this.limit;
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.total += chunk.byteLength;
  }

  public toString(): string {
    return Buffer.concat(this.chunks, this.total).toString("utf8");
  }
}

async function resolveVerifiedScriptPath(
  request: SkillScriptRunRequest,
): Promise<{ scriptPath: string; skillDir: string | undefined }> {
  if (request.skillDir !== undefined) {
    const skillRoot = await realpath(request.skillDir);
    const scriptsRoot = await realpath(path.join(skillRoot, "scripts"));
    const { filePath } = await resolveSandboxedFile(
      scriptsRoot,
      request.script,
    );
    return { scriptPath: filePath, skillDir: skillRoot };
  }
  if (request.scriptPath !== undefined) {
    return { scriptPath: request.scriptPath, skillDir: undefined };
  }
  throw new Error(
    `Cannot resolve script "${request.script}" for skill "${request.skill}": neither skillDir nor scriptPath was provided.`,
  );
}

/**
 * Create a local opt-in {@link SkillScriptRunner} backed by `child_process.spawn`.
 *
 * Security and runtime defaults:
 * - Always spawns with `shell: false` (never interpolates arguments into a shell).
 * - Re-verifies script containment inside `<skillDir>/scripts/` via `realpath`.
 * - Evaluates `cwd` per invocation (accepts a string or `() => string` getter).
 * - Exposes `SKILL_DIR` while stripping ambient `process.env` secrets.
 * - Enforces `timeoutMs`, `maxOutputBytes`, and turn `AbortSignal` cancellation.
 * - Supports overriding built-in interpreters or registering custom extensions
 *   via `interpreters` and `resolveInterpreter`.
 *
 * @param options - Working directory, timeout, output byte cap, extra env vars,
 *   extension-to-interpreter overrides, and optional custom command resolver.
 * @returns A {@link SkillScriptRunner} to pass into `createAgent({ skills: { scriptRunner } })`
 *   or `loadSkillFromDir(dir, { scriptRunner })`.
 * @throws RangeError If `timeoutMs` or `maxOutputBytes` is not positive, or if
 *   an `interpreters` entry has an empty extension or command.
 *
 * @example
 * ```ts
 * import { createAgent, createLocalScriptRunner } from "@riavzon/ai";
 *
 * let currentDir = process.cwd();
 * const scriptRunner = createLocalScriptRunner({
 *   cwd: () => currentDir,
 *   timeoutMs: 60_000,
 *   env: { WORKSPACE_DIR: "/workspace" },
 *   interpreters: {
 *     ".py": "/venv/bin/python",
 *     ".ts": ["npx", "tsx"],
 *     ".rb": "ruby",
 *   },
 * });
 *
 * const agent = await createAgent({
 *   model: { model: "gpt-4o-mini" },
 *   systemInstructions: "You are concise.",
 *   skills: { dirs: ["./skills"], scriptRunner },
 * });
 * ```
 */
export function createLocalScriptRunner<TMeta = unknown>(
  options: LocalScriptRunnerOptions = {},
): SkillScriptRunner<TMeta> {
  const { timeoutMs, maxOutputBytes } = validateRunnerOptions(options);
  const interpreterMap = buildInterpreterMap(options.interpreters);

  return async (request): Promise<SkillScriptRunResult> => {
    throwIfAborted(request.signal);

    const { scriptPath, skillDir } = await resolveVerifiedScriptPath(request);
    const spawnSpec = await resolveScriptSpawn(
      request,
      scriptPath,
      interpreterMap,
      options,
    );

    const cwd =
      request.cwd ??
      (typeof options.cwd === "function"
        ? options.cwd()
        : (options.cwd ?? process.cwd()));
    const env = buildSafeEnv(skillDir, options.env);

    return await new Promise<SkillScriptRunResult>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let killEscalation: NodeJS.Timeout | undefined;

      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdout = new BoundedCollector(maxOutputBytes);
      const stderr = new BoundedCollector(maxOutputBytes);

      const terminate = (): void => {
        if (child.killed) return;
        child.kill("SIGTERM");
        killEscalation = setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, KILL_GRACE_MS);
        killEscalation.unref();
      };

      const onAbort = (): void => {
        aborted = true;
        terminate();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      timer.unref();

      const cleanup = (): void => {
        clearTimeout(timer);
        if (killEscalation !== undefined) clearTimeout(killEscalation);
        request.signal?.removeEventListener("abort", onAbort);
      };

      if (request.signal !== undefined) {
        if (request.signal.aborted) {
          onAbort();
        } else {
          request.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      child.stdout.on("data", (chunk: Buffer) => {
        stdout.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr.push(chunk);
      });

      child.stdin.on("error", () => {
        // Ignore EPIPE when a script exits before consuming stdin.
      });
      if (request.stdin !== undefined && request.stdin.length > 0) {
        child.stdin.end(request.stdin, "utf8");
      } else {
        child.stdin.end();
      }

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(
            `Failed to launch interpreter "${spawnSpec.command}" for script "${request.script}": ${err.message}`,
          ),
        );
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (aborted || request.signal?.aborted) {
          reject(new RequestAbortedError());
          return;
        }
        const truncated = stdout.truncated || stderr.truncated;
        resolve({
          exitCode: code,
          stdout: stdout.toString(),
          stderr: stderr.toString(),
          ...(timedOut ? { timedOut: true } : {}),
          ...(truncated ? { truncated: true } : {}),
        });
      });
    });
  };
}
