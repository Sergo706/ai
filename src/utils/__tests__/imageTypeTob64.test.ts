import { Buffer, File } from "node:buffer";
import { describe, expect, it } from "vitest";

import { parseImagesToB64, UNIVERSAL_LLM_IMAGE_MIMES } from "../imageTypeTob64";
import { startHttpServer } from "~~/test/test-utils/httpServer";
import {
  GIF_BYTES,
  JPEG_BYTES,
  PNG_BYTES,
  WEBP_BYTES,
} from "~~/test/test-utils/media";

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/x-icon": "ico",
  "image/jxl": "jxl",
  "image/jp2": "jp2",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/heif": "heif",
};

function ftyp(majorBrand: string): Buffer {
  const bytes = Buffer.alloc(16);
  bytes.writeUInt32BE(16, 0);
  bytes.write("ftyp", 4, "ascii");
  bytes.write(majorBrand, 8, "ascii");
  bytes.write("isom", 12, "ascii");
  return bytes;
}

const MAGIC_CASES: readonly (readonly [string, Buffer, string])[] = [
  ["png", PNG_BYTES, "image/png"],
  ["jpeg", JPEG_BYTES, "image/jpeg"],
  ["gif87", Buffer.from("GIF87a\x01\x00\x01\x00", "latin1"), "image/gif"],
  ["gif89", GIF_BYTES, "image/gif"],
  ["webp", WEBP_BYTES, "image/webp"],
  ["bmp", Buffer.from([0x42, 0x4d, 0x00, 0x00]), "image/bmp"],
  ["tiff-le", Buffer.from([0x49, 0x49, 0x2a, 0x00]), "image/tiff"],
  ["tiff-be", Buffer.from([0x4d, 0x4d, 0x00, 0x2a]), "image/tiff"],
  ["bigtiff", Buffer.from([0x49, 0x49, 0x2b, 0x00]), "image/tiff"],
  ["ico", Buffer.from([0x00, 0x00, 0x01, 0x00]), "image/x-icon"],
  ["cur", Buffer.from([0x00, 0x00, 0x02, 0x00]), "image/x-icon"],
  ["jxl-codestream", Buffer.from([0xff, 0x0a]), "image/jxl"],
  [
    "jxl-container",
    Buffer.from([
      0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a,
    ]),
    "image/jxl",
  ],
  ["jp2-codestream", Buffer.from([0xff, 0x4f, 0xff, 0x51]), "image/jp2"],
  [
    "jp2-box",
    Buffer.from([
      0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x00, 0x00, 0x00, 0x00,
    ]),
    "image/jp2",
  ],
  [
    "svg",
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    "image/svg+xml",
  ],
  ["svg-xml", Buffer.from('<?xml version="1.0"?><svg></svg>'), "image/svg+xml"],
  ["svg-bom", Buffer.from("\uFEFF<svg></svg>"), "image/svg+xml"],
  ["avif", ftyp("avif"), "image/avif"],
  ["heic", ftyp("heic"), "image/heic"],
  ["heif", ftyp("mif1"), "image/heif"],
];

describe("parseImagesToB64", () => {
  it("uses the universal LLM mime list by default", () => {
    expect(UNIVERSAL_LLM_IMAGE_MIMES).toEqual([
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/gif",
    ]);
  });

  it.each(MAGIC_CASES)("detects %s", async (_name, bytes, mimeType) => {
    const { results, errors } = await parseImagesToB64([bytes], {
      allowedMimes: [mimeType],
    });

    expect(errors).toEqual([]);
    expect(results).toEqual([
      {
        filename: `image_0.${EXT[mimeType]}`,
        mimeType,
        b64: `data:${mimeType};base64,${bytes.toString("base64")}`,
      },
    ]);
  });

  it("decodes a base64 data URI and re-encodes it", async () => {
    const uri = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;

    const { results, errors } = await parseImagesToB64([uri]);

    expect(errors).toEqual([]);
    expect(results).toEqual([
      {
        filename: "image_0_data_uri.png",
        mimeType: "image/png",
        b64: uri,
      },
    ]);
  });

  it("decodes a percent-encoded data URI", async () => {
    const svg = "<svg></svg>";
    const uri = `data:image/svg+xml,${encodeURIComponent(svg)}`;

    const { results, errors } = await parseImagesToB64([uri], {
      allowedMimes: ["image/svg+xml"],
    });

    expect(errors).toEqual([]);
    expect(results).toEqual([
      {
        filename: "image_0_data_uri.svg",
        mimeType: "image/svg+xml",
        b64: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
      },
    ]);
  });

  it("reports a data URI without a comma", async () => {
    const { results, errors } = await parseImagesToB64([
      "data:image/png;base64",
    ]);

    expect(results).toEqual([]);
    expect(errors).toEqual([
      {
        filename: "image_0_data_uri",
        reason: "Malformed data URI: missing comma separator",
      },
    ]);
  });

  it("reports a base64 payload with an invalid length", async () => {
    const { errors } = await parseImagesToB64(["data:image/png;base64,abcde"]);

    expect(errors).toEqual([
      {
        filename: "image_0_data_uri",
        reason: "Malformed Base64 payload in data URI",
      },
    ]);
  });

  it("reports a base64 payload with invalid characters", async () => {
    const { errors } = await parseImagesToB64(["data:image/png;base64,ab$d"]);

    expect(errors).toEqual([
      {
        filename: "image_0_data_uri",
        reason: "Malformed Base64 payload in data URI",
      },
    ]);
  });

  it("reports malformed percent encoding", async () => {
    const { errors } = await parseImagesToB64(["data:image/png,%E0%A4%A"]);

    expect(errors).toEqual([
      { filename: "image_0_data_uri", reason: "URI malformed" },
    ]);
  });

  it("reports empty and whitespace strings", async () => {
    const { errors } = await parseImagesToB64(["", "   "]);

    expect(errors).toEqual([
      { filename: "image_0", reason: "Empty image string" },
      { filename: "image_1", reason: "Empty image string" },
    ]);
  });

  it("reports an unsupported string scheme", async () => {
    const { errors } = await parseImagesToB64(["ftp://example.com/a.png"]);

    expect(errors).toEqual([
      {
        filename: "ftp://example.com/a.png",
        reason:
          "Unsupported string input: expected an http(s):// URL or data:;base64,... URI",
      },
    ]);
  });

  it("reports invalid URL syntax", async () => {
    const { errors } = await parseImagesToB64(["https://"]);

    expect(errors).toEqual([
      { filename: "https://", reason: "Invalid URL syntax" },
    ]);
  });

  describe("remote URL pass-through", () => {
    it("passes the URL and infers the mime from the extension", async () => {
      const url = "https://cdn.example.com/path/pic.png?width=100";

      const { results, errors } = await parseImagesToB64([url], {
        fetchRemoteUrls: false,
      });

      expect(errors).toEqual([]);
      expect(results).toEqual([
        { filename: "pic.png", mimeType: "image/png", b64: url },
      ]);
    });

    it("accepts a URL object", async () => {
      const url = new URL("https://cdn.example.com/pic.jpeg");

      const { results } = await parseImagesToB64([url], {
        fetchRemoteUrls: false,
      });

      expect(results).toEqual([
        { filename: "pic.jpeg", mimeType: "image/jpeg", b64: url.toString() },
      ]);
    });

    it("falls back to image/unknown for an unknown extension", async () => {
      const { results } = await parseImagesToB64(
        ["https://cdn.example.com/pic"],
        { fetchRemoteUrls: false },
      );

      expect(results).toEqual([
        {
          filename: "pic",
          mimeType: "image/unknown",
          b64: "https://cdn.example.com/pic",
        },
      ]);
    });

    it("decodes a percent-encoded filename", async () => {
      const { results } = await parseImagesToB64(
        ["https://cdn.example.com/caf%C3%A9.png"],
        { fetchRemoteUrls: false },
      );

      expect(results).toEqual([
        {
          filename: "café.png",
          mimeType: "image/png",
          b64: "https://cdn.example.com/caf%C3%A9.png",
        },
      ]);
    });
  });

  describe("binary inputs", () => {
    it("keeps a File name and type", async () => {
      const file = new File([new Uint8Array(PNG_BYTES)], "photo.png", {
        type: "image/png",
      });

      const { results } = await parseImagesToB64([file]);

      expect(results).toEqual([
        {
          filename: "photo.png",
          mimeType: "image/png",
          b64: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
        },
      ]);
    });

    it("keeps an explicit File name even when it has no extension", async () => {
      const file = new File([new Uint8Array(PNG_BYTES)], "photo", {
        type: "image/png",
      });

      const { results } = await parseImagesToB64([file]);

      expect(results[0]?.filename).toBe("photo");
    });

    it("generates a name for an unnamed File", async () => {
      const file = new File([new Uint8Array(PNG_BYTES)], "", {
        type: "image/png",
      });

      const { results } = await parseImagesToB64([file]);

      expect(results[0]?.filename).toBe("image_0.png");
    });

    it("wraps a Uint8Array view", async () => {
      const backing = Buffer.concat([Buffer.from([0, 0]), PNG_BYTES]);
      const view = backing.subarray(2);

      const { results } = await parseImagesToB64([view]);

      expect(results).toEqual([
        {
          filename: "image_0.png",
          mimeType: "image/png",
          b64: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
        },
      ]);
    });

    it("reports an empty buffer", async () => {
      const { errors } = await parseImagesToB64([Buffer.alloc(0)]);

      expect(errors).toEqual([
        { filename: "image_0", reason: "Empty image buffer" },
      ]);
    });

    it("reports an unrecognized binary format", async () => {
      const { errors } = await parseImagesToB64([Buffer.from("hello world")]);

      expect(errors).toEqual([
        {
          filename: "image_0",
          reason: "Unrecognized or non-image binary format",
        },
      ]);
    });

    it("rejects a buffer over the byte limit", async () => {
      const { errors } = await parseImagesToB64([PNG_BYTES], { maxBytes: 4 });

      expect(errors).toEqual([
        {
          filename: "image_0",
          reason: `Image exceeds max size of 4 bytes (got ${String(PNG_BYTES.byteLength)} bytes)`,
        },
      ]);
    });

    it("rejects a File over the byte limit before reading it", async () => {
      const file = new File([new Uint8Array(PNG_BYTES)], "big.png", {
        type: "image/png",
      });

      const { errors } = await parseImagesToB64([file], { maxBytes: 4 });

      expect(errors).toEqual([
        {
          filename: "big.png",
          reason: `Image exceeds max size of 4 bytes (got ${String(file.size)} bytes)`,
        },
      ]);
    });

    it("reports a disallowed mime type", async () => {
      const { errors } = await parseImagesToB64([PNG_BYTES], {
        allowedMimes: ["image/jpeg"],
      });

      expect(errors).toEqual([
        {
          filename: "image_0",
          reason:
            'Unsupported image format "image/png" for LLM input (allowed: image/jpeg)',
        },
      ]);
    });
  });

  describe("batch behavior", () => {
    it.each([0, -1, 1.5, Number.NaN])(
      "rejects concurrency %s",
      async (concurrency) => {
        await expect(parseImagesToB64([], { concurrency })).rejects.toThrow(
          "concurrency must be a positive integer",
        );
      },
    );

    it("returns empty arrays for no images", async () => {
      expect(await parseImagesToB64([])).toEqual({ results: [], errors: [] });
    });

    it("keeps results and errors in input order across chunks", async () => {
      const { results, errors } = await parseImagesToB64(
        [PNG_BYTES, Buffer.from("nope"), GIF_BYTES],
        { concurrency: 2 },
      );

      expect(results.map((result) => result.filename)).toEqual([
        "image_0.png",
        "image_2.gif",
      ]);
      expect(errors).toEqual([
        {
          filename: "image_1",
          reason: "Unrecognized or non-image binary format",
        },
      ]);
    });
  });

  describe("remote fetching", () => {
    it("downloads and encodes an image", async () => {
      const server = await startHttpServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "image/png",
          "content-length": String(PNG_BYTES.byteLength),
        });
        res.end(PNG_BYTES);
      });

      try {
        const { results, errors } = await parseImagesToB64([
          `${server.url}/chart.png`,
        ]);

        expect(errors).toEqual([]);
        expect(results).toEqual([
          {
            filename: "chart.png",
            mimeType: "image/png",
            b64: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
          },
        ]);
      } finally {
        await server.close();
      }
    });

    it("reports a non-ok response", async () => {
      const server = await startHttpServer((_req, res) => {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("missing");
      });

      try {
        const { errors } = await parseImagesToB64([
          `${server.url}/missing.png`,
        ]);

        expect(errors).toEqual([
          {
            filename: "missing.png",
            reason: "Failed to fetch image URL (HTTP 404 Not Found)",
          },
        ]);
      } finally {
        await server.close();
      }
    });

    it("rejects an oversized content-length up front", async () => {
      const server = await startHttpServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "image/png",
          "content-length": "100",
        });
        res.end(Buffer.alloc(100));
      });

      try {
        const { errors } = await parseImagesToB64([`${server.url}/big.png`], {
          maxBytes: 10,
        });

        expect(errors).toEqual([
          {
            filename: "big.png",
            reason:
              "Remote image exceeds max size of 10 bytes (Content-Length: 100 bytes)",
          },
        ]);
      } finally {
        await server.close();
      }
    });

    it("aborts a chunked response that grows past the limit", async () => {
      const server = await startHttpServer((_req, res) => {
        res.writeHead(200, { "content-type": "image/png" });
        res.write(Buffer.alloc(60));
        res.end(Buffer.alloc(60));
      });

      try {
        const { errors } = await parseImagesToB64([`${server.url}/big.png`], {
          maxBytes: 10,
        });

        expect(errors).toEqual([
          {
            filename: "big.png",
            reason: "Remote image exceeds max size of 10 bytes",
          },
        ]);
      } finally {
        await server.close();
      }
    });

    it("reports a fetch timeout", async () => {
      const server = await startHttpServer((_req, res) => {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(PNG_BYTES);
        }, 200).unref();
      });

      try {
        const { errors } = await parseImagesToB64([`${server.url}/slow.png`], {
          fetchTimeoutMs: 10,
        });

        expect(errors).toHaveLength(1);
        expect(errors[0]?.filename).toBe("slow.png");
        expect(errors[0]?.reason).toMatch(/timeout/i);
      } finally {
        await server.close();
      }
    });
  });
});
