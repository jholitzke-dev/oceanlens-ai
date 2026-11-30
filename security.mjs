import { createHash, timingSafeEqual } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function requireIngestToken(req) {
  const token = process.env.OCEANLENS_INGEST_TOKEN;
  if (!token) throw new HttpError(503, "Device ingestion is not configured");
  const supplied = req.headers.authorization || "";
  const digest = (value) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(digest(supplied), digest(`Bearer ${token}`))) {
    throw new HttpError(401, "A valid ingestion bearer token is required");
  }
}

export async function readJsonBody(req, limit = 64 * 1024) {
  if ((req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new HttpError(413, "Payload too large");
    }
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new HttpError(400, "Invalid JSON"); }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "A JSON object is required");
  }
  return input;
}

export function validateObservation(input, satellite = false) {
  for (const [key, min, max] of [["latitude", -90, 90], ["longitude", -180, 180]]) {
    if (typeof input[key] !== "number" || !Number.isFinite(input[key]) || input[key] < min || input[key] > max) {
      throw new HttpError(400, `${key} must be a finite number between ${min} and ${max}`);
    }
  }
  const id = satellite ? "satellite_source" : "sensor_id";
  const date = satellite ? "image_date" : "timestamp";
  if (typeof input[id] !== "string" || !input[id].trim() || input[id].length > 256) {
    throw new HttpError(400, `${id} must be a nonempty string of at most 256 characters`);
  }
  if (typeof input[date] !== "string" || !Number.isFinite(Date.parse(input[date]))) {
    throw new HttpError(400, `${date} must be a valid date string`);
  }
  const textFields = new Set([id, date, "source", "provenance", "record_id", "image_url"]);
  for (const [key, value] of Object.entries(input)) {
    if (textFields.has(key)) {
      if (value != null && (typeof value !== "string" || value.length > 2048)) {
        throw new HttpError(400, `${key} must be a string of at most 2048 characters`);
      }
    } else if (value != null && value !== "" && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new HttpError(400, `${key} must be a finite number`);
    }
  }
}

export function publicFilePath(publicDir, pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); }
  catch { throw new HttpError(400, "Invalid URL encoding"); }
  // Reject platform-dependent separators and Windows alternate data streams.
  if (decoded.includes("\\") || decoded.includes(":") || decoded.includes("\0")) {
    throw new HttpError(403, "Forbidden");
  }
  const file = resolve(publicDir, decoded === "/" ? "index.html" : `.${decoded}`);
  const rel = relative(publicDir, file);
  if (!rel || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) {
    throw new HttpError(403, "Forbidden");
  }
  return file;
}
