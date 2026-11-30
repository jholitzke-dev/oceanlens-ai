import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createEncryptedIngestion, suite, context } from "../encrypted-ingestion.mjs";
import { server } from "../server.mjs";

const seed = randomBytes(32).toString("base64");
const token = "test-only-encrypted-credentials";
const reading = { sensor_id: "encrypted-test", latitude: 0, longitude: 0, timestamp: new Date().toISOString(), temperature: 11 };
const original = Object.fromEntries(["OCEANLENS_PQ_SEED", "OCEANLENS_INGEST_TOKEN", "OCEANLENS_REQUIRE_ENCRYPTED_INGEST"].map((key) => [key, process.env[key]]));
let receiver, base;
before(async () => {
  process.env.OCEANLENS_INGEST_TOKEN = token;
  receiver = await createEncryptedIngestion(seed);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await new Promise((resolve) => server.close(resolve));
});
function pythonEnvelope(descriptor, extra = {}) {
  const result = spawnSync(process.env.OCEANLENS_TEST_PYTHON || "python3", ["-c",
    'import json,sys; sys.path.insert(0,"device"); from submit import encrypt_submission; p=json.load(sys.stdin); print(json.dumps(encrypt_submission(**p)))'], {
    input: JSON.stringify({ descriptor, observation: reading, token, ...extra }), encoding: "utf8", timeout: 20_000
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout);
}
async function seal(message, descriptor = receiver.descriptor) {
  const publicKey = await suite.DeserializePublicKey(Buffer.from(descriptor.public_key, "base64"));
  const result = await suite.Seal(publicKey, new TextEncoder().encode(JSON.stringify(message)), { info: context(descriptor.key_id) });
  return { ...descriptor, enc: Buffer.from(result.encapsulatedSecret).toString("base64"), ciphertext: Buffer.from(result.ciphertext).toString("base64") };
}
const message = (patch = {}) => ({ version: 1, target: "sensors", token, observation: reading, sent_at: Date.now(), message_id: randomUUID(), ...patch });

test("Python HPKE encrypts messages that Node decrypts without exposing token or readings", async () => {
  const envelope = pythonEnvelope(receiver.descriptor);
  assert.ok(!JSON.stringify(envelope).includes(token));
  assert.ok(!JSON.stringify(envelope).includes(reading.sensor_id));
  const decoded = await receiver.open(envelope);
  assert.deepEqual(decoded.observation, reading);
  assert.equal(decoded.token, undefined);
});

test("fresh randomness, pinned key verification, and deterministic recipient recovery", async () => {
  const first = pythonEnvelope(receiver.descriptor);
  const second = pythonEnvelope(receiver.descriptor);
  assert.notEqual(first.enc, second.enc);
  assert.notEqual(first.ciphertext, second.ciphertext);
  assert.deepEqual((await createEncryptedIngestion(seed)).descriptor, receiver.descriptor);
  const other = await createEncryptedIngestion(randomBytes(32).toString("base64"));
  await assert.rejects(other.open(first), (error) => error.status === 400);
  const bad = { ...receiver.descriptor, key_id: "0".repeat(64) };
  assert.throws(() => pythonEnvelope(bad));
});

test("tampering and invalid encodings fail closed", async () => {
  const envelope = await seal(message());
  for (const patch of [{ version: 2 }, { suite: "other" }, { enc: "!" }, { key_id: "other" }, { ciphertext: Buffer.alloc(16).toString("base64") }]) {
    await assert.rejects(receiver.open({ ...envelope, ...patch }), (error) => error.status === 400);
  }
  const bytes = Buffer.from(envelope.ciphertext, "base64"); bytes[0] ^= 1;
  await assert.rejects(receiver.open({ ...envelope, ciphertext: bytes.toString("base64") }), (error) => error.status === 400);
});

test("encrypted authentication, freshness, replay checks and schema remain enforced", async () => {
  for (const [patch, status] of [[{ token: "wrong" }, 401], [{ sent_at: Date.now() - 600_000 }, 400], [{ sent_at: Date.now() + 600_000 }, 400], [{ target: "other" }, 400], [{ observation: { ...reading, latitude: 99 } }, 400]]) {
    await assert.rejects(receiver.open(await seal(message(patch))), (error) => error.status === status);
  }
  const envelope = await seal(message());
  await receiver.open(envelope);
  await assert.rejects(receiver.open(envelope), (error) => error.status === 409);
});

test("encrypted HTTP route fails closed when unconfigured, accepts Python, never echoes readings", async () => {
  delete process.env.OCEANLENS_PQ_SEED;
  assert.equal((await fetch(`${base}/api/device-encryption-key`)).status, 503);
  process.env.OCEANLENS_PQ_SEED = seed;
  const keyResponse = await fetch(`${base}/api/device-encryption-key`);
  assert.equal(keyResponse.status, 200);
  const descriptor = await keyResponse.json();
  const response = await fetch(`${base}/api/oceanlens/encrypted`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(pythonEnvelope(descriptor)) });
  assert.equal(response.status, 201);
  const accepted = await response.json();
  assert.deepEqual(Object.keys(accepted).sort(), ["accepted", "message_id"]);
  const point = await (await fetch(`${base}/api/oceanlens/point?lat=0&lon=0`)).json();
  assert.equal(point.latest_sensor.sensor_id, reading.sensor_id);
  process.env.OCEANLENS_REQUIRE_ENCRYPTED_INGEST = "true";
  const legacy = await fetch(`${base}/api/oceanlens/sensors`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(reading) });
  assert.equal(legacy.status, 426);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});
