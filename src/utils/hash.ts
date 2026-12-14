import crypto from "crypto";

export function generateHash(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export function generateB64Hash(contet: string): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(contet))
    .digest("base64url")
    .slice(0, 16);
}
