import { realpath, stat } from "node:fs/promises";
import path from "node:path";

const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:/;

/**
 * Validate and normalize a relative POSIX path inside a skill directory.
 *
 * Strips harmless leading `./` prefixes (such as `./references/forms.md`) while
 * rejecting absolute paths, Windows drive prefixes, null bytes, empty segments,
 * interior `.` segments, and `..` traversal.
 */
export function normalizeRelativeSkillPath(input: string): string {
  if (input.includes("\0")) {
    throw new Error("Skill resource path must not contain null bytes.");
  }

  let trimmed = input.trim().replaceAll("\\", "/");
  if (trimmed.length === 0) {
    throw new Error("Skill resource path must not be empty.");
  }
  if (trimmed.startsWith("/") || WINDOWS_DRIVE_PREFIX.test(trimmed)) {
    throw new Error(
      `Skill resource path must be relative, received "${input}".`,
    );
  }

  while (trimmed.startsWith("./")) {
    trimmed = trimmed.slice(2);
  }
  if (trimmed.length === 0) {
    throw new Error(`Invalid segment in skill resource path "${input}".`);
  }

  const segments = trimmed.split("/");
  const clean: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") {
      throw new Error(`Invalid segment in skill resource path "${input}".`);
    }
    if (segment === "..") {
      throw new Error(
        `Path traversal ("..") is not allowed in skill resource path "${input}".`,
      );
    }
    clean.push(segment);
  }

  return clean.join("/");
}

/** Return `true` iff `candidatePath` is strictly contained within `rootPath`. */
export function isInsideRoot(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Resolve `relativePath` strictly inside `rootRealPath`, blocking path
 * traversal and symlink escapes.
 *
 * @param rootRealPath - Canonical (`realpath`) root directory.
 * @param relativePath - Relative path inside `rootRealPath`.
 * @returns Canonical path to the verified regular file and its normalized POSIX relative path.
 */
export async function resolveSandboxedFile(
  rootRealPath: string,
  relativePath: string,
): Promise<{ filePath: string; normalizedPath: string }> {
  const normalizedPath = normalizeRelativeSkillPath(relativePath);
  const candidate = path.resolve(rootRealPath, normalizedPath);

  if (!isInsideRoot(rootRealPath, candidate)) {
    throw new Error(
      `Path "${relativePath}" escapes the allowed skill directory.`,
    );
  }

  let canonical: string;
  try {
    canonical = await realpath(candidate);
  } catch {
    throw new Error(`Skill resource "${normalizedPath}" was not found.`);
  }

  if (!isInsideRoot(rootRealPath, canonical)) {
    throw new Error(
      `Symlink target for "${normalizedPath}" escapes the allowed skill directory.`,
    );
  }

  const info = await stat(canonical);
  if (!info.isFile()) {
    throw new Error(
      `Skill resource "${normalizedPath}" is not a regular file.`,
    );
  }

  return { filePath: canonical, normalizedPath };
}
