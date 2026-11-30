import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { server } from "../server.mjs";
import { recordFields } from "../public/html.js";

let port;
const originalToken = process.env.OCEANLENS_INGEST_TOKEN;
before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = server.address().port;
});
after(async () => {
  if (originalToken === undefined) delete process.env.OCEANLENS_INGEST_TOKEN;
  else process.env.OCEANLENS_INGEST_TOKEN = originalToken;
  await new Promise((resolve) => server.close(resolve));
});
function request(path, { method = "GET", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const reading = { sensor_id: "test-sensor", latitude: 0, longitude: 0, timestamp: new Date().toISOString(), temperature: 12 };
const headers = { "content-type": "application/json", authorization: "Bearer test-only-token" };
const ingest = (body, extra = {}) => request("/api/oceanlens/sensors", { method: "POST", body: JSON.stringify(body), headers, ...extra });

test("ingestion fails closed and rejects missing or incorrect credentials", async () => {
  delete process.env.OCEANLENS_INGEST_TOKEN;
  assert.equal((await ingest(reading)).status, 503);
  process.env.OCEANLENS_INGEST_TOKEN = "test-only-token";
  for (const authorization of ["", "Bearer wrong", "test-only-token"]) {
    assert.equal((await ingest(reading, { headers: { ...headers, authorization } })).status, 401);
  }
});

test("authorized sensor and satellite ingestion still supports public readback", async () => {
  process.env.OCEANLENS_INGEST_TOKEN = "test-only-token";
  assert.equal((await ingest(reading)).status, 201);
  assert.equal((await request("/api/oceanlens/satellites", {
    method: "POST", headers, body: JSON.stringify({ satellite_source: "test", image_date: reading.timestamp, latitude: 0, longitude: 0 })
  })).status, 201);
  const response = await request("/api/oceanlens/point?lat=0&lon=0");
  assert.equal(response.status, 200);
  const data = JSON.parse(response.text);
  assert.equal(data.latest_sensor.sensor_id, reading.sensor_id);
  assert.equal(data.latest_satellite.satellite_source, "test");
});

test("invalid coordinates, dates, objects and oversized strings are rejected", async () => {
  process.env.OCEANLENS_INGEST_TOKEN = "test-only-token";
  for (const patch of [{ latitude: 91 }, { longitude: "0" }, { temperature: {} }, { timestamp: "bad" }, { source: {} }, { sensor_id: "x".repeat(257) }]) {
    assert.equal((await ingest({ ...reading, ...patch })).status, 400);
  }
  for (const input of [null, [], "text"]) assert.equal((await ingest(input)).status, 400);
});

test("JSON parsing enforces media type, syntax and byte limits", async () => {
  process.env.OCEANLENS_INGEST_TOKEN = "test-only-token";
  assert.equal((await ingest(reading, { headers: { ...headers, "content-type": "text/plain" } })).status, 415);
  assert.equal((await ingest(reading, { headers: { ...headers, "content-type": "application/jsonx" } })).status, 415);
  assert.equal((await ingest(reading, { body: "{" })).status, 400);
  assert.equal((await ingest(reading, { body: JSON.stringify({ ...reading, source: "é".repeat(40_000) }) })).status, 413);
  assert.equal((await request("/api/health")).status, 200);
});

test("hostile stored text renders as text, including formatted values", async () => {
  process.env.OCEANLENS_INGEST_TOKEN = "test-only-token";
  const payload = '<img src=x onerror="alert(1)">';
  assert.equal((await ingest({ ...reading, sensor_id: payload, source: payload })).status, 201);
  const html = recordFields({ source: payload, depth: payload, absent: null }, [
    ["source", "Source"], ["depth", "Depth", (value) => `${value} m`], ["absent", "Absent"]
  ]);
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img"));
  assert.ok(html.includes('<span class="missing">not reported</span>'));
});

test("static routing rejects encoded traversal, Windows separators and alternate streams", async () => {
  for (const path of ["/..%2fserver.mjs", "/..%5cpublic-private%5csecret.txt", "/app.js%3a$DATA", "/%00", "/%zz"]) {
    const response = await request(path);
    assert.ok([400, 403].includes(response.status), `${path}: ${response.status}`);
    assert.ok(!response.text.includes('import http from'));
  }
  assert.equal((await request("/app.js")).status, 200);
  assert.equal((await request("/html.js")).status, 200);
  assert.equal((await request("/", { method: "HEAD" })).text, "");
});

test("malformed Host and request targets cannot crash the server", async () => {
  assert.equal((await request("/api/health", { headers: { host: "[invalid" } })).status, 200);
  assert.equal((await request("//[invalid")).status, 400);
  const response = await request("/api/health");
  assert.equal(response.status, 200);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
});

test("concurrent and repeated manual refreshes cannot fan out upstream requests", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { ok: false, status: 503 };
  };
  try {
    const responses = await Promise.all(Array.from({ length: 8 }, () => request("/api/live/sync", { method: "POST" })));
    assert.ok(responses.every((response) => response.status === 200));
    // Two NOAA resources and the six configured IOOS datasets, once each.
    assert.equal(calls, 8);
    assert.equal((await request("/api/live/sync", { method: "POST" })).status, 200);
    assert.equal(calls, 8);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
