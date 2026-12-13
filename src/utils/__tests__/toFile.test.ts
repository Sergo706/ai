import { Buffer, File } from "node:buffer";
import { describe, expect, it } from "vitest";

import { buffersToFiles } from "../toFile";

async function bytesOf(file: File): Promise<number[]> {
  return [...new Uint8Array(await file.arrayBuffer())];
}

describe("buffersToFiles", () => {
  it("returns an empty array for no inputs", () => {
    expect(buffersToFiles([])).toEqual([]);
  });

  it("wraps a Buffer with the default name, mime, and bytes", async () => {
    const [file] = buffersToFiles([Buffer.from([1, 2, 3])]);

    expect(file.name).toBe("file_0");
    expect(file.type).toBe("application/octet-stream");
    expect(file.size).toBe(3);
    expect(await bytesOf(file)).toEqual([1, 2, 3]);
  });

  it("wraps a Uint8Array", async () => {
    const [file] = buffersToFiles([new Uint8Array([4, 5])]);

    expect(file.name).toBe("file_0");
    expect(await bytesOf(file)).toEqual([4, 5]);
  });

  it("passes an existing File through unchanged", () => {
    const original = new File(["x"], "x.png", { type: "image/png" });

    const [file] = buffersToFiles([original]);

    expect(file).toBe(original);
  });

  it("uses supplied names and falls back to generated ones", () => {
    const files = buffersToFiles(
      [Buffer.from("a"), Buffer.from("b")],
      "text/plain",
      ["first.txt"],
    );

    expect(files.map((file) => file.name)).toEqual(["first.txt", "file_1"]);
    expect(files.map((file) => file.type)).toEqual([
      "text/plain",
      "text/plain",
    ]);
  });

  it("honours a custom default mime for every generated file", () => {
    const files = buffersToFiles(
      [Buffer.from("a"), Buffer.from("b")],
      "image/png",
    );

    expect(files.map((file) => file.type)).toEqual(["image/png", "image/png"]);
  });

  it("copies only the viewed bytes of a Uint8Array view", async () => {
    const backing = Buffer.from([0, 1, 2, 3, 4, 5]);
    const view = backing.subarray(2, 5);

    const [file] = buffersToFiles([view]);

    expect(file.size).toBe(3);
    expect(await bytesOf(file)).toEqual([2, 3, 4]);
  });

  it("copies a SharedArrayBuffer-backed view into plain memory", async () => {
    const shared = new SharedArrayBuffer(3);
    const view = new Uint8Array(shared);
    view.set([7, 8, 9]);

    const [file] = buffersToFiles([view]);

    expect(await bytesOf(file)).toEqual([7, 8, 9]);
    view[0] = 0;
    expect(await bytesOf(file)).toEqual([7, 8, 9]);
  });
});
