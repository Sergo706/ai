import type { ToolMediaOutput } from "../tools/toolResult";
import { reloadSkillSpec } from "./loader/loadSkillFromDir";
import { loadSkillsFromDir } from "./loader/loadSkillsFromDir";
import { validateSkillSpec } from "./parser/validateSpec";
import { parseSkillResource } from "./resources/parseSkillResource";
import { buildCatalogEntry } from "./bindTurnSkills";
import { validateSkillToolSpecs } from "./tools/buildSkillTools";
import { RESERVED_SKILL_TOOL_NAMES } from "./tools/definitions";
import type {
  SkillCatalogEntry,
  SkillOptions,
  SkillSpec,
  SkillToolset,
} from "./types";

/**
 * Load, validate, and assemble a {@link SkillToolset} from inline `specs` and
 * optional local `dirs`.
 *
 * Mirrors `createMcpToolset`: `specs` and `catalog` are updated in place when
 * `refresh()` re-scans `dirs` from disk, so callers holding references observe
 * the latest definitions without rebuilding the toolset.
 *
 * @param options - Skill specs, directories, runner, resource parser limits,
 *   and validation settings.
 * @param globalToolNames - Optional set of already-registered agent tool names
 *   checked for static collisions with skill tools and built-in skill tools.
 * @returns A ready {@link SkillToolset} exposing `specs`, `catalog`, `get()`,
 *   `readResource()`, and `refresh()`.
 * @throws If any skill fails validation, two skills share a name, or a static
 *   skill tool collides with a reserved/global tool or conflicting definition.
 *
 * @example
 * ```ts
 * import { createSkillToolset, createLocalScriptRunner } from "@riavzon/ai";
 *
 * const toolset = await createSkillToolset({
 *   dirs: ["./skills"],
 *   scriptRunner: createLocalScriptRunner({ cwd: process.cwd() }),
 * });
 *
 * console.log(toolset.catalog.map((skill) => skill.name));
 * const guide = await toolset.readResource("pdf-processing", "references/forms.md");
 * ```
 */
export async function createSkillToolset<TMeta = unknown>(
  options: SkillOptions<TMeta>,
  globalToolNames: ReadonlySet<string> = new Set(),
): Promise<SkillToolset<TMeta>> {
  const specs: SkillSpec<TMeta>[] = [];
  const catalog: SkillCatalogEntry[] = [];
  const byName = new Map<string, SkillSpec<TMeta>>();
  const defaultEager = (options.mode ?? "on-demand") === "eager";

  const loadAll = async (reloadSpecs: boolean): Promise<void> => {
    for (const globalName of globalToolNames) {
      if (RESERVED_SKILL_TOOL_NAMES.has(globalName)) {
        throw new Error(
          `Tool name "${globalName}" in AgentConfig collides with a built-in skill tool name.`,
        );
      }
    }

    const loaded: SkillSpec<TMeta>[] = [];
    const seen = new Set<string>();

    for (const rawSpec of options.specs ?? []) {
      const spec = reloadSpecs ? await reloadSkillSpec(rawSpec) : rawSpec;
      validateSkillSpec(spec, options.validation ?? "strict");
      if (seen.has(spec.name)) {
        throw new Error(`Duplicate skill name "${spec.name}" in SkillOptions.`);
      }
      seen.add(spec.name);
      loaded.push(spec);
    }

    if (options.dirs !== undefined && options.dirs.length > 0) {
      const fromDirs = await loadSkillsFromDir<TMeta>(options.dirs, {
        ...(options.validation === undefined
          ? {}
          : { validation: options.validation }),
        ...(options.onInvalid === undefined
          ? {}
          : { onInvalid: options.onInvalid }),
        ...(options.maxFiles === undefined
          ? {}
          : { maxFiles: options.maxFiles }),
        ...(options.overrides === undefined
          ? {}
          : { overrides: options.overrides }),
      });

      for (const spec of fromDirs) {
        if (seen.has(spec.name)) {
          throw new Error(
            `Duplicate skill name "${spec.name}" found in SkillOptions.dirs and SkillOptions.specs.`,
          );
        }
        seen.add(spec.name);
        loaded.push(spec);
      }
    }

    const staticToolGroups = loaded
      .filter((spec) => Array.isArray(spec.tools) && spec.tools.length > 0)
      .map((spec) => ({
        name: spec.name,
        tools: spec.tools as readonly NonNullable<
          Exclude<SkillSpec<TMeta>["tools"], (...args: never[]) => unknown>
        >[number][],
      }));

    validateSkillToolSpecs(staticToolGroups, globalToolNames);

    // Mutate in place so callers holding references observe `refresh()`.
    specs.length = 0;
    specs.push(...loaded);

    byName.clear();
    catalog.length = 0;
    for (const spec of loaded) {
      byName.set(spec.name, spec);
      catalog.push(
        buildCatalogEntry(spec, options.scriptRunner, false, defaultEager),
      );
    }
  };

  await loadAll(false);

  return {
    specs,
    catalog,
    get(name: string): SkillSpec<TMeta> | undefined {
      return byName.get(name);
    },
    async readResource(
      skillName: string,
      relativePath: string,
      signal?: AbortSignal,
    ): Promise<string | ToolMediaOutput> {
      const spec = byName.get(skillName);
      if (spec === undefined) {
        throw new Error(`Unknown skill "${skillName}".`);
      }
      if (spec.readResource === undefined) {
        throw new Error(
          `Skill "${skillName}" does not expose any readable resources.`,
        );
      }
      const raw = await spec.readResource(relativePath);
      return parseSkillResource(
        relativePath,
        raw,
        options.resourceParsers,
        signal,
      );
    },
    refresh: () => loadAll(true),
  };
}
