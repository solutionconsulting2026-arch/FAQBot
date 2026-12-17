// Meeting repository: metadata + media, backed by the configured storage driver.
// Recording chunks are spooled to local disk while a meeting is live, then
// committed to storage (local folder or S3 bucket) when the recording ends.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { config } from "./config.js";
import { storage } from "./storage.js";

export const MEDIA = {
  audio: { file: "audio.webm", type: "audio/webm" },
  video: { file: "video.webm", type: "video/webm" },
};

const spoolRoot = path.join(config.dataDir, "spool");
fs.mkdirSync(spoolRoot, { recursive: true });

const cache = new Map(); // id -> meeting
let loaded = false;

const key = (id, file) => `meetings/${id}/${file}`;
const spoolPath = (id, kind) => path.join(spoolRoot, id, MEDIA[kind].file);

async function loadAll() {
  if (loaded) return;
  const keys = await storage.list("meetings/");
  await Promise.all(
    keys
      .filter((k) => k.endsWith("/meeting.json"))
      .map(async (k) => {
        const m = await storage.getJSON(k);
        if (m?.id) cache.set(m.id, m);
      }),
  );
  loaded = true;
}

export async function save(m) {
  m.updatedAt = new Date().toISOString();
  cache.set(m.id, m);
  await storage.putJSON(key(m.id, "meeting.json"), m);
  return m;
}

export async function create({ title, source = "recording", hasVideo = false }) {
  const now = new Date();
  const m = {
    id: `${now.toISOString().slice(0, 10)}-${crypto.randomBytes(4).toString("hex")}`,
    title: title?.trim() || `Meeting ${now.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`,
    source,
    status: "recording", // recording -> transcribing -> summarizing -> ready | failed
    createdAt: now.toISOString(),
    durationSec: 0,
    media: { audio: false, video: false },
    hasVideo,
    nextSeq: { audio: 0, video: 0 },
    transcript: null, // { provider, segments: [{start,end,speaker,text}] }
    summary: null, // Claude structured summary
    error: null,
    deliveries: [],
  };
  await fsp.mkdir(path.join(spoolRoot, m.id), { recursive: true });
  return save(m);
}

export async function get(id) {
  if (cache.has(id)) return cache.get(id);
  const m = await storage.getJSON(key(id, "meeting.json"));
  if (m) cache.set(id, m);
  return m;
}

export async function list() {
  await loadAll();
  return [...cache.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// Append one recorder chunk. seq guards against out-of-order / duplicate uploads.
export async function appendChunk(id, kind, seq, buf) {
  const m = await get(id);
  if (!m) throw Object.assign(new Error("meeting not found"), { status: 404 });
  if (m.status !== "recording") throw Object.assign(new Error("meeting is not recording"), { status: 409 });
  const expected = m.nextSeq[kind];
  if (seq < expected) return { duplicate: true, nextSeq: expected };
  if (seq > expected) throw Object.assign(new Error(`expected chunk ${expected}`), { status: 409, expected });
  await fsp.mkdir(path.join(spoolRoot, id), { recursive: true });
  await fsp.appendFile(spoolPath(id, kind), buf);
  m.nextSeq[kind] = seq + 1;
  cache.set(id, m); // metadata persisted on finish; avoid a write per chunk
  return { nextSeq: m.nextSeq[kind] };
}

// Stream a whole uploaded file into the spool (for imported recordings).
export async function writeUpload(id, kind, readable) {
  await fsp.mkdir(path.join(spoolRoot, id), { recursive: true });
  await pipeline(readable, fs.createWriteStream(spoolPath(id, kind)));
}

// Move spooled media into permanent storage.
export async function commit(id, { durationSec } = {}) {
  const m = await get(id);
  for (const kind of Object.keys(MEDIA)) {
    const sp = spoolPath(id, kind);
    if (fs.existsSync(sp) && fs.statSync(sp).size > 0) {
      await storage.putFile(key(id, MEDIA[kind].file), sp, MEDIA[kind].type);
      m.media[kind] = true;
    }
  }
  await fsp.rm(path.join(spoolRoot, id), { recursive: true, force: true });
  if (durationSec) m.durationSec = Math.round(durationSec);
  return save(m);
}

// Local file path for a meeting's media (downloads from S3 into a temp file if needed).
export async function mediaFile(id, kind) {
  const k = key(id, MEDIA[kind].file);
  const local = await storage.localPath(k);
  if (local) return { file: local, cleanup: async () => {} };
  const tmpDir = await fsp.mkdtemp(path.join(spoolRoot, "dl-"));
  const file = await storage.download(k, path.join(tmpDir, MEDIA[kind].file));
  return { file, cleanup: () => fsp.rm(tmpDir, { recursive: true, force: true }) };
}

export function sendMedia(id, kind, req, res) {
  return storage.sendMedia(key(id, MEDIA[kind].file), req, res, MEDIA[kind].type);
}

export async function remove(id) {
  cache.delete(id);
  await storage.remove(`meetings/${id}/`);
  await fsp.rm(path.join(spoolRoot, id), { recursive: true, force: true });
}

// Recover meetings left in "recording" after a crash/restart: commit whatever was spooled.
export async function recoverInterrupted(onRecovered) {
  for (const m of await list()) {
    if (m.status !== "recording") continue;
    if (Date.now() - Date.parse(m.updatedAt || m.createdAt) < 10 * 60 * 1000) continue; // may still be live
    const dir = path.join(spoolRoot, m.id);
    if (fs.existsSync(dir)) {
      await commit(m.id);
      onRecovered?.(m.id);
    } else {
      m.status = "failed";
      m.error = "Recording was interrupted before any audio was saved.";
      await save(m);
    }
  }
}

// ---- Transcript helpers ---------------------------------------------------

export function fmtTime(sec = 0) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function speakerName(m, label) {
  const named = m.summary?.speakers?.find((s) => s.label === label)?.name;
  return named || label;
}

export function transcriptText(m, { names = true } = {}) {
  const segs = m.transcript?.segments || [];
  return segs
    .map((s) => `[${fmtTime(s.start)}] ${s.speaker ? `${names ? speakerName(m, s.speaker) : s.speaker}: ` : ""}${s.text}`)
    .join("\n");
}

export function toMarkdown(m) {
  const s = m.summary;
  const out = [`# ${m.title}`, "", `*${new Date(m.createdAt).toUTCString()} · ${fmtTime(m.durationSec)}*`, ""];
  if (s) {
    out.push("## Summary", "", s.summary, "");
    if (s.decisions?.length) out.push("## Decisions", "", ...s.decisions.map((d) => `- ${d}`), "");
    if (s.action_items?.length)
      out.push(
        "## Action items",
        "",
        ...s.action_items.map((a) => `- [ ] ${a.task}${a.owner ? ` — **${a.owner}**` : ""}${a.due ? ` (due ${a.due})` : ""}`),
        "",
      );
    if (s.open_questions?.length) out.push("## Open questions", "", ...s.open_questions.map((q) => `- ${q}`), "");
  }
  if (m.transcript?.segments?.length) out.push("## Transcript", "", transcriptText(m), "");
  return out.join("\n");
}

// Public shape (drops internal fields)
export function view(m, { full = false } = {}) {
  const { nextSeq, ...rest } = m;
  if (full) return rest;
  const { transcript, ...light } = rest;
  return { ...light, segmentCount: transcript?.segments?.length || 0 };
}
