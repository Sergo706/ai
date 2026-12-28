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

function buildLoadOptions<TMeta>(
  dirPath: string,
  options: LoadSkillsFromDirOptions<TMeta>,
): LoadSkillOptions<TMeta> {
  const dirName = path.basename(dirPath);
  const override = options.overrides?.[dirName];
  return {
    ...(options.validation === undefined
      ? {}
      : { validation: options.validation }),
    ...(options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
    ...override,
  };
}

/**
 * Scan one or more directories for `agentskills.io` skill folders containing
 * `SKILL.md` and load each one into a validated {@link SkillSpec}.
 *
 * Each entry may be either a parent directory containing skill subfolders
 * (e.g. `"./skills"`) or a single skill folder itself (e.g.
 * `"./skills/pdf-processing"`).
 *
 * @param dirOrDirs - One directory path or an array of directory paths to scan.
 * @param options - Validation mode, invalid-skill handling (`"throw"` or
 *   `"warn"`), optional per-skill `maxFiles` cap, and per-skill `overrides`.
 * @returns Loaded {@link SkillSpec} objects in deterministic directory order.
 * @throws If a root directory does not exist, a skill fails validation when
 *   `onInvalid` is `"throw"`, or two discovered skills share the same `name`.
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
  const specs: SkillSpec<TMeta>[] = [];
  const seen = new Set<string>();

  for (const rootDir of dirs) {
    const candidates = await discoverCandidateDirs(rootDir);
    for (const candidate of candidates) {
      try {
        const spec = await loadSkillFromDir<TMeta>(
          candidate,
          buildLoadOptions(candidate, options),
        );
        if (seen.has(spec.name)) {
          throw new Error(
            `Duplicate skill name "${spec.name}" discovered at "${candidate}".`,
          );
        }
        seen.add(spec.name);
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

  return specs;
}
