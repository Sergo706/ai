import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempSkillWorkspace,
  type TempSkillWorkspace,
} from "../../../test/test-utils/skillFixtures";
import { RequestAbortedError } from "../../tools/execution/errors";
import { createLocalScriptRunner } from "../index";

describe("createLocalScriptRunner", () => {
  const workspaces: TempSkillWorkspace[] = [];
  const dummyCtx = { userId: "u_1" };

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

  it("executes scripts with shell:false, stdin piping, dynamic cwd getter, SKILL_DIR, and stripped ambient env", async () => {
    const ws = await makeWorkspace();
    const cwdA = path.join(ws.rootDir, "work-a");
    const cwdB = path.join(ws.rootDir, "work-b");
    await mkdir(cwdA, { recursive: true });
    await mkdir(cwdB, { recursive: true });

    const skillDir = await ws.addSkill({
      dirName: "etl",
      skillMd: "---\nname: etl\ndescription: ETL runner test.\n---\nBody",
      files: [
        {
          path: "scripts/inspect.mjs",
          content: [
            "import fs from 'node:fs';",
            "const stdin = fs.readFileSync(0, 'utf8');",
            "console.log(JSON.stringify({",
            "  cwd: process.cwd(),",
            "  skillDir: process.env.SKILL_DIR,",
            "  custom: process.env.CUSTOM_FLAG,",
            "  secretLeaked: process.env.RIAVZON_TEST_SECRET ?? null,",
            "  args: process.argv.slice(2),",
            "  stdin,",
            "}));",
          ].join("\n"),
        },
      ],
    });

    process.env.RIAVZON_TEST_SECRET = "do-not-leak";
    let currentCwd = cwdA;
    const runner = createLocalScriptRunner({
      cwd: () => currentCwd,
      env: { CUSTOM_FLAG: "yes" },
    });

    try {
      const first = await runner(
        {
          skill: "etl",
          script: "inspect.mjs",
          skillDir,
          args: ["--query", "$(echo injected); rm -rf /"],
          stdin: '{"hello":"world"}',
        },
        dummyCtx,
      );

      expect(first.exitCode).toBe(0);
      expect(first.stderr).toBe("");
      const parsedFirst = JSON.parse(first.stdout) as Record<string, unknown>;
      expect(parsedFirst).toStrictEqual({
        cwd: await realpath(cwdA),
        skillDir: await realpath(skillDir),
        custom: "yes",
        secretLeaked: null,
        args: ["--query", "$(echo injected); rm -rf /"],
        stdin: '{"hello":"world"}',
      });

      // Dynamic cwd getter picks up `/cd` changes on the next invocation.
      currentCwd = cwdB;
      const second = await runner(
        {
          skill: "etl",
          script: "inspect.mjs",
          skillDir,
          args: [],
        },
        dummyCtx,
      );
      const parsedSecond = JSON.parse(second.stdout) as Record<string, unknown>;
      expect(parsedSecond.cwd).toBe(await realpath(cwdB));
    } finally {
      delete process.env.RIAVZON_TEST_SECRET;
    }
  });

  it("supports custom interpreter overrides, custom extensions, missing binary errors, resolveInterpreter, and shebang execution", async () => {
    const ws = await makeWorkspace();
    const skillDir = await ws.addSkill({
      dirName: "polyglot",
      skillMd:
        "---\nname: polyglot\ndescription: Custom interpreters.\n---\nBody",
      files: [
        {
          path: "scripts/custom.foo",
          content: "console.log('from-custom-ext:' + process.argv[2]);\n",
        },
        {
          path: "scripts/exec-tool",
          content:
            "#!/usr/bin/env node\nconsole.log('from-shebang:' + process.argv[2]);\n",
          mode: 0o755,
        },
        {
          path: "scripts/unknown.xyz",
          content: "echo nope\n",
        },
      ],
    });

    // 1. Register an unknown extension `.foo` mapped to `node`.
    const customRunner = createLocalScriptRunner({
      interpreters: { foo: process.execPath },
    });
    const customRes = await customRunner(
      { skill: "polyglot", script: "custom.foo", skillDir, args: ["42"] },
      dummyCtx,
    );
    expect(customRes.exitCode).toBe(0);
    expect(customRes.stdout.trim()).toBe("from-custom-ext:42");

    // 2. Wrong / nonexistent binary surfaces a clear error.
    const brokenRunner = createLocalScriptRunner({
      interpreters: { ".foo": "definitely-not-a-real-binary-xyz" },
    });
    await expect(
      brokenRunner(
        { skill: "polyglot", script: "custom.foo", skillDir, args: [] },
        dummyCtx,
      ),
    ).rejects.toThrow(
      'Failed to launch interpreter "definitely-not-a-real-binary-xyz"',
    );

    // 3. Programmatic `resolveInterpreter` with full control (`appendScriptPath: false`) and fallthrough (`null`).
    const resolverRunner = createLocalScriptRunner({
      resolveInterpreter: (req) => {
        if (req.script === "custom.foo") {
          return {
            command: process.execPath,
            args: [
              "-e",
              `console.log("resolved:" + ${JSON.stringify(req.args[0] ?? "")})`,
            ],
            appendScriptPath: false,
          };
        }
        return null;
      },
    });
    const resolvedRes = await resolverRunner(
      { skill: "polyglot", script: "custom.foo", skillDir, args: ["ok"] },
      dummyCtx,
    );
    expect(resolvedRes.stdout.trim()).toBe("resolved:ok");

    // 4. Executable `#!` shebang fallback when no extension matches.
    const shebangRes = await resolverRunner(
      { skill: "polyglot", script: "exec-tool", skillDir, args: ["bang"] },
      dummyCtx,
    );
    expect(shebangRes.exitCode).toBe(0);
    expect(shebangRes.stdout.trim()).toBe("from-shebang:bang");

    // 5. Unknown non-executable extension fails with clear guidance.
    await expect(
      resolverRunner(
        { skill: "polyglot", script: "unknown.xyz", skillDir, args: [] },
        dummyCtx,
      ),
    ).rejects.toThrow('Unsupported script extension ".xyz"');
  });

  it("enforces timeoutMs, maxOutputBytes truncation, AbortSignal, and blocks script symlink escapes", async () => {
    const ws = await makeWorkspace();
    const outsideScript = await ws.writeExternalFile(
      "evil.mjs",
      "console.log('pwned');\n",
    );
    const skillDir = await ws.addSkill({
      dirName: "limits",
      skillMd: "---\nname: limits\ndescription: Limits test.\n---\nBody",
      files: [
        {
          path: "scripts/noisy.mjs",
          content: "process.stdout.write('A'.repeat(2048));\n",
        },
        {
          path: "scripts/slow.mjs",
          content: "setTimeout(() => console.log('late'), 10_000);\n",
        },
      ],
      symlinks: [{ path: "scripts/escape.mjs", target: outsideScript }],
    });

    const truncRunner = createLocalScriptRunner({ maxOutputBytes: 32 });
    const noisyRes = await truncRunner(
      { skill: "limits", script: "noisy.mjs", skillDir, args: [] },
      dummyCtx,
    );
    expect(noisyRes.exitCode).toBe(0);
    expect(noisyRes.stdout).toBe("A".repeat(32));
    expect(noisyRes.truncated).toBe(true);

    const fastTimeoutRunner = createLocalScriptRunner({ timeoutMs: 120 });
    const timedOutRes = await fastTimeoutRunner(
      { skill: "limits", script: "slow.mjs", skillDir, args: [] },
      dummyCtx,
    );
    expect(timedOutRes.timedOut).toBe(true);

    const abortController = new AbortController();
    setTimeout(() => {
      abortController.abort();
    }, 80);
    const abortRunner = createLocalScriptRunner({ timeoutMs: 10_000 });
    await expect(
      abortRunner(
        {
          skill: "limits",
          script: "slow.mjs",
          skillDir,
          args: [],
          signal: abortController.signal,
        },
        dummyCtx,
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);

    await expect(
      truncRunner(
        { skill: "limits", script: "escape.mjs", skillDir, args: [] },
        dummyCtx,
      ),
    ).rejects.toThrow("escapes the allowed skill directory");
    await expect(
      truncRunner(
        { skill: "limits", script: "../SKILL.md", skillDir, args: [] },
        dummyCtx,
      ),
    ).rejects.toThrow('Path traversal ("..") is not allowed');
  });

  it("validates runner options, stderr truncation, direct scriptPath, pre-aborted signals, and interpreter errors", async () => {
    expect(() => createLocalScriptRunner({ timeoutMs: 0 })).toThrow(
      "timeoutMs must be a positive number",
    );
    expect(() => createLocalScriptRunner({ maxOutputBytes: 0 })).toThrow(
      "maxOutputBytes must be a positive safe integer",
    );
    expect(() =>
      createLocalScriptRunner({ interpreters: { "  ": "node" } }),
    ).toThrow("extension key must not be empty");
    expect(() =>
      createLocalScriptRunner({ interpreters: { ".py": [] } }),
    ).toThrow("must specify a non-empty command");

    const ws = await makeWorkspace();
    const skillDir = await ws.addSkill({
      dirName: "edge-runner",
      skillMd: "---\nname: edge-runner\ndescription: Edge runner.\n---\nBody",
      files: [
        {
          path: "scripts/err.mjs",
          content: "process.stderr.write('E'.repeat(1024)); process.exit(2);\n",
        },
      ],
    });

    const errRunner = createLocalScriptRunner({ maxOutputBytes: 16 });
    const errRes = await errRunner(
      {
        skill: "edge-runner",
        script: "err.mjs",
        scriptPath: path.join(skillDir, "scripts/err.mjs"),
        args: [],
      },
      dummyCtx,
    );
    expect(errRes.exitCode).toBe(2);
    expect(errRes.stderr).toBe("E".repeat(16));
    expect(errRes.truncated).toBe(true);

    await expect(
      errRunner(
        { skill: "edge-runner", script: "err.mjs", args: [] },
        dummyCtx,
      ),
    ).rejects.toThrow("neither skillDir nor scriptPath was provided");

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      errRunner(
        {
          skill: "edge-runner",
          script: "err.mjs",
          skillDir,
          args: [],
          signal: preAborted.signal,
        },
        dummyCtx,
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);

    const emptyCmdRunner = createLocalScriptRunner({
      resolveInterpreter: () => ({ command: "   " }),
    });
    await expect(
      emptyCmdRunner(
        { skill: "edge-runner", script: "err.mjs", skillDir, args: [] },
        dummyCtx,
      ),
    ).rejects.toThrow("returned an empty command");

    const appendRunner = createLocalScriptRunner({
      resolveInterpreter: () => ({ command: process.execPath, args: [] }),
    });
    const appendRes = await appendRunner(
      { skill: "edge-runner", script: "err.mjs", skillDir, args: [] },
      dummyCtx,
    );
    expect(appendRes.exitCode).toBe(2);
  });
});
