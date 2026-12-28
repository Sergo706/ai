import { open, stat } from "node:fs/promises";
import path from "node:path";
import type { LocalScriptRunnerOptions, SkillScriptRunRequest } from "../types";

/** Built-in extension-to-interpreter defaults overridable via `interpreters`. */
export const DEFAULT_SCRIPT_INTERPRETERS: Readonly<
  Record<string, readonly string[]>
> = {
  ".py": ["python3"],
  ".js": ["node"],
  ".mjs": ["node"],
  ".cjs": ["node"],
  ".sh": ["bash"],
};

/** Final executable and argument vector passed to `spawn(..., { shell: false })`. */
export interface SpawnSpec {
  command: string;
  args: string[];
}

function normalizeExtension(key: string): string {
  const trimmed = key.trim().toLowerCase();
  if (trimmed.length === 0) {
    throw new Error("Interpreter extension key must not be empty.");
  }
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

function normalizeCommandEntry(
  ext: string,
  entry: string | readonly string[],
): readonly string[] {
  const tokens = typeof entry === "string" ? [entry] : [...entry];
  if (tokens.length === 0 || tokens[0].trim().length === 0) {
    throw new Error(
      `Interpreter entry for extension "${ext}" must specify a non-empty command.`,
    );
  }
  return tokens;
}

export function buildInterpreterMap(
  overrides: LocalScriptRunnerOptions["interpreters"],
): ReadonlyMap<string, readonly string[]> {
  const merged = new Map<string, readonly string[]>(
    Object.entries(DEFAULT_SCRIPT_INTERPRETERS),
  );
  if (overrides !== undefined) {
    for (const [rawExt, entry] of Object.entries(overrides)) {
      const ext = normalizeExtension(rawExt);
      merged.set(ext, normalizeCommandEntry(ext, entry));
    }
  }
  return merged;
}

async function isExecutableWithShebang(scriptPath: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  const info = await stat(scriptPath);
  if ((info.mode & 0o111) === 0) return false;

  const handle = await open(scriptPath, "r");
  try {
    const head = Buffer.alloc(2);
    const { bytesRead } = await handle.read(head, 0, 2, 0);
    return bytesRead === 2 && head[0] === 0x23 && head[1] === 0x21;
  } finally {
    await handle.close();
  }
}

/**
 * Resolve the executable and argument vector for one script invocation.
 *
 * Resolution order:
 * 1. Custom `resolveInterpreter(request)` hook (if provided and non-null).
 * 2. Merged `interpreters` map (`options.interpreters` overriding defaults).
 * 3. Direct execution when the script has a `#!` shebang and POSIX execute bit.
 */
export async function resolveScriptSpawn(
  request: SkillScriptRunRequest,
  scriptPath: string,
  interpreterMap: ReadonlyMap<string, readonly string[]>,
  options: LocalScriptRunnerOptions,
): Promise<SpawnSpec> {
  if (options.resolveInterpreter !== undefined) {
    const custom = await options.resolveInterpreter({
      ...request,
      scriptPath,
    });
    if (custom !== null) {
      if (custom.command.trim().length === 0) {
        throw new Error(
          `resolveInterpreter returned an empty command for script "${request.script}".`,
        );
      }
      const prefix = [...(custom.args ?? [])];
      const args =
        custom.appendScriptPath === false
          ? prefix
          : [...prefix, scriptPath, ...request.args];
      return { command: custom.command, args };
    }
  }

  const ext = path.extname(scriptPath).toLowerCase();
  const mapped = ext.length > 0 ? interpreterMap.get(ext) : undefined;
  if (mapped !== undefined) {
    const [command, ...prefixArgs] = mapped;
    return {
      command,
      args: [...prefixArgs, scriptPath, ...request.args],
    };
  }

  if (await isExecutableWithShebang(scriptPath)) {
    return {
      command: scriptPath,
      args: [...request.args],
    };
  }

  const extLabel = ext.length > 0 ? `"${ext}"` : "(no extension)";
  throw new Error(
    `Unsupported script extension ${extLabel} for "${request.script}". Configure \`interpreters\` or \`resolveInterpreter\` on createLocalScriptRunner(), or add a shebang with executable permissions.`,
  );
}
