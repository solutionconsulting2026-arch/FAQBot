import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./src/config.js";
import * as meetings from "./src/meetings.js";
import { processMeeting } from "./src/pipeline.js";
import { parseTranscript } from "./src/transcribe.js";
import { ask } from "./src/claude.js";
import { handleMcp } from "./src/mcp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable("x-powered-by");

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get("/healthz", (_req, res) => res.json({ ok: true }));

// ---- MCP connector for Claude (token-protected) ---------------------------
const mcpAuth = (req, res, next) => {
  if (!config.mcpToken) return next();
  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const token = req.params.token || bearer || req.query.token;
  if (token && safeEqual(token, config.mcpToken)) return next();
  res.status(401).json({ error: "invalid MCP token" });
};
const mcpRoute = [express.json({ limit: "4mb" }), mcpAuth, wrap(handleMcp)];
const mcpNoGet = (_req, res) => res.status(405).set("Allow", "POST").end();
app.post("/mcp", ...mcpRoute);
app.post("/mcp/:token", ...mcpRoute);
app.all(["/mcp", "/mcp/:token"], mcpNoGet);

// ---- Web app auth (single-user password) ----------------------------------
app.use((req, res, next) => {
  if (!config.appPassword) return next();
  const [scheme, value] = (req.headers.authorization || "").split(" ");
  if (scheme === "Basic" && value) {
    const pass = Buffer.from(value, "base64").toString().split(":").slice(1).join(":");
    if (safeEqual(pass, config.appPassword)) return next();
  }
  res.set("WWW-Authenticate", 'Basic realm="MeetMind"').status(401).send("Authentication required");
});

app.use(express.static(path.join(here, "public")));

// ---- API ------------------------------------------------------------------
const api = express.Router();
api.use(express.json({ limit: "10mb" }));

const load = wrap(async (req, res, next) => {
  req.meeting = await meetings.get(req.params.id);
  if (!req.meeting) return res.status(404).json({ error: "meeting not found" });
  next();
});

api.get("/config", (_req, res) =>
  res.json({
    transcription: config.transcription.provider,
    transcriptionReady:
      (config.transcription.provider === "deepgram" && Boolean(config.transcription.deepgramKey)) ||
      (config.transcription.provider === "whisper-local" && Boolean(config.transcription.whisperModel)),
    claude: config.claude.enabled,
    model: config.claude.model,
    storage: config.storage.driver,
    webhooks: config.webhooks.length,
    mcpUrl: `${config.publicUrl}/mcp${config.mcpToken ? "/<MCP_TOKEN>" : ""}`,
  }),
);

api.get("/meetings", wrap(async (_req, res) => res.json((await meetings.list()).map((m) => meetings.view(m)))));

api.post(
  "/meetings",
  wrap(async (req, res) => {
    const m = await meetings.create({ title: req.body?.title, hasVideo: Boolean(req.body?.hasVideo) });
    res.status(201).json(meetings.view(m));
  }),
);

api.put(
  "/meetings/:id/chunks/:kind/:seq",
  express.raw({ type: () => true, limit: "100mb" }),
  wrap(async (req, res) => {
    const { id, kind } = req.params;
    if (!meetings.MEDIA[kind]) return res.status(400).json({ error: "kind must be audio or video" });
    try {
      res.json(await meetings.appendChunk(id, kind, Number(req.params.seq), req.body));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message, expected: e.expected });
    }
  }),
);

api.post(
  "/meetings/:id/finish",
  load,
  wrap(async (req, res) => {
    if (req.meeting.status !== "recording") return res.json(meetings.view(req.meeting));
    const m = await meetings.commit(req.params.id, { durationSec: Number(req.body?.durationSec) || 0 });
    m.status = "transcribing";
    await meetings.save(m);
    processMeeting(m.id);
    res.json(meetings.view(m));
  }),
);

api.get("/meetings/:id", load, (req, res) => res.json(meetings.view(req.meeting, { full: true })));

api.patch(
  "/meetings/:id",
  load,
  wrap(async (req, res) => {
    const m = req.meeting;
    if (typeof req.body.title === "string" && req.body.title.trim()) {
      m.title = req.body.title.trim();
      m.autoTitle = false;
    }
    if (req.body.speakers && m.summary) {
      for (const [label, name] of Object.entries(req.body.speakers)) {
        const s = m.summary.speakers.find((x) => x.label === label);
        if (s) s.name = String(name);
        else m.summary.speakers.push({ label, name: String(name) });
      }
    }
    res.json(meetings.view(await meetings.save(m), { full: true }));
  }),
);

api.delete(
  "/meetings/:id",
  load,
  wrap(async (req, res) => {
    await meetings.remove(req.params.id);
    res.status(204).end();
  }),
);

api.post(
  "/meetings/:id/reprocess",
  load,
  wrap(async (req, res) => {
    const m = req.meeting;
    const summaryOnly = req.body?.step === "summary" && m.transcript;
    m.status = summaryOnly ? "summarizing" : "transcribing";
    await meetings.save(m);
    processMeeting(m.id, { skipTranscription: summaryOnly });
    res.json(meetings.view(m));
  }),
);

api.get("/meetings/:id/media/:kind", load, wrap(async (req, res) => {
  if (!meetings.MEDIA[req.params.kind] || !req.meeting.media[req.params.kind]) return res.sendStatus(404);
  await meetings.sendMedia(req.params.id, req.params.kind, req, res);
}));

api.get("/meetings/:id/export.md", load, (req, res) => {
  const name = req.meeting.title.replace(/[^\w.-]+/g, "_").slice(0, 60) || "meeting";
  res.type("text/markdown").attachment(`${name}.md`).send(meetings.toMarkdown(req.meeting));
});

api.post(
  "/meetings/:id/ask",
  load,
  wrap(async (req, res) => {
    const question = String(req.body?.question || "").trim();
    if (!question) return res.status(400).json({ error: "question is required" });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    try {
      await ask({ meetings: [req.meeting], question, history: req.body.history || [], onText: (t) => send("text", t) });
      send("done", {});
    } catch (e) {
      send("error", { message: e.message });
    }
    res.end();
  }),
);

// Import an existing recording (audio/video file) or a transcript (.vtt/.srt/.txt)
api.post(
  "/import/media",
  wrap(async (req, res) => {
    const kind = String(req.headers["content-type"] || "").startsWith("video/") ? "video" : "audio";
    const m = await meetings.create({ title: req.query.title || "Imported recording", source: "upload" });
    await meetings.writeUpload(m.id, kind, req);
    const committed = await meetings.commit(m.id);
    committed.status = "transcribing";
    await meetings.save(committed);
    processMeeting(m.id);
    res.status(201).json(meetings.view(committed));
  }),
);

api.post(
  "/import/transcript",
  wrap(async (req, res) => {
    const text = String(req.body?.text || "");
    if (!text.trim()) return res.status(400).json({ error: "text is required" });
    const m = await meetings.create({ title: req.body.title || "Imported transcript", source: "transcript" });
    m.transcript = parseTranscript(text);
    m.durationSec = Math.round(m.transcript.segments.at(-1)?.end || 0);
    m.status = "summarizing";
    await meetings.save(m);
    processMeeting(m.id, { skipTranscription: true });
    res.status(201).json(meetings.view(m));
  }),
);

app.use("/api", api);

app.use((err, _req, res, _next) => {
  console.error(err);
  if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
});

await meetings.recoverInterrupted((id) => processMeeting(id));

app.listen(config.port, () => {
  console.log(`MeetMind on ${config.publicUrl}`);
  console.log(`  storage: ${config.storage.driver} · transcription: ${config.transcription.provider} · claude: ${config.claude.enabled ? config.claude.model : "off"}`);
  console.log(`  MCP connector: ${config.publicUrl}/mcp${config.mcpToken ? "/<MCP_TOKEN>" : " (no token set!)"}`);
});
