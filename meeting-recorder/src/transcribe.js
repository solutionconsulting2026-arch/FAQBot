// Speech-to-text. Claude reads text, not audio, so a transcription engine runs first.
//   deepgram      – cloud, fast, speaker diarization (DEEPGRAM_API_KEY)
//   whisper-local – fully offline via whisper.cpp + ffmpeg (WHISPER_MODEL)
// Every provider returns { provider, language, segments: [{ start, end, speaker, text }] }.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { config } from "./config.js";

const t = config.transcription;

function run(bin, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    p.on("error", (e) => reject(new Error(`${bin} could not start: ${e.message}`)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${bin} exited ${code}: ${err}`))));
  });
}

async function deepgram(file) {
  if (!t.deepgramKey) throw new Error("DEEPGRAM_API_KEY is not set. Add it to .env (free key at console.deepgram.com), then click Re-run.");
  const qs = new URLSearchParams({
    model: t.deepgramModel,
    smart_format: "true",
    punctuate: "true",
    diarize: "true",
    utterances: "true",
    paragraphs: "true",
  });
  if (t.language) qs.set("language", t.language);
  else qs.set("detect_language", "true");
  const size = (await fsp.stat(file)).size;
  const res = await fetch(`https://api.deepgram.com/v1/listen?${qs}`, {
    method: "POST",
    headers: { Authorization: `Token ${t.deepgramKey}`, "Content-Type": "audio/webm", "Content-Length": String(size) },
    body: fs.createReadStream(file),
    duplex: "half",
  });
  if (!res.ok) throw new Error(`Deepgram ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const data = await res.json();
  const utts = data.results?.utterances || [];
  return {
    provider: "deepgram",
    language: data.results?.channels?.[0]?.detected_language || t.language || null,
    segments: utts.map((u) => ({
      start: u.start,
      end: u.end,
      speaker: `Speaker ${Number(u.speaker ?? 0) + 1}`,
      text: u.transcript.trim(),
    })),
  };
}

async function whisperLocal(file) {
  if (!t.whisperModel) throw new Error("WHISPER_MODEL (path to a ggml model) is not set");
  const dir = await fsp.mkdtemp(path.join(path.dirname(file), "whisper-"));
  try {
    const wav = path.join(dir, "audio.wav");
    await run(t.ffmpegBin, ["-y", "-i", file, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav]);
    const outBase = path.join(dir, "out");
    const args = ["-m", t.whisperModel, "-f", wav, "-oj", "-of", outBase];
    if (t.language) args.push("-l", t.language);
    else args.push("-l", "auto");
    await run(t.whisperBin, args);
    const data = JSON.parse(await fsp.readFile(`${outBase}.json`, "utf8"));
    return {
      provider: "whisper-local",
      language: data.result?.language || t.language || null,
      segments: (data.transcription || [])
        .map((s) => ({ start: s.offsets.from / 1000, end: s.offsets.to / 1000, speaker: null, text: s.text.trim() }))
        .filter((s) => s.text),
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

export async function transcribe(file) {
  switch (t.provider) {
    case "deepgram":
      return deepgram(file);
    case "whisper-local":
      return whisperLocal(file);
    case "none":
      throw new Error(
        "No transcription provider configured. Set DEEPGRAM_API_KEY, or TRANSCRIBE_PROVIDER=whisper-local with WHISPER_MODEL.",
      );
    default:
      throw new Error(`Unknown TRANSCRIBE_PROVIDER "${t.provider}"`);
  }
}

// Parse a pasted/uploaded transcript (.vtt, .srt or "Name: text" lines) into segments.
export function parseTranscript(text) {
  const toSec = (ts) => {
    const p = ts.replace(",", ".").split(":").map(Number);
    return p.reduce((acc, v) => acc * 60 + v, 0);
  };
  const segments = [];
  const cue = /(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*((\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})/;
  const blocks = text.replace(/\r/g, "").split(/\n\s*\n/);
  const isCaptions = cue.test(text);
  if (isCaptions) {
    for (const b of blocks) {
      const lines = b.split("\n").filter(Boolean);
      const i = lines.findIndex((l) => cue.test(l));
      if (i < 0) continue;
      const [a, z] = lines[i].split("-->").map((x) => toSec(x.trim().split(" ")[0]));
      let body = lines.slice(i + 1).join(" ");
      let speaker = null;
      const v = body.match(/^<v\s+([^>]+)>/);
      if (v) speaker = v[1].trim();
      body = body.replace(/<[^>]+>/g, "").trim();
      const named = !speaker && body.match(/^([A-Z][\w .'-]{0,40}):\s+(.*)$/);
      if (named) [speaker, body] = [named[1], named[2]];
      if (body) segments.push({ start: a, end: z, speaker, text: body });
    }
  } else {
    let tsec = 0;
    for (const line of text.replace(/\r/g, "").split("\n")) {
      if (!line.trim()) continue;
      const m = line.match(/^\s*(?:\[?((?:\d{1,2}:)?\d{1,2}:\d{2})\]?\s*)?(?:([^:]{1,40}):\s+)?(.*)$/);
      if (m[1]) tsec = toSec(m[1]);
      segments.push({ start: tsec, end: tsec, speaker: m[2]?.trim() || null, text: m[3].trim() });
    }
  }
  return { provider: "import", language: null, segments };
}
