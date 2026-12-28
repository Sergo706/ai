import z from "zod";
import { getConfiguration } from "../../config/config";
import type { SkillSpec, SkillValidationMode } from "../types";
import { parseFrontmatter } from "./parseFrontmatter";

export const SKILL_NAME_REGEX = /^[\p{Ll}\p{Nd}]+(?:-[\p{Ll}\p{Nd}]+)*$/u;
export const MAX_SKILL_NAME_LENGTH = 64;
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
export const MAX_SKILL_COMPATIBILITY_LENGTH = 500;

const strictFrontmatterSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Skill name is required.")
    .max(
      MAX_SKILL_NAME_LENGTH,
      `Skill name must be at most ${String(MAX_SKILL_NAME_LENGTH)} characters.`,
    )
    .regex(
      SKILL_NAME_REGEX,
      "Skill name must use lowercase alphanumeric characters and single hyphens (no leading, trailing, or consecutive hyphens).",
    ),
  description: z
    .string()
    .trim()
    .min(1, "Skill description is required.")
    .max(
      MAX_SKILL_DESCRIPTION_LENGTH,
      `Skill description must be at most ${String(MAX_SKILL_DESCRIPTION_LENGTH)} characters.`,
    ),
  license: z.string().trim().min(1).optional(),
  compatibility: z
    .string()
    .trim()
    .max(
      MAX_SKILL_COMPATIBILITY_LENGTH,
      `Skill compatibility must be at most ${String(MAX_SKILL_COMPATIBILITY_LENGTH)} characters.`,
    )
    .optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  allowedTools: z.array(z.string().min(1)).optional(),
});

/** Validated metadata parsed from `SKILL.md` frontmatter plus its instructions body. */
export interface ParsedSkillDocument {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Readonly<Record<string, string>>;
  allowedTools?: readonly string[];
  instructions: string;
  warnings: readonly string[];
}

/** Options controlling `SKILL.md` validation. */
export interface ParseSkillMarkdownOptions {
  /** Expected parent directory name (checked when loaded from disk). */
  dirName?: string;
  /** Validation strictness. @default "strict" */
  validation?: SkillValidationMode;
  /** Optional warning sink (defaults to `getConfiguration().logger.warn`). */
  onWarning?: (message: string) => void;
}

function normalizeAllowedTools(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    const tokens = raw
      .trim()
      .split(/\s+/)
      .filter((token) => token.length > 0);
    return tokens.length > 0 ? tokens : undefined;
  }
  if (Array.isArray(raw)) {
    const tokens = raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    return tokens.length > 0 ? tokens : undefined;
  }
  throw new Error(
    "Frontmatter `allowed-tools` must be a space-separated string or string list.",
  );
}

function normalizeMetadata(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Frontmatter `metadata` must be a key-value mapping.");
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[key] = String(value);
    } else {
      throw new Error(
        `Frontmatter metadata["${key}"] must be a scalar string value.`,
      );
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function emitWarning(
  message: string,
  warnings: string[],
  onWarning: ((msg: string) => void) | undefined,
): void {
  warnings.push(message);
  if (onWarning !== undefined) {
    onWarning(message);
    return;
  }
  try {
    getConfiguration().logger.warn(
      { warning: message },
      "[skills] Validation warning",
    );
  } catch {
    // Allow standalone parseSkillMarkdown() calls before configuration() runs.
  }
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${path}${issue.message}`;
    })
    .join("; ");
}

/**
 * Parse and validate a `SKILL.md` document against the `agentskills.io` specification.
 *
 * @param markdown - Raw `SKILL.md` contents.
 * @param options - Optional directory name check and strict/lenient mode.
 * @returns Validated skill metadata, instructions body, and any lenient warnings.
 */
export function parseSkillMarkdown(
  markdown: string,
  options: ParseSkillMarkdownOptions = {},
): ParsedSkillDocument {
  const validation = options.validation ?? "strict";
  const { data, body } = parseFrontmatter(markdown);
  const warnings: string[] = [];

  const rawName = typeof data.name === "string" ? data.name.trim() : "";
  const rawDescription =
    typeof data.description === "string" ? data.description.trim() : "";
  const rawLicense =
    typeof data.license === "string" && data.license.trim().length > 0
      ? data.license.trim()
      : undefined;
  const rawCompatibility =
    typeof data.compatibility === "string" &&
    data.compatibility.trim().length > 0
      ? data.compatibility.trim()
      : undefined;
  const metadata = normalizeMetadata(data.metadata);
  const allowedTools = normalizeAllowedTools(
    data["allowed-tools"] ?? data.allowedTools,
  );

  if (validation === "strict") {
    const parsed = strictFrontmatterSchema.safeParse({
      name: rawName,
      description: rawDescription,
      ...(rawLicense === undefined ? {} : { license: rawLicense }),
      ...(rawCompatibility === undefined
        ? {}
        : { compatibility: rawCompatibility }),
      ...(metadata === undefined ? {} : { metadata }),
      ...(allowedTools === undefined ? {} : { allowedTools }),
    });
    if (!parsed.success) {
      throw new Error(
        `Invalid SKILL.md frontmatter: ${formatZodIssues(parsed.error)}`,
      );
    }
    if (options.dirName !== undefined && parsed.data.name !== options.dirName) {
      throw new Error(
        `Invalid SKILL.md frontmatter: name "${parsed.data.name}" must match parent directory name "${options.dirName}".`,
      );
    }

    return {
      ...parsed.data,
      instructions: body,
      warnings,
    };
  }

  // Lenient mode per agentskills.io/integrate-skills: hard-fail only on missing
  // description or missing name; warn and still load on name/compatibility quirks.
  if (rawDescription.length === 0) {
    throw new Error("Invalid SKILL.md frontmatter: description is required.");
  }
  const effectiveName = rawName.length > 0 ? rawName : (options.dirName ?? "");
  if (effectiveName.length === 0) {
    throw new Error("Invalid SKILL.md frontmatter: name is required.");
  }
  if (rawName.length === 0 && options.dirName !== undefined) {
    emitWarning(
      `Skill is missing frontmatter name; falling back to directory name "${options.dirName}".`,
      warnings,
      options.onWarning,
    );
  }
  if (
    effectiveName.length > MAX_SKILL_NAME_LENGTH ||
    !SKILL_NAME_REGEX.test(effectiveName)
  ) {
    emitWarning(
      `Skill name "${effectiveName}" does not strictly match the agentskills.io naming rules.`,
      warnings,
      options.onWarning,
    );
  }
  if (
    rawName.length > 0 &&
    options.dirName !== undefined &&
    rawName !== options.dirName
  ) {
    emitWarning(
      `Skill name "${rawName}" does not match parent directory "${options.dirName}".`,
      warnings,
      options.onWarning,
    );
  }
  if (rawDescription.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    emitWarning(
      `Skill "${effectiveName}" description exceeds ${String(MAX_SKILL_DESCRIPTION_LENGTH)} characters.`,
      warnings,
      options.onWarning,
    );
  }
  if (
    rawCompatibility !== undefined &&
    rawCompatibility.length > MAX_SKILL_COMPATIBILITY_LENGTH
  ) {
    emitWarning(
      `Skill "${effectiveName}" compatibility exceeds ${String(MAX_SKILL_COMPATIBILITY_LENGTH)} characters.`,
      warnings,
      options.onWarning,
    );
  }

  return {
    name: effectiveName,
    description: rawDescription,
    ...(rawLicense === undefined ? {} : { license: rawLicense }),
    ...(rawCompatibility === undefined
      ? {}
      : { compatibility: rawCompatibility }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    instructions: body,
    warnings,
  };
}

/**
 * Validate a programmatic {@link SkillSpec} against the `agentskills.io` rules.
 *
 * @throws If `name`, `description`, or `compatibility` violate the specification.
 */
export function validateSkillSpec<TMeta>(
  spec: SkillSpec<TMeta>,
  validation: SkillValidationMode = "strict",
): void {
  if (validation === "lenient") {
    if (spec.name.trim().length === 0) {
      throw new Error("Invalid SkillSpec: name is required.");
    }
    if (spec.description.trim().length === 0) {
      throw new Error(
        `Invalid SkillSpec "${spec.name}": description is required.`,
      );
    }
    return;
  }

  const parsed = strictFrontmatterSchema.safeParse({
    name: spec.name,
    description: spec.description,
    ...(spec.license === undefined ? {} : { license: spec.license }),
    ...(spec.compatibility === undefined
      ? {}
      : { compatibility: spec.compatibility }),
    ...(spec.metadata === undefined ? {} : { metadata: { ...spec.metadata } }),
    ...(spec.allowedTools === undefined
      ? {}
      : { allowedTools: [...spec.allowedTools] }),
  });

  if (!parsed.success) {
    throw new Error(
      `Invalid SkillSpec "${spec.name}": ${formatZodIssues(parsed.error)}`,
    );
  }
}
