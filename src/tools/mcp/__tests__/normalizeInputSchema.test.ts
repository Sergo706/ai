import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { consoleLogger } from "../../../config";
import { normalizeMcpInputSchema } from "../normalizeInputSchema";
import { readServerTools } from "../readServerTools";

describe("normalizeMcpInputSchema", () => {
  it("normalizes Draft-07 homogeneous tuple items (e.g. Blender 3D vectors) without mutating input", () => {
    const raw = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        location: {
          type: "array",
          description: "World-space XYZ location",
          items: [{ type: "number" }, { type: "number" }, { type: "number" }],
        },
        rotation: {
          type: "array",
          items: [{ type: "number" }, { type: "number" }, { type: "number" }],
          additionalItems: false,
        },
      },
      required: ["location"],
    };
    const snapshot = structuredClone(raw);

    const normalized = normalizeMcpInputSchema(raw);

    expect(raw).toStrictEqual(snapshot);
    expect(normalized).toStrictEqual({
      type: "object",
      properties: {
        location: {
          type: "array",
          description: "World-space XYZ location",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
        rotation: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
      },
      required: ["location"],
    });
  });

  it("normalizes heterogeneous tuple items, additionalItems schemas, empty tuples, and nested combinators", () => {
    const raw = {
      type: "object",
      properties: {
        pair: {
          type: "array",
          items: [{ type: "string" }, { type: "number" }, { type: "string" }],
        },
        openTuple: {
          type: "array",
          items: [{ type: "string" }],
          additionalItems: { type: "boolean" },
        },
        openAny: {
          type: "array",
          items: [{ type: "integer" }],
          additionalItems: true,
        },
        emptyTuple: {
          type: "array",
          items: [],
        },
        nested: {
          anyOf: [
            {
              type: "object",
              properties: {
                vec: {
                  type: "array",
                  items: [
                    { type: "number", minimum: 0 },
                    { minimum: 0, type: "number" },
                  ],
                  minItems: 2,
                },
              },
              additionalProperties: {
                type: "array",
                items: [{ type: "string" }],
              },
            },
            { type: "null" },
          ],
        },
      },
      $defs: {
        Vec2: {
          type: "array",
          items: [{ type: "number" }, { type: "number" }],
        },
      },
    };

    expect(normalizeMcpInputSchema(raw)).toStrictEqual({
      type: "object",
      properties: {
        pair: {
          type: "array",
          items: { anyOf: [{ type: "string" }, { type: "number" }] },
          minItems: 3,
          maxItems: 3,
        },
        openTuple: {
          type: "array",
          items: { anyOf: [{ type: "string" }, { type: "boolean" }] },
        },
        openAny: {
          type: "array",
          items: { type: "integer" },
        },
        emptyTuple: {
          type: "array",
          items: {},
          maxItems: 0,
        },
        nested: {
          anyOf: [
            {
              type: "object",
              properties: {
                vec: {
                  type: "array",
                  items: { type: "number", minimum: 0 },
                  minItems: 2,
                  maxItems: 2,
                },
              },
              additionalProperties: {
                type: "array",
                items: { type: "string" },
                minItems: 1,
                maxItems: 1,
              },
            },
            { type: "null" },
          ],
        },
      },
      $defs: {
        Vec2: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
        },
      },
    });
  });

  it("fills missing root type/properties and preserves standard Draft 2020-12 schemas unchanged", () => {
    expect(normalizeMcpInputSchema({})).toStrictEqual({
      type: "object",
      properties: {},
    });
    expect(normalizeMcpInputSchema(null)).toStrictEqual({
      type: "object",
      properties: {},
    });

    const modern = {
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string" } },
        flag: { type: "boolean", default: false },
      },
      required: ["tags"],
      additionalProperties: false,
    };
    expect(normalizeMcpInputSchema(modern)).toStrictEqual(modern);
  });
});

describe("readServerTools — inputSchema normalization", () => {
  it("normalizes MCP tool definitions while forwarding the original toolDefinition to callTool", async () => {
    const rawTool = {
      name: "object_create",
      description: "Create a 3D object in Blender",
      inputSchema: {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        properties: {
          name: { type: "string" },
          location: {
            type: "array",
            items: [{ type: "number" }, { type: "number" }, { type: "number" }],
          },
        },
        required: ["name"],
      },
    };
    const callTool = vi.fn(async () => ({
      content: [{ type: "text", text: "created" }],
    }));
    const client = {
      listTools: vi.fn(async () => ({ tools: [rawTool] })),
      callTool,
    } as unknown as Client;

    const { definitions, specs } = await readServerTools(
      { namespace: "blender", command: "uvx", args: ["blender-mcp"] },
      client,
      consoleLogger(),
    );

    expect(definitions[0]?.function.name).toBe("blender__object_create");
    expect(definitions[0]?.function.parameters).toStrictEqual({
      type: "object",
      properties: {
        name: { type: "string" },
        location: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
        },
      },
      required: ["name"],
    });

    const handler = specs[0].make({ userId: "u1" });
    const out = await handler(
      { name: "Cannon", location: [0, 0, 1] },
      { toolCallId: "tc_1", callIndex: 1, callTotal: 1 },
    );
    expect(out).toBe("created");
    expect(callTool).toHaveBeenCalledWith(
      {
        name: "object_create",
        arguments: { name: "Cannon", location: [0, 0, 1] },
      },
      expect.objectContaining({ toolDefinition: rawTool }),
    );
  });
});
