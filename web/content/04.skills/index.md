---
title: Agent Skills
description: Teach agents domain playbooks, reference files, helper scripts, and specialized tools on demand using the open agentskills.io SKILL.md format.
navigation:
  icon: i-lucide-book-marked
seo:
  title: Agent Skills & Progressive Disclosure — Riavzon AI
  description: Equip @riavzon/ai agents with reusable SKILL.md folders, progressive on-demand disclosure, sandboxed reference files, dynamic tools, and opt-in script runners.
---

As an AI agent grows from a demo into a real product, its system prompt usually turns into a dumping ground. You paste in SQL style rules, PDF formatting playbooks, brand tone guides, deployment checklists, and thirty specialized tool definitions. Every single user message — even `"Hello"` — then pays for thousands of prompt tokens, and the model gets worse at following rules because unrelated instructions compete for its attention.

**Agent Skills** solve that problem through **progressive disclosure**. Following the open [Agent Skills specification](https://agentskills.io/specification), a skill packages one focused capability into a folder containing a `SKILL.md` playbook plus optional `references/` documents, `assets/` templates or images, `scripts/` utilities, and `@riavzon/ai` [`ToolSpec`](/tools/custom-tools) tools.

In the default `"on-demand"`{lang="ts-type"} mode, `@riavzon/ai` shows the model only a short catalog of skill names and one-sentence descriptions. When a user request actually needs a skill, the model calls `load_skill` to pull in that skill's full instructions and unlock its files, scripts, and tools for the rest of the task.

## Choose between Skills, Custom Tools, MCP, and RAG

All four features can run side by side on the same [`createAgent()`](/agents) instance, and each one handles a distinct job:

| Capability | Config key | What it gives the model | When it loads | Best for |
| --- | --- | --- | --- | --- |
| **Agent Skills** | `skills` | Step-by-step domain instructions, bundled reference files, helper scripts, and skill-specific tools | On demand when triggered, or upfront in `"eager"`{lang="ts-type"} mode | Repeatable workflows, coding or writing playbooks, domain checklists, and grouping specialized tools so they do not clutter every turn |
| **[Custom Tools](/tools/custom-tools)** | `tools.specs` | Typed TypeScript functions running inside your Node.js app | Advertised on every turn | Calling your database, internal services, billing APIs, or authenticated business logic |
| **[MCP Servers](/tools/mcp-tools)** | `tools.mcp` | External tools, resources, and prompts over HTTP or local `stdio` | Advertised on every turn | Plugging in shared company tool servers or third-party integrations such as GitHub, Slack, or browser automation |
| **[RAG](/rag)** | `search_db` | Relevant chunks searched across thousands of stored documents | Queried dynamically by similarity | Large or frequently changing knowledge bases such as customer uploads, help centers, or product catalogs |

::tip
Skills, `ToolSpec` tools, and MCP servers compose directly. You can attach custom `ToolSpec` definitions — or `specs` from [`createMcpToolset()`](/api-reference/mcp#createmcptoolset) — to a skill loaded with [`loadSkillFromDir()`](/api-reference/skills#loadskillfromdir) so the model receives the domain rules and specialized tools only when that workflow activates. See [Scope heavy MCP servers to a skill](/skills/resources-and-dynamic-tools#scope-heavy-mcp-servers-to-a-skill).
::

## Add skills to an agent

Point `skills.dirs` at a folder of `SKILL.md` directories, pass pre-loaded [`SkillSpec`](/api-reference/skills#skillspec) objects in `skills.specs`, or combine both. Script execution stays completely off unless you attach an explicit runner such as [`createLocalScriptRunner()`](/api-reference/skills#createlocalscriptrunner):

```ts [src/skilled-agent.ts]
import {
  createAgent,
  createLocalScriptRunner,
  loadSkillFromDir,
} from "@riavzon/ai";
import { renderPdfTool } from "./tools/renderPdfTool";

// Load one skill explicitly so you can attach native TypeScript tools to it
const invoiceSkill = await loadSkillFromDir("./skills/invoice-auditor", {
  tools: [renderPdfTool],
});

export const agent = await createAgent({
  model: {
    model: "gpt-4o",
    tools: {
      maxRounds: 8,
      // Optional: let vision models inspect PNG and JPEG assets inside skills
      media: { images: { enabled: true } },
    },
  },
  systemInstructions:
    "You are an operations assistant. Load matching skills before starting specialized workflows.",
  skills: {
    mode: "on-demand",
    specs: [invoiceSkill],
    dirs: ["./skills/shared"],
    // Optional: allow activated skills to run bundled scripts/ utilities
    scriptRunner: createLocalScriptRunner({ cwd: process.cwd() }),
  },
  conversation: { persist: true },
});
```

On Turn 1, the model sees only a compact `<available_skills>`{lang="xml"} list and the built-in `load_skill` tool. `renderPdfTool`, `read_skill_resource`, and `run_skill_script` stay hidden until the model activates a skill that uses them.

## What `@riavzon/ai` handles automatically

- **Stateless with zero extra packages:** Skills require no database and no extra dependencies. They parse `SKILL.md` frontmatter, sandbox relative paths, and — when conversation persistence is enabled — reconstruct active skills across turns from existing conversation history.
- **Progressive tool visibility:** Built-in helpers like `read_skill_resource` and `run_skill_script`, along with skill-attached `ToolSpec` tools, appear in the model's tool schema only after a skill that uses them becomes active.
- **Path and symlink sandboxing:** Bundled file reads and script runs resolve canonical real paths and reject `..`{color="error"} segments, absolute paths, dotfiles, and symlinks pointing outside the skill folder.
- **Safe multimodal parsing:** Bundled PDFs, spreadsheets, Markdown files, audio clips, and images run through the same attachment parsers as user uploads, keeping text-only models safe when image delivery is disabled.
- **Compaction and cache awareness:** Rolling [History Compaction](/agents/compaction), the mid-turn [Context Management](/agents/context-management) guard, and [Semantic Caching](/agents/semantic-caching) coordinate with active skills automatically.

## Explore Agent Skills guides

::card-group
  :::card{icon="i-lucide-folder-open" title="Authoring & Loading Skills" to="/skills/authoring-and-loading-skills"}
  Structure `SKILL.md` folders, write effective frontmatter, validate third-party skills, define inline specs, and hot-reload changes with `agent.skills.refresh()`.
  :::

  :::card{icon="i-lucide-sliders" title="Modes & Discovery" to="/skills/modes-and-discovery"}
  Compare `"on-demand"` and `"eager"` modes, choose how skills are advertised, and inspect the exact XML prompts and runtime notes sent to the model.
  :::

  :::card{icon="i-lucide-git-pull-request" title="Turn Overrides" to="/skills/turn-overrides"}
  Power `/skill` commands, filter or inject skills per request with `ChatInput.skills`, and see how compaction and semantic caching coordinate across turns.
  :::

  :::card{icon="i-lucide-files" title="Resources & Dynamic Tools" to="/skills/resources-and-dynamic-tools"}
  Bundle `references/` docs and `assets/` images or templates, forward skill images to vision models, and unlock native `ToolSpec` tools per skill.
  :::

  :::card{icon="i-lucide-terminal" title="Scripts & Security" to="/skills/scripts-and-security"}
  Run bundled Python, Node.js, or Bash utilities safely with `createLocalScriptRunner()`, dynamic working directories, interpreter overrides, and trust boundaries.
  :::

  :::card{icon="i-lucide-cpu" title="Standalone Skill Loop" to="/skills/standalone-skill-loop"}
  Wire `createSkillToolset()`, `bindTurnSkills()`, and `resolveRoundTools` directly into `executeToolLoop()` without `createAgent()`.
  :::

  :::card{icon="i-lucide-rocket" title="Skills-Enabled Agent Example" to="/examples/skills-enabled-agent"}
  Copy a complete runnable multi-file project combining `SKILL.md`, references, scripts, unlocked tools, slash-command activation, and live reload.
  :::
::
