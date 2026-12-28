/**
 * Agent Skills API (`agentskills.io`): load local `SKILL.md` directories,
 * attach optional native tools or opt-in script runners, and bind skills into
 * `createAgent()` or standalone `executeToolLoop()` runs.
 *
 * @example
 * ```ts
 * import {
 *   createAgent,
 *   createLocalScriptRunner,
 *   loadSkillFromDir,
 * } from "@riavzon/ai";
 *
 * const pdfSkill = await loadSkillFromDir("./skills/pdf-processing", {
 *   tools: [extractPdfTool],
 * });
 *
 * const agent = await createAgent({
 *   model: { model: "gpt-4o-mini" },
 *   systemInstructions: "You are concise.",
 *   skills: {
 *     specs: [pdfSkill],
 *     dirs: ["./skills/community"],
 *     scriptRunner: createLocalScriptRunner({ cwd: process.cwd() }),
 *   },
 * });
 * ```
 */
export { createSkillToolset } from "./createSkillToolset";
export { bindTurnSkills } from "./bindTurnSkills";
export { loadSkillFromDir } from "./loader/loadSkillFromDir";
export { loadSkillsFromDir } from "./loader/loadSkillsFromDir";
export { createLocalScriptRunner } from "./runner/localScriptRunner";
export type * from "./types";
