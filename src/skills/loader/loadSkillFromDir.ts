import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { exists } from "@riavzon/utils/server";
import { getConfiguration } from "../../config/config";
import { isSupportedDocOrText } from "../../utils/isTextFile";
import { parseSkillMarkdown } from "../parser/validateSpec";
import type {
  LoadSkillOptions,
  SkillResourceContent,
  SkillResourceEntry,
  SkillResourceKind,
  SkillSpec,
} from "../types";
import { isInsideRoot, resolveSandboxedFile } from "./pathSandbox";

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "text/plain",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/plain",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".jsx": "text/plain",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".zsh": "text/x-shellscript",
  ".sql": "text/plain",
  ".graphql": "text/plain",
  ".gql": "text/plain",
  ".pdf": "application/pdf",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
};

const RESOURCE_BUCKETS: readonly { dir: string; kind: SkillResourceKind }[] = [
  { dir: "references", kind: "reference" },
  { dir: "assets", kind: "asset" },
  { dir: "scripts", kind: "script" },
];

const SKILL_RELOADER_SYMBOL = Symbol.for("@riavzon/ai.skillReloader");

type ReloadableSkillSpec<TMeta> = SkillSpec<TMeta> & {
  [SKILL_RELOADER_SYMBOL]?: () => Promise<SkillSpec<TMeta>>;
};

/** Re-read a `loadSkillFromDir`-produced spec from disk; returns programmatic specs as-is. */
export async function reloadSkillSpec<TMeta>(
  spec: SkillSpec<TMeta>,
): Promise<SkillSpec<TMeta>> {
  const reload = (spec as ReloadableSkillSpec<TMeta>)[SKILL_RELOADER_SYMBOL];
  return reload === undefined ? spec : await reload();
}

function validateMaxFiles(maxFiles: number): void {
  if (
    maxFiles !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(maxFiles) || maxFiles < 0)
  ) {
    throw new RangeError(
      `loadSkillFromDir: maxFiles must be a non-negative safe integer or Infinity, received ${String(maxFiles)}.`,
    );
  }
}

function logWarn(obj: Record<string, unknown>, msg: string): void {
  try {
    getConfiguration().logger.warn(obj, msg);
  } catch {}
}

function hasHiddenSegment(normalizedPath: string): boolean {
  return normalizedPath.split("/").some((segment) => segment.startsWith("."));
}

export async function inferResourceMime(
  filePath: string,
  buffer: Buffer,
): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();
  if (Object.hasOwn(EXTENSION_MIME_MAP, ext)) return EXTENSION_MIME_MAP[ext];
  if (await isSupportedDocOrText(buffer)) return "text/plain";
  return "application/octet-stream";
}

async function collectBucketFiles(args: {
  rootRealPath: string;
  bucketDir: string;
  kind: SkillResourceKind;
  maxFiles: number;
  entries: SkillResourceEntry[];
  visitedDirs: Set<string>;
}): Promise<void> {
  const { rootRealPath, bucketDir, kind, maxFiles, entries, visitedDirs } =
    args;
  const startPath = path.join(rootRealPath, bucketDir);
  if (!(await exists(startPath))) return;

  let startReal: string;
  try {
    startReal = await realpath(startPath);
  } catch {
    return;
  }
  if (!isInsideRoot(rootRealPath, startReal)) {
    logWarn(
      { bucketDir, startReal },
      "[skills] Skipping resource directory symlink escaping skill root",
    );
    return;
  }

  const startStat = await stat(startReal);
  if (!startStat.isDirectory()) return;

  const walk = async (dirReal: string, relPrefix: string): Promise<void> => {
    if (visitedDirs.has(dirReal)) return;
    visitedDirs.add(dirReal);

    const dirents = await readdir(dirReal, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (dirent.name.startsWith(".")) continue;

      const childPath = path.join(dirReal, dirent.name);
      const childRel = `${relPrefix}/${dirent.name}`;
      let childReal: string;
      try {
        childReal = await realpath(childPath);
      } catch {
        continue;
      }

      if (!isInsideRoot(rootRealPath, childReal)) {
        logWarn(
          { path: childRel },
          "[skills] Skipping symlink escaping skill root",
        );
        continue;
      }

      const childStat = await stat(childReal);
      if (childStat.isDirectory()) {
        await walk(childReal, childRel);
      } else if (childStat.isFile()) {
        if (entries.length >= maxFiles) {
          throw new Error(
            `Skill directory "${rootRealPath}" exceeds maxFiles limit (${String(maxFiles)}).`,
          );
        }
        entries.push({
          path: childRel,
          kind,
          bytes: childStat.size,
        });
      }
    }
  };

  await walk(startReal, bucketDir);
}

/**
 * Load a single `agentskills.io` skill directory containing `SKILL.md` and
 * optional `references/`, `assets/`, and `scripts/` subdirectories.
 *
 * - Parses and validates frontmatter against the `agentskills.io` specification.
 * - Inventories `references/`, `assets/`, and `scripts/` recursively (with
 *   `maxFiles` defaulting to `Infinity`).
 * - Attaches a symlink-safe `readResource()` sandbox confined strictly inside
 *   the canonical skill directory (blocking `..`, absolute paths, dotfiles,
 *   and symlink escapes).
 * - Merges optional host-supplied native `ToolSpec`s and `scriptRunner`.
 *
 * @param dirPath - Path to the skill directory containing `SKILL.md`.
 * @param options - Optional native tools, eager flag, script runner override,
 *   validation mode (`"strict"` or `"lenient"`), and resource file cap.
 * @returns A validated {@link SkillSpec} ready for `createAgent({ skills })`
 *   or `createSkillToolset()`.
 * @throws If `dirPath` or `SKILL.md` does not exist, frontmatter fails
 *   validation, or a finite `maxFiles` limit is exceeded.
 *
 * @example
 * ```ts
 * import { createAgent, loadSkillFromDir } from "@riavzon/ai";
 *
 * const pdfSkill = await loadSkillFromDir("./skills/pdf-processing", {
 *   tools: [extractPdfTool, mergePdfTool],
 *   scriptRunner: false, // disable bundled scripts for this skill
 * });
 *
 * const agent = await createAgent({
 *   model: { model: "gpt-4o-mini" },
 *   systemInstructions: "You are concise.",
 *   skills: { specs: [pdfSkill] },
 * });
 * ```
 */
export async function loadSkillFromDir<TMeta = unknown>(
  dirPath: string,
  options: LoadSkillOptions<TMeta> = {},
): Promise<SkillSpec<TMeta>> {
  const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY;
  validateMaxFiles(maxFiles);

  const resolvedInput = path.resolve(dirPath);
  if (!(await exists(resolvedInput))) {
    throw new Error(`Skill directory does not exist: "${resolvedInput}".`);
  }

  const rootRealPath = await realpath(resolvedInput);
  const rootStat = await stat(rootRealPath);
  if (!rootStat.isDirectory()) {
    throw new Error(`Skill path is not a directory: "${resolvedInput}".`);
  }

  const { filePath: skillMdPath } = await resolveSandboxedFile(
    rootRealPath,
    "SKILL.md",
  );
  const rawMarkdown = await readFile(skillMdPath, "utf8");
  const parsed = parseSkillMarkdown(rawMarkdown, {
    dirName: path.basename(resolvedInput),
    validation: options.validation ?? "strict",
  });

  const entries: SkillResourceEntry[] = [];
  const visitedDirs = new Set<string>([rootRealPath]);
  for (const bucket of RESOURCE_BUCKETS) {
    await collectBucketFiles({
      rootRealPath,
      bucketDir: bucket.dir,
      kind: bucket.kind,
      maxFiles,
      entries,
      visitedDirs,
    });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));

  const scripts = entries
    .filter((entry) => entry.kind === "script")
    .map((entry) => entry.path.slice("scripts/".length));

  const readResource = async (
    relativePath: string,
  ): Promise<SkillResourceContent> => {
    const { filePath, normalizedPath } = await resolveSandboxedFile(
      rootRealPath,
      relativePath,
    );
    if (hasHiddenSegment(normalizedPath)) {
      throw new Error(
        `Access to hidden path "${normalizedPath}" inside skill "${parsed.name}" is not allowed.`,
      );
    }
    if (normalizedPath === "SKILL.md") {
      throw new Error(
        `Use load_skill instead of read_skill_resource to read "SKILL.md" for "${parsed.name}".`,
      );
    }
    const data = await readFile(filePath);
    const mimeType = await inferResourceMime(filePath, data);
    return {
      data,
      name: normalizedPath,
      mimeType,
    };
  };

  const spec: SkillSpec<TMeta> = {
    name: parsed.name,
    description: parsed.description,
    instructions: parsed.instructions,
    rootDir: rootRealPath,
    ...(parsed.license === undefined ? {} : { license: parsed.license }),
    ...(parsed.compatibility === undefined
      ? {}
      : { compatibility: parsed.compatibility }),
    ...(parsed.metadata === undefined ? {} : { metadata: parsed.metadata }),
    ...(parsed.allowedTools === undefined
      ? {}
      : { allowedTools: parsed.allowedTools }),
    ...(options.eager === undefined ? {} : { eager: options.eager }),
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    ...(options.scriptRunner === undefined
      ? {}
      : { scriptRunner: options.scriptRunner }),
    ...(entries.length > 0
      ? {
          listResources: () => entries,
          readResource,
        }
      : {}),
    ...(scripts.length > 0 ? { scripts } : {}),
  };

  Object.defineProperty(spec, SKILL_RELOADER_SYMBOL, {
    value: () => loadSkillFromDir(dirPath, options),
    enumerable: false,
    configurable: false,
  });

  return spec;
}
