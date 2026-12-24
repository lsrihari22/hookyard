import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";

const SECRET_PREFIX = "whsec_";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const newApiKey = () => `hy_${randomBytes(32).toString("base64url")}`;
export const newEventId = () => `evt_${randomBytes(16).toString("hex")}`;
export const newSigningSecret = () => SECRET_PREFIX + randomBytes(32).toString("base64");

export function encrypt(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

export function decrypt(sealed: string, key: Buffer): string {
  const data = Buffer.from(sealed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

export function signatureHeader(id: string, timestamp: number, body: string, secrets: string[]): string {
  return secrets
    .map((secret) => {
      const key = Buffer.from(secret.slice(SECRET_PREFIX.length), "base64");
      return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
    })
    .join(" ");
}
