import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { exists } from "@riavzon/utils/server";
import { getConfiguration } from "../../config/config";
import type {
  LoadSkillOptions,
  LoadSkillsFromDirOptions,
  SkillSpec,
} from "../types";
import { loadSkillFromDir } from "./loadSkillFromDir";

function logInvalid(dirPath: string, err: unknown): void {
  try {
    getConfiguration().logger.warn(
      { dirPath, err },
      "[skills] Skipping invalid skill directory",
    );
  } catch {}
}

async function discoverCandidateDirs(rootDir: string): Promise<string[]> {
  const resolved = path.resolve(rootDir);
  if (!(await exists(resolved))) {
    throw new Error(`Skills directory does not exist: "${resolved}".`);
  }

  const info = await stat(resolved);
  if (!info.isDirectory()) {
    throw new Error(`Skills path is not a directory: "${resolved}".`);
  }

  // If the caller passed a single skill folder directly, load it as-is.
  if (await exists(path.join(resolved, "SKILL.md"))) {
    return [resolved];
  }

  const dirents = await readdir(resolved, { withFileTypes: true });
  dirents.sort((a, b) => a.name.localeCompare(b.name));

  const candidates: string[] = [];
  for (const dirent of dirents) {
    if (dirent.name.startsWith(".")) continue;
    const child = path.join(resolved, dirent.name);
    let childInfo;
    try {
      childInfo = await stat(child);
    } catch {
      continue;
    }
    if (!childInfo.isDirectory()) continue;
    if (await exists(path.join(child, "SKILL.md"))) {
      candidates.push(child);
    }
  }
  return candidates;
}

function logUnmatchedOverrides(
  unmatchedKeys: readonly string[],
  discovered: readonly string[],
): void {
  try {
    getConfiguration().logger.warn(
      { unmatchedKeys, discovered },
      "[skills] Ignoring unmatched skills.overrides keys",
    );
  } catch {}
}

function buildLoadOptions<TMeta>(
  override: LoadSkillOptions<TMeta> | undefined,
  options: LoadSkillsFromDirOptions<TMeta>,
): LoadSkillOptions<TMeta> {
  return {
    ...(options.validation === undefined
      ? {}
      : { validation: options.validation }),
    ...(options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
    ...override,
  };
}

function formatKeyList(keys: readonly string[]): string {
  return keys.map((key) => `"${key}"`).join(", ");
}

function verifyOverridesMatched<TMeta>(
  overrides: Readonly<Record<string, LoadSkillOptions<TMeta>>> | undefined,
  matchedKeys: ReadonlySet<string>,
  discovered: readonly string[],
  onInvalid: "throw" | "warn",
): void {
  if (overrides === undefined) return;
  const unmatchedKeys = Object.keys(overrides).filter(
    (key) => !matchedKeys.has(key),
  );
  if (unmatchedKeys.length === 0) return;

  const discoveredSummary =
    discovered.length > 0 ? formatKeyList(discovered) : "none";
  const securityKeys = unmatchedKeys.filter(
    (key) => overrides[key].scriptRunner === false,
  );
  if (securityKeys.length > 0) {
    throw new Error(
      `Unmatched skills.overrides key(s) setting scriptRunner: false: ${formatKeyList(securityKeys)}. Refusing to fail open; verify the skill directory name or frontmatter name (discovered: ${discoveredSummary}).`,
    );
  }

  if (onInvalid === "warn") {
    logUnmatchedOverrides(unmatchedKeys, discovered);
    return;
  }

  throw new Error(
    `Unmatched skills.overrides key(s): ${formatKeyList(unmatchedKeys)}. Verify the skill directory name or frontmatter name (discovered: ${discoveredSummary}).`,
  );
}

/**
 * Scan one or more directories for `agentskills.io` skill folders containing
 * `SKILL.md` and load each one into a validated {@link SkillSpec}.
 *
 * Each entry may be either a parent directory containing skill subfolders
 * (e.g. `"./skills"`) or a single skill folder itself (e.g.
 * `"./skills/pdf-processing"`).
 *
 * Per-skill `overrides` match by directory basename first, then by frontmatter
 * `name` (useful when a cloned folder was renamed under `validation: "lenient"`).
 * Unmatched override keys throw by default (`onInvalid: "throw"`), log a
 * warning under `onInvalid: "warn"`, and always throw when an unmatched entry
 * sets `scriptRunner: false` so a typo never silently fails open.
 *
 * @param dirOrDirs - One directory path or an array of directory paths to scan.
 * @param options - Validation mode, invalid-skill handling (`"throw"` or
 *   `"warn"`), optional per-skill `maxFiles` cap, and per-skill `overrides`.
 * @returns Loaded {@link SkillSpec} objects in deterministic directory order.
 * @throws If a root directory does not exist, a skill fails validation when
 *   `onInvalid` is `"throw"`, two discovered skills share the same `name`, or
 *   an `overrides` key does not match any discovered skill.
 *
 * @example
 * ```ts
 * import { createAgent, loadSkillsFromDir } from "@riavzon/ai";
 *
 * const skills = await loadSkillsFromDir(["./skills", "./extra-skills"], {
 *   onInvalid: "warn",
 *   overrides: {
 *     "pdf-processing": { tools: [extractPdfTool], eager: true },
 *   },
 * });
 *
 * const agent = await createAgent({
 *   model: { model: "gpt-4o-mini" },
 *   systemInstructions: "You are concise.",
 *   skills: { specs: skills },
 * });
 * ```
 */
export async function loadSkillsFromDir<TMeta = unknown>(
  dirOrDirs: string | readonly string[],
  options: LoadSkillsFromDirOptions<TMeta> = {},
): Promise<SkillSpec<TMeta>[]> {
  const dirs = typeof dirOrDirs === "string" ? [dirOrDirs] : dirOrDirs;
  const onInvalid = options.onInvalid ?? "throw";
  const overrides = options.overrides;
  const specs: SkillSpec<TMeta>[] = [];
  const seen = new Set<string>();
  const matchedOverrideKeys = new Set<string>();
  const discoveredNames: string[] = [];

  for (const rootDir of dirs) {
    const candidates = await discoverCandidateDirs(rootDir);
    for (const candidate of candidates) {
      const dirName = path.basename(candidate);
      const hasDirOverride =
        overrides !== undefined && Object.hasOwn(overrides, dirName);
      if (hasDirOverride) matchedOverrideKeys.add(dirName);

      try {
        let spec = await loadSkillFromDir<TMeta>(
          candidate,
          buildLoadOptions(
            hasDirOverride ? overrides[dirName] : undefined,
            options,
          ),
        );
        if (
          !hasDirOverride &&
          overrides !== undefined &&
          Object.hasOwn(overrides, spec.name)
        ) {
          matchedOverrideKeys.add(spec.name);
          spec = await loadSkillFromDir<TMeta>(
            candidate,
            buildLoadOptions(overrides[spec.name], options),
          );
        }
        if (seen.has(spec.name)) {
          throw new Error(
            `Duplicate skill name "${spec.name}" discovered at "${candidate}".`,
          );
        }
        seen.add(spec.name);
        discoveredNames.push(spec.name);
        specs.push(spec);
      } catch (err) {
        if (onInvalid === "warn") {
          logInvalid(candidate, err);
          continue;
        }
        throw err;
      }
    }
  }

  verifyOverridesMatched(
    overrides,
    matchedOverrideKeys,
    discoveredNames,
    onInvalid,
  );
  return specs;
}
