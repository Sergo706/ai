import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** File definition written inside a temporary test skill directory. */
export interface SkillFixtureFile {
  /** Relative POSIX path inside the skill directory, e.g. `"references/guide.md"`. */
  path: string;
  /** UTF-8 string or raw binary bytes. */
  content: string | Buffer;
  /** Optional POSIX mode bits (for example `0o755` for executable shebang scripts). */
  mode?: number;
}

/** Symlink definition created inside a temporary test skill directory. */
export interface SkillFixtureSymlink {
  /** Relative POSIX path of the symlink inside the skill directory. */
  path: string;
  /** Target path (absolute or relative). */
  target: string;
}

/** Specification for creating a temporary `SKILL.md` fixture directory. */
export interface SkillFixtureSpec {
  /** Subdirectory name created under the temporary root. */
  dirName: string;
  /** Raw `SKILL.md` content. Omit to create a directory without `SKILL.md`. */
  skillMd?: string;
  /** Files to write inside the skill directory. */
  files?: readonly SkillFixtureFile[];
  /** Symlinks to create inside the skill directory. */
  symlinks?: readonly SkillFixtureSymlink[];
}

/** Minimal valid 1x1 red PNG image bytes for real `parseFiles()` image tests. */
export const TINY_PNG_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** Build a valid single-page PDF buffer containing `text` for real `pdf-parse` tests. */
export function buildMinimalPdfBuffer(text: string): Buffer {
  const escaped = text
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
  const streamBody = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${String(Buffer.byteLength(streamBody, "utf8"))} >>\nstream\n${streamBody}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];

  const chunks: string[] = ["%PDF-1.4\n"];
  const offsets: number[] = [0];
  let bytePos = Buffer.byteLength(chunks[0], "utf8");

  for (const obj of objects) {
    offsets.push(bytePos);
    chunks.push(obj);
    bytePos += Buffer.byteLength(obj, "utf8");
  }

  const xrefOffset = bytePos;
  const xrefLines = [
    `xref\n0 ${String(objects.length + 1)}\n`,
    "0000000000 65535 f \n",
    ...offsets
      .slice(1)
      .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`),
    `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\n`,
    `startxref\n${String(xrefOffset)}\n%%EOF\n`,
  ];

  return Buffer.from(chunks.join("") + xrefLines.join(""), "utf8");
}

/** Temporary workspace manager for skill filesystem and script-runner tests. */
export interface TempSkillWorkspace {
  /** Absolute path to the temporary root directory. */
  rootDir: string;
  /** Create one skill directory under `rootDir` and return its absolute path. */
  addSkill(spec: SkillFixtureSpec): Promise<string>;
  /** Write an arbitrary file outside or inside `rootDir` and return its absolute path. */
  writeExternalFile(
    relativePath: string,
    content: string | Buffer,
  ): Promise<string>;
  /** Delete the temporary root directory and everything beneath it. */
  cleanup(): Promise<void>;
}

/** Create an isolated temporary directory for real filesystem skill tests. */
export async function createTempSkillWorkspace(
  prefix = "ai-skills-test-",
): Promise<TempSkillWorkspace> {
  const baseDir = await mkdtemp(path.join(tmpdir(), prefix));
  const skillsRoot = path.join(baseDir, "skills");
  await mkdir(skillsRoot, { recursive: true });

  return {
    rootDir: skillsRoot,
    async addSkill(spec: SkillFixtureSpec): Promise<string> {
      const skillDir = path.join(skillsRoot, spec.dirName);
      await mkdir(skillDir, { recursive: true });

      if (spec.skillMd !== undefined) {
        await writeFile(path.join(skillDir, "SKILL.md"), spec.skillMd, "utf8");
      }

      for (const file of spec.files ?? []) {
        const dest = path.join(skillDir, file.path);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, file.content);
        if (file.mode !== undefined) {
          await chmod(dest, file.mode);
        }
      }

      for (const link of spec.symlinks ?? []) {
        const linkPath = path.join(skillDir, link.path);
        await mkdir(path.dirname(linkPath), { recursive: true });
        await symlink(link.target, linkPath);
      }

      return skillDir;
    },
    async writeExternalFile(
      relativePath: string,
      content: string | Buffer,
    ): Promise<string> {
      const dest = path.join(baseDir, relativePath);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, content);
      return dest;
    },
    async cleanup(): Promise<void> {
      await rm(baseDir, { recursive: true, force: true });
    },
  };
}
