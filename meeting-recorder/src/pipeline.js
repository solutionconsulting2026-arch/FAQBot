// Post-meeting pipeline: transcribe -> Claude notes -> deliver (webhooks).
import * as meetings from "./meetings.js";
import { transcribe } from "./transcribe.js";
import { summarize } from "./claude.js";
import { config } from "./config.js";

const running = new Set();

export function processMeeting(id, opts = {}) {
  if (running.has(id)) return;
  running.add(id);
  run(id, opts)
    .catch((e) => console.error(`[pipeline] ${id}:`, e))
    .finally(() => running.delete(id));
}

async function run(id, { skipTranscription = false } = {}) {
  let m = await meetings.get(id);
  const step = async (status) => {
    m.status = status;
    m.error = null;
    await meetings.save(m);
  };
  try {
    if (!skipTranscription || !m.transcript) {
      if (!m.media.audio && !m.media.video) throw new Error("No audio was captured for this meeting.");
      await step("transcribing");
      const { file, cleanup } = await meetings.mediaFile(id, m.media.audio ? "audio" : "video");
      try {
        m.transcript = await transcribe(file);
      } finally {
        await cleanup();
      }
      if (!m.durationSec && m.transcript.segments.length) m.durationSec = Math.round(m.transcript.segments.at(-1).end);
      await meetings.save(m);
    }
    if (!m.transcript.segments.length) throw new Error("Transcription returned no speech.");

    if (config.claude.enabled) {
      await step("summarizing");
      m.summary = await summarize(m);
      if (m.autoTitle !== false && m.summary.title && /^Meeting \d|^Untitled|^Imported/.test(m.title)) m.title = m.summary.title;
    }
    await step("ready");
    await deliver(m);
  } catch (e) {
    m.status = "failed";
    m.error = e.message;
    await meetings.save(m);
    throw e;
  }
}

// Push every finished meeting to the configured webhooks (Slack, Teams, Zapier, n8n, your own API...).
async function deliver(m) {
  if (!config.webhooks.length) return;
  const link = `${config.publicUrl}/#/m/${m.id}`;
  for (const url of config.webhooks) {
    let body;
    if (url.includes("hooks.slack.com")) {
      const s = m.summary;
      const actions = s?.action_items?.map((a) => `• ${a.task}${a.owner ? ` — *${a.owner}*` : ""}`).join("\n");
      body = {
        text: `*${m.title}* (${meetings.fmtTime(m.durationSec)})\n${s?.summary || "Transcript ready."}${
          actions ? `\n\n*Action items*\n${actions}` : ""
        }\n<${link}|Open meeting>`,
      };
    } else {
      body = {
        event: "meeting.ready",
        link,
        meeting: meetings.view(m, { full: true }),
        markdown: meetings.toMarkdown(m),
      };
    }
    const entry = { url: url.replace(/\/\/([^/]+).*/, "//$1/…"), at: new Date().toISOString() };
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      entry.status = r.status;
    } catch (e) {
      entry.error = e.message;
    }
    m.deliveries = [...(m.deliveries || []), entry].slice(-10);
  }
  await meetings.save(m);
}
