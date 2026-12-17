/**
 * Message bodies are encrypted by the application before they reach the
 * database: AES-256-GCM with a fresh 96-bit IV per message. The message id and
 * conversation id are authenticated as additional data, so a ciphertext
 * copied onto another row, or into another conversation, fails to decrypt.
 *
 * This is encryption at rest, not end-to-end: the Wattr server holds the key
 * and can read messages, which is what lets it check access on every read.
 *
 * Key: MESSAGE_ENCRYPTION_KEY, 32 bytes in base64. Production refuses to run
 * messaging without one. Development and tests derive a stable key from
 * SESSION_SECRET so local messages survive restarts.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

export type EncryptedBody = { ciphertext: Buffer; iv: Buffer; tag: Buffer; keyId: string };
export type MessageKey = { key: Buffer; keyId: string; source: "configured" | "development" };

export class MessagingUnavailableError extends Error {}

let cached: MessageKey | null | undefined;

export function resolveMessageKey(env: NodeJS.ProcessEnv = process.env): MessageKey | null {
  const configured = env.MESSAGE_ENCRYPTION_KEY?.trim();
  let key: Buffer;
  let source: MessageKey["source"];
  if (configured) {
    key = Buffer.from(configured, "base64");
    if (key.length !== 32) throw new Error("MESSAGE_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
    source = "configured";
  } else if (env.NODE_ENV === "production") {
    return null;
  } else {
    const secret = env.SESSION_SECRET || "wattr-local-development-only";
    key = Buffer.from(hkdfSync("sha256", secret, "wattr-messages", "wattr-messages-v1", 32));
    source = "development";
  }
  return { key, keyId: createHash("sha256").update(key).digest("hex").slice(0, 16), source };
}

export function messageKey(): MessageKey {
  if (cached === undefined) {
    cached = resolveMessageKey();
    if (cached?.source === "development") {
      console.warn("MESSAGE_ENCRYPTION_KEY is not set; messages use a development key derived from SESSION_SECRET.");
    }
  }
  if (!cached) throw new MessagingUnavailableError("Messaging needs MESSAGE_ENCRYPTION_KEY in production");
  return cached;
}

const aad = (messageId: string, conversationId: string) => Buffer.from(`wattr-message:v1:${conversationId}:${messageId}`);

export function encryptMessage(body: string, ids: { messageId: string; conversationId: string }, key = messageKey()): EncryptedBody {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.key, iv);
  cipher.setAAD(aad(ids.messageId, ids.conversationId));
  const ciphertext = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return { ciphertext, iv, tag: cipher.getAuthTag(), keyId: key.keyId };
}

export function decryptMessage(
  row: { body_ciphertext: Buffer; body_iv: Buffer; body_tag: Buffer; key_id: string },
  ids: { messageId: string; conversationId: string },
  key = messageKey(),
): string | null {
  // A message written under a retired key cannot be read with this one.
  if (row.key_id !== key.keyId) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.key, row.body_iv);
    decipher.setAAD(aad(ids.messageId, ids.conversationId));
    decipher.setAuthTag(row.body_tag);
    return Buffer.concat([decipher.update(row.body_ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
