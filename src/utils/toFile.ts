/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { Buffer, File } from "node:buffer";

export type RawByteInput = Buffer | Uint8Array | File;

function toBlobPart(item: Buffer | Uint8Array): Uint8Array<ArrayBuffer> {
  if (item.buffer instanceof ArrayBuffer) {
    return new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
  }

  const copy = new Uint8Array(item.byteLength);
  copy.set(item);
  return copy;
}

export function buffersToFiles(
  inputs: RawByteInput[],
  defaultMime = "application/octet-stream",
  names: readonly string[] = [],
): File[] {
  return inputs.map((item, i) => {
    if (item instanceof File) return item;

    return new File([toBlobPart(item)], names[i] ?? `file_${i}`, {
      type: defaultMime,
    });
  });
}
