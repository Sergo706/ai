const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

const SCHEMA_ARRAY_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

const SCHEMA_OBJECT_KEYS = new Set([
  "additionalProperties",
  "contains",
  "not",
  "if",
  "then",
  "else",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableKey).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function deduplicateSchemas(schemas: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  const unique: unknown[] = [];
  for (const schema of schemas) {
    const key = stableKey(schema);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(schema);
  }
  return unique;
}

function normalizeSchemaNode(node: unknown): unknown {
  if (!isPlainObject(node)) return node;

  const out: Record<string, unknown> = {};
  const hasTupleItems = Array.isArray(node.items);
  const rawAdditionalItems = node.additionalItems;

  for (const [key, value] of Object.entries(node)) {
    if (key === "$schema" || key === "additionalItems") continue;

    if (key === "items") {
      if (!hasTupleItems) {
        out.items = normalizeSchemaNode(value);
      }
      continue;
    }

    if (SCHEMA_MAP_KEYS.has(key) && isPlainObject(value)) {
      const normalizedMap: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        normalizedMap[propName] = normalizeSchemaNode(propSchema);
      }
      out[key] = normalizedMap;
      continue;
    }

    if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      out[key] = value.map(normalizeSchemaNode);
      continue;
    }

    if (SCHEMA_OBJECT_KEYS.has(key) && isPlainObject(value)) {
      out[key] = normalizeSchemaNode(value);
      continue;
    }

    out[key] = value;
  }

  if (hasTupleItems) {
    const tupleItems = (node.items as unknown[]).map(normalizeSchemaNode);
    const extraAllowed =
      rawAdditionalItems === true || isPlainObject(rawAdditionalItems);

    const candidates = isPlainObject(rawAdditionalItems)
      ? [...tupleItems, normalizeSchemaNode(rawAdditionalItems)]
      : tupleItems;
    const unique = deduplicateSchemas(candidates);

    if (unique.length === 0) {
      out.items = {};
    } else if (unique.length === 1) {
      out.items = unique[0];
    } else {
      out.items = { anyOf: unique };
    }

    if (out.minItems === undefined && tupleItems.length > 0 && !extraAllowed) {
      out.minItems = tupleItems.length;
    }
    if (out.maxItems === undefined && !extraAllowed) {
      out.maxItems = tupleItems.length;
    }
  }

  return out;
}

/**
 * Normalize an MCP tool's `inputSchema` for OpenAI-compatible function calling
 * (JSON Schema Draft 2020-12).
 *
 * Third-party MCP servers frequently emit Draft-07 tuple `items: [...]`,
 * `additionalItems`, `$schema` URIs, or bare object schemas missing
 * `type`/`properties` — all of which strict provider validators reject with
 * HTTP 400. Returns a new object without mutating the original schema.
 */
export function normalizeMcpInputSchema(
  inputSchema: unknown,
): Record<string, unknown> {
  const normalized = normalizeSchemaNode(inputSchema);
  const root: Record<string, unknown> = isPlainObject(normalized)
    ? { ...normalized }
    : {};

  if (root.type === undefined) {
    root.type = "object";
  }
  if (root.type === "object" && !isPlainObject(root.properties)) {
    root.properties = {};
  }

  return root;
}
