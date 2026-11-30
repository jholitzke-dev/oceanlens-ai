import { createHash, hkdfSync } from "node:crypto";
import { CipherSuite, KEM_ML_KEM_768, KDF_HKDF_SHA256, AEAD_AES_256_GCM } from "hpke";
import { HttpError, requireIngestToken, validateObservation } from "./security.mjs";

export const SUITE = "HPKE-MLKEM768-HKDFSHA256-AES256GCM-v1";
export const suite = new CipherSuite(KEM_ML_KEM_768, KDF_HKDF_SHA256, AEAD_AES_256_GCM);
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
export const context = (keyId) => encoder.encode(`oceanlens/device-submission/v1/${keyId}`);

function decodeBase64(value, maxLength) {
  if (typeof value !== "string" || value.length > Math.ceil(maxLength / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("Invalid encoding");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > maxLength || bytes.toString("base64") !== value) throw new Error("Invalid encoding");
  return bytes;
}

export async function createEncryptedIngestion(encodedSeed, now = Date.now) {
  const seed = decodeBase64(encodedSeed, 32);
  if (seed.length !== 32) throw new Error("Encryption seed must contain 32 random bytes");
  const material = Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), encoder.encode("oceanlens/mlkem768/recipient/v1"), 64));
  let keys;
  try { keys = await suite.DeriveKeyPair(material); }
  finally { seed.fill(0); material.fill(0); }
  const publicKey = Buffer.from(await suite.SerializePublicKey(keys.publicKey));
  const keyId = createHash("sha256").update(publicKey).digest("hex");
  const descriptor = Object.freeze({ version: 1, suite: SUITE, key_id: keyId, public_key: publicKey.toString("base64") });
  const seen = new Map();
  let active = 0;
  return {
    descriptor,
    async open(envelope) {
      if (active >= 8) throw new HttpError(429, "Submission capacity reached; retry later");
      active += 1;
      let message;
      try {
        if (envelope.version !== 1 || envelope.key_id !== keyId || envelope.suite !== SUITE) throw new Error("Invalid envelope");
        const enc = decodeBase64(envelope.enc, 1088);
        const ciphertext = decodeBase64(envelope.ciphertext, 32768 + 16);
        if (enc.length !== 1088 || ciphertext.length < 17) throw new Error("Invalid envelope");
        const plaintext = await suite.Open(keys.privateKey, enc, ciphertext, { info: context(keyId) });
        try { message = JSON.parse(decoder.decode(plaintext)); }
        finally { plaintext.fill(0); }
        if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid message");
      } catch {
        throw new HttpError(400, "Invalid encrypted submission");
      } finally { active -= 1; }

      // Authentication is encrypted too; the public key alone does not authorize writes.
      if (typeof message.token !== "string" || message.token.length > 2048) throw new HttpError(401, "Invalid submission credentials");
      requireIngestToken({ headers: { authorization: `Bearer ${message.token}` } });
      if (message.version !== 1 || !["sensors", "satellites"].includes(message.target)
          || typeof message.message_id !== "string" || !/^[0-9a-f-]{36}$/i.test(message.message_id)
          || !Number.isSafeInteger(message.sent_at) || Math.abs(now() - message.sent_at) > 300_000) {
        throw new HttpError(400, "Invalid or expired submission");
      }
      if (!message.observation || typeof message.observation !== "object" || Array.isArray(message.observation)) throw new HttpError(400, "Invalid observation");
      validateObservation(message.observation, message.target === "satellites");
      for (const [id, expires] of seen) if (expires <= now()) seen.delete(id);
      if (seen.has(message.message_id)) throw new HttpError(409, "Submission already accepted");
      // Never evict a valid replay marker to make space for new submissions.
      if (seen.size >= 5000) throw new HttpError(429, "Submission capacity reached; retry later");
      seen.set(message.message_id, message.sent_at + 300_001);
      delete message.token;
      return message;
    }
  };
}

let configured;
export function encryptedIngestion() {
  const seed = process.env.OCEANLENS_PQ_SEED;
  if (!seed) throw new HttpError(503, "Encrypted ingestion is not configured");
  if (!configured) {
    configured = createEncryptedIngestion(seed).catch(() => {
      configured = undefined;
      throw new HttpError(503, "Encrypted ingestion is unavailable");
    });
  }
  return configured;
}
