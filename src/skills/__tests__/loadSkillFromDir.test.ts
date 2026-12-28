import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempSkillWorkspace,
  type TempSkillWorkspace,
} from "../../../test/test-utils/skillFixtures";
import { loadSkillFromDir, loadSkillsFromDir } from "../index";
import { normalizeRelativeSkillPath } from "../loader/pathSandbox";

describe("loadSkillFromDir & loadSkillsFromDir", () => {
  const workspaces: TempSkillWorkspace[] = [];

  const makeWorkspace = async (): Promise<TempSkillWorkspace> => {
    const ws = await createTempSkillWorkspace();
    workspaces.push(ws);
    return ws;
  };

  afterEach(async () => {
    while (workspaces.length > 0) {
      const ws = workspaces.pop();
      if (ws !== undefined) await ws.cleanup();
    }
  });

  it("loads SKILL.md, inventories references/assets/scripts recursively, and reads sandboxed resources", async () => {
    const ws = await makeWorkspace();
    const skillDir = await ws.addSkill({
      dirName: "pdf-processing",
      skillMd: [
        "---",
        "name: pdf-processing",
        "description: Extract and merge PDFs.",
        "license: MIT",
        "metadata:",
        "  author: team",
        "---",
        "# PDF Processing",
        "Read references/forms.md first.",
      ].join("\n"),
      files: [
        { path: "references/forms.md", content: "# Forms\nFill fields." },
        { path: "assets/nested/template.csv", content: "a,b\n1,2\n" },
        { path: "scripts/extract.py", content: "print('hi')\n" },
        { path: "references/.hidden.md", content: "secret" },
        { path: ".env", content: "API_KEY=secret" },
      ],
    });

    const spec = await loadSkillFromDir(skillDir);
    expect(spec.name).toBe("pdf-processing");
    expect(spec.description).toBe("Extract and merge PDFs.");
    expect(spec.license).toBe("MIT");
    expect(spec.metadata).toStrictEqual({ author: "team" });
    expect(spec.instructions).toBe(
      "# PDF Processing\nRead references/forms.md first.",
    );
    expect(spec.scripts).toStrictEqual(["extract.py"]);

    const listed = await spec.listResources?.();
    expect(listed?.map((e) => ({ path: e.path, kind: e.kind }))).toStrictEqual([
      { path: "assets/nested/template.csv", kind: "asset" },
      { path: "references/forms.md", kind: "reference" },
      { path: "scripts/extract.py", kind: "script" },
    ]);

    const refContent = await spec.readResource?.("references/forms.md");
    expect(refContent).toMatchObject({
      name: "references/forms.md",
      mimeType: "text/markdown",
    });
    if (refContent !== undefined && typeof refContent !== "string") {
      expect(Buffer.from(refContent.data).toString("utf8")).toBe(
        "# Forms\nFill fields.",
      );
    }

    // Readable scripts/* inspection works as text.
    const scriptContent = await spec.readResource?.("scripts/extract.py");
    expect(scriptContent).toMatchObject({
      name: "scripts/extract.py",
      mimeType: "text/x-python",
    });
  });

  it("blocks path traversal, absolute paths, null bytes, dotfiles, SKILL.md, and symlink escapes", async () => {
    const ws = await makeWorkspace();
    const secretFile = await ws.writeExternalFile(
      "outside-secret.txt",
      "TOP_SECRET",
    );
    const skillDir = await ws.addSkill({
      dirName: "sandbox-skill",
      skillMd:
        "---\nname: sandbox-skill\ndescription: Security test.\n---\nBody",
      files: [
        { path: "references/ok.txt", content: "ok" },
        { path: ".env", content: "LEAK=1" },
      ],
      symlinks: [
        { path: "references/escape.txt", target: secretFile },
        { path: "assets/escape-dir", target: path.dirname(secretFile) },
      ],
    });

    const spec = await loadSkillFromDir(skillDir);
    const listed = await spec.listResources?.();
    // Escaping symlinks are excluded from inventory too.
    expect(listed?.map((e) => e.path)).toStrictEqual(["references/ok.txt"]);

    await expect(spec.readResource?.("../outside-secret.txt")).rejects.toThrow(
      'Path traversal ("..") is not allowed',
    );
    await expect(spec.readResource?.("/etc/passwd")).rejects.toThrow(
      "must be relative",
    );
    await expect(spec.readResource?.("references/ok.txt\0.md")).rejects.toThrow(
      "null bytes",
    );
    await expect(spec.readResource?.(".env")).rejects.toThrow("hidden path");
    await expect(spec.readResource?.("SKILL.md")).rejects.toThrow(
      "Use load_skill instead",
    );
    await expect(spec.readResource?.("references/escape.txt")).rejects.toThrow(
      "escapes the allowed skill directory",
    );
    await expect(
      spec.readResource?.("assets/escape-dir/outside-secret.txt"),
    ).rejects.toThrow("escapes the allowed skill directory");

    // Escaping symlink for the `references` directory itself is skipped cleanly.
    const dirEscape = await ws.addSkill({
      dirName: "dir-escape",
      skillMd:
        "---\nname: dir-escape\ndescription: Escaping bucket dir.\n---\nBody",
      symlinks: [{ path: "references", target: path.dirname(secretFile) }],
    });
    const loadedDirEscape = await loadSkillFromDir(dirEscape);
    expect(loadedDirEscape.listResources).toBe(undefined);
    expect(loadedDirEscape.readResource).toBe(undefined);
  });

  it("defaults maxFiles to Infinity and enforces explicit finite maxFiles caps", async () => {
    const ws = await makeWorkspace();
    const files = Array.from({ length: 6 }, (_, i) => ({
      path: `references/doc-${String(i)}.md`,
      content: `Doc ${String(i)}`,
    }));
    const skillDir = await ws.addSkill({
      dirName: "many-files",
      skillMd:
        "---\nname: many-files\ndescription: Many references.\n---\nBody",
      files,
    });

    const unlimited = await loadSkillFromDir(skillDir);
    expect((await unlimited.listResources?.())?.length).toBe(6);

    await expect(loadSkillFromDir(skillDir, { maxFiles: 3 })).rejects.toThrow(
      "exceeds maxFiles limit (3)",
    );
    await expect(loadSkillFromDir(skillDir, { maxFiles: -1 })).rejects.toThrow(
      "maxFiles must be a non-negative safe integer or Infinity",
    );
  });

  it("discovers multiple skills via loadSkillsFromDir with overrides, single-skill dir support, and onInvalid warn", async () => {
    const ws = await makeWorkspace();
    await ws.addSkill({
      dirName: "alpha",
      skillMd: "---\nname: alpha\ndescription: Alpha skill.\n---\nAlpha body",
    });
    const betaDir = await ws.addSkill({
      dirName: "beta",
      skillMd: "---\nname: beta\ndescription: Beta skill.\n---\nBeta body",
    });
    await ws.addSkill({
      dirName: "broken",
      skillMd: "---\nname: INVALID_NAME\ndescription: Broken.\n---\nBody",
    });

    await expect(loadSkillsFromDir(ws.rootDir)).rejects.toThrow(
      "Invalid SKILL.md frontmatter",
    );

    const loaded = await loadSkillsFromDir(ws.rootDir, {
      onInvalid: "warn",
      overrides: {
        beta: { eager: true },
      },
    });
    expect(loaded.map((s) => ({ name: s.name, eager: s.eager }))).toStrictEqual(
      [
        { name: "alpha", eager: undefined },
        { name: "beta", eager: true },
      ],
    );

    // Passing a single skill directory directly also works.
    const single = await loadSkillsFromDir(betaDir);
    expect(single.map((s) => s.name)).toStrictEqual(["beta"]);

    // Duplicate names across two scan entries throw in default mode.
    await expect(
      loadSkillsFromDir([ws.rootDir, betaDir], { onInvalid: "warn" }),
    ).resolves.toHaveLength(2);
    await expect(loadSkillsFromDir([betaDir, betaDir])).rejects.toThrow(
      'Duplicate skill name "beta"',
    );
  });

  it("normalizes leading ./ and rejects Windows drive prefixes, interior dot, and empty segments", () => {
    expect(normalizeRelativeSkillPath("references\\guide.md")).toBe(
      "references/guide.md",
    );
    expect(normalizeRelativeSkillPath("./references/guide.md")).toBe(
      "references/guide.md",
    );
    expect(normalizeRelativeSkillPath("././assets/a.txt")).toBe("assets/a.txt");
    expect(() => normalizeRelativeSkillPath("C:/Windows/win.ini")).toThrow(
      "must be relative",
    );
    expect(() => normalizeRelativeSkillPath("references//guide.md")).toThrow(
      "Invalid segment",
    );
    expect(() => normalizeRelativeSkillPath("references/./guide.md")).toThrow(
      "Invalid segment",
    );
    expect(() => normalizeRelativeSkillPath("./")).toThrow("Invalid segment");
    expect(() => normalizeRelativeSkillPath("   ")).toThrow(
      "must not be empty",
    );
  });

  it("handles missing dirs, file-not-dir errors, non-file resource reads, and MIME fallbacks", async () => {
    const ws = await makeWorkspace();
    const plainFile = await ws.writeExternalFile("not-a-dir.txt", "hi");
    const missingDir = path.join(ws.rootDir, "does-not-exist");

    await expect(loadSkillFromDir(missingDir)).rejects.toThrow(
      "does not exist",
    );
    await expect(loadSkillFromDir(plainFile)).rejects.toThrow(
      "not a directory",
    );
    await expect(loadSkillsFromDir(missingDir)).rejects.toThrow(
      "does not exist",
    );
    await expect(loadSkillsFromDir(plainFile)).rejects.toThrow(
      "not a directory",
    );

    const noSkillMd = await ws.addSkill({ dirName: "empty-dir" });
    await expect(loadSkillFromDir(noSkillMd)).rejects.toThrow("was not found");

    const skillDir = await ws.addSkill({
      dirName: "mime-skill",
      skillMd: "---\nname: mime-skill\ndescription: MIME checks.\n---\nBody",
      files: [
        { path: "references/README", content: "plain utf8 text without ext" },
        {
          path: "assets/rawblob",
          content: Buffer.from([0x00, 0x01, 0x02, 0xff]),
        },
        { path: "references/sub/doc.txt", content: "nested" },
      ],
    });
    // Hidden dir under skills root is ignored by loadSkillsFromDir.
    await ws.addSkill({
      dirName: ".ignored",
      skillMd: "---\nname: ignored\ndescription: skip\n---\n",
    });

    const loaded = await loadSkillFromDir(skillDir);
    const readme = await loaded.readResource?.("references/README");
    expect(readme).toMatchObject({ mimeType: "text/plain" });
    const rawBlob = await loaded.readResource?.("assets/rawblob");
    expect(rawBlob).toMatchObject({ mimeType: "application/octet-stream" });

    await expect(loaded.readResource?.("references/sub")).rejects.toThrow(
      "not a regular file",
    );
    await expect(
      loaded.readResource?.("references/missing.md"),
    ).rejects.toThrow("was not found");

    const discovered = await loadSkillsFromDir(ws.rootDir);
    expect(discovered.map((s) => s.name)).toStrictEqual(["mime-skill"]);
  });

  it("inventories and reads root sibling files and custom subdirectories as kind 'other' without marking them runnable scripts", async () => {
    const ws = await makeWorkspace();
    const secretFile = await ws.writeExternalFile(
      "external-secret.md",
      "NO_ACCESS",
    );
    const skillDir = await ws.addSkill({
      dirName: "remotion-maps",
      skillMd: [
        "---",
        "name: remotion-maps",
        "description: Create map videos with custom technique folders.",
        "---",
        "Read 3d.md or techniques/cesium/TECHNIQUE.md.",
      ].join("\n"),
      files: [
        { path: "3d.md", content: "# 3D Rules\nUse WebGL carefully." },
        {
          path: "techniques/cesium/TECHNIQUE.md",
          content: "# CesiumJS\nUse 3D Tiles.",
        },
        {
          path: "techniques/cesium/assets/CesiumFlythrough.tsx",
          content: "export const Flythrough = () => null;\n",
        },
        {
          path: "techniques/scripts/helper.py",
          content: "print('not a top-level script')\n",
        },
        { path: "techniques/.hidden.md", content: "ignored" },
        { path: ".secret-root.md", content: "ignored" },
      ],
      symlinks: [
        { path: "escape-root.md", target: secretFile },
        { path: "techniques/escape-dir", target: path.dirname(secretFile) },
      ],
    });

    const spec = await loadSkillFromDir(skillDir);
    expect(spec.scripts).toBe(undefined);

    const listed = await spec.listResources?.();
    expect(listed?.map((e) => ({ path: e.path, kind: e.kind }))).toStrictEqual([
      { path: "3d.md", kind: "other" },
      { path: "techniques/cesium/assets/CesiumFlythrough.tsx", kind: "other" },
      { path: "techniques/cesium/TECHNIQUE.md", kind: "other" },
      { path: "techniques/scripts/helper.py", kind: "other" },
    ]);

    const rootSibling = await spec.readResource?.("./3d.md");
    expect(rootSibling).toMatchObject({
      name: "3d.md",
      mimeType: "text/markdown",
    });
    if (rootSibling !== undefined && typeof rootSibling !== "string") {
      expect(Buffer.from(rootSibling.data).toString("utf8")).toBe(
        "# 3D Rules\nUse WebGL carefully.",
      );
    }

    const customNested = await spec.readResource?.(
      "techniques/cesium/TECHNIQUE.md",
    );
    expect(customNested).toMatchObject({
      name: "techniques/cesium/TECHNIQUE.md",
      mimeType: "text/markdown",
    });
    if (customNested !== undefined && typeof customNested !== "string") {
      expect(Buffer.from(customNested.data).toString("utf8")).toBe(
        "# CesiumJS\nUse 3D Tiles.",
      );
    }

    await expect(spec.readResource?.("escape-root.md")).rejects.toThrow(
      "escapes the allowed skill directory",
    );
    await expect(
      spec.readResource?.("techniques/escape-dir/external-secret.md"),
    ).rejects.toThrow("escapes the allowed skill directory");
    await expect(spec.readResource?.("techniques/.hidden.md")).rejects.toThrow(
      "hidden path",
    );
    await expect(spec.readResource?.(".secret-root.md")).rejects.toThrow(
      "hidden path",
    );

    // maxFiles applies across root sibling and custom-directory "other" files too.
    await expect(loadSkillFromDir(skillDir, { maxFiles: 2 })).rejects.toThrow(
      "exceeds maxFiles limit (2)",
    );
  });

  it("matches overrides by frontmatter name in lenient mode and guards against unmatched override typos", async () => {
    const ws = await makeWorkspace();
    await ws.addSkill({
      dirName: "claude-remotion-skill-main",
      skillMd: [
        "---",
        "name: remotion-video",
        "description: Build programmatic videos.",
        "---",
        "Render scenes carefully.",
      ].join("\n"),
    });
    await ws.addSkill({
      dirName: "broken-untrusted",
      skillMd: "---\nname: broken-untrusted\n---\nMissing description.",
    });

    // Matches by frontmatter name when the cloned folder was renamed (lenient mode).
    const byFrontmatter = await loadSkillsFromDir(ws.rootDir, {
      validation: "lenient",
      onInvalid: "warn",
      overrides: {
        "remotion-video": { eager: true, scriptRunner: false },
        // Directory that exists on disk and gets skipped under onInvalid: "warn" must not false-throw.
        "broken-untrusted": { scriptRunner: false },
      },
    });
    expect(
      byFrontmatter.map((s) => ({
        name: s.name,
        eager: s.eager,
        scriptRunner: s.scriptRunner,
      })),
    ).toStrictEqual([
      { name: "remotion-video", eager: true, scriptRunner: false },
    ]);

    // Unmatched non-security override throws under default onInvalid: "throw".
    await expect(
      loadSkillsFromDir(path.join(ws.rootDir, "claude-remotion-skill-main"), {
        validation: "lenient",
        overrides: {
          "remotion-vid": { eager: true },
        },
      }),
    ).rejects.toThrow(
      'Unmatched skills.overrides key(s): "remotion-vid". Verify the skill directory name or frontmatter name',
    );

    // Unmatched non-security override warns and succeeds under onInvalid: "warn".
    const warned = await loadSkillsFromDir(ws.rootDir, {
      validation: "lenient",
      onInvalid: "warn",
      overrides: {
        "remotion-vid": { eager: true },
      },
    });
    expect(warned.map((s) => s.name)).toStrictEqual(["remotion-video"]);

    // Unmatched scriptRunner: false ALWAYS throws even under onInvalid: "warn" (never fail open).
    await expect(
      loadSkillsFromDir(ws.rootDir, {
        validation: "lenient",
        onInvalid: "warn",
        overrides: {
          "third-party-typo": { scriptRunner: false },
        },
      }),
    ).rejects.toThrow(
      'Unmatched skills.overrides key(s) setting scriptRunner: false: "third-party-typo". Refusing to fail open',
    );
  });
});
