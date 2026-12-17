// MeetMind front-end: bot-less meeting recorder + meeting library.
const $ = (s, el = document) => el.querySelector(s);
const main = $("#main");
const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = (sec = 0) => {
  const s = Math.max(0, Math.floor(sec)), h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0"), ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};
const api = async (url, opts = {}) => {
  const r = await fetch(`/api${url}`, {
    ...opts,
    headers: opts.body && !(opts.body instanceof Blob) ? { "Content-Type": "application/json", ...opts.headers } : opts.headers,
    body: opts.body && !(opts.body instanceof Blob) && typeof opts.body !== "string" ? JSON.stringify(opts.body) : opts.body,
  });
  if (!r.ok) throw Object.assign(new Error((await r.json().catch(() => ({}))).error || r.statusText), { status: r.status });
  return r.status === 204 ? null : r.json();
};
let CONFIG = {};
let meetingsCache = [];
let recorder = null; // active Recorder

// ---------------------------------------------------------------------------
// Recorder: captures tab/screen audio (+ mic), records in 5s chunks and streams
// them to the server so nothing is lost if the browser crashes mid-meeting.
// ---------------------------------------------------------------------------
class ChunkUploader {
  constructor(meetingId, kind) {
    Object.assign(this, { meetingId, kind, seq: 0, queue: [], busy: false, failed: false });
  }
  push(blob) {
    if (!blob.size) return;
    this.queue.push(blob);
    this.pump().catch((e) => console.error("chunk upload failed", e));
  }
  async pump() {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length) {
      const blob = this.queue[0];
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await fetch(`/api/meetings/${this.meetingId}/chunks/${this.kind}/${this.seq}`, { method: "PUT", body: blob });
          if (r.status === 409) {
            const { expected } = await r.json();
            if (expected != null && expected > this.seq) { this.seq = expected; break; }
          }
          if (!r.ok) throw new Error(r.statusText);
          this.seq++;
          break;
        } catch (e) {
          if (attempt >= 8) { this.failed = true; this.busy = false; throw e; }
          await new Promise((res) => setTimeout(res, Math.min(1000 * 2 ** attempt, 15000)));
        }
      }
      this.queue.shift();
    }
    this.busy = false;
  }
  async drain() {
    while (this.busy || this.queue.length) {
      if (this.failed) throw new Error("Upload failed — check your connection. The recording so far is saved on the server.");
      if (!this.busy) await this.pump();
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

const pickType = (types) => types.find((t) => MediaRecorder.isTypeSupported(t)) || "";

class Recorder {
  constructor({ title, mic, video, onLevel, onStatus, onStop }) {
    Object.assign(this, { title, wantMic: mic, wantVideo: video, onLevel, onStatus, onStop });
    this.recorders = [];
    this.streams = [];
  }

  async start() {
    const display = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 15 },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
      systemAudio: "include",
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    });
    this.streams.push(display);
    const hasMeetingAudio = display.getAudioTracks().length > 0;

    let mic = null;
    if (this.wantMic) {
      try {
        mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        this.streams.push(mic);
      } catch {
        this.onStatus("Microphone blocked — recording meeting audio only.", true);
      }
    }
    if (!hasMeetingAudio && !mic) {
      this.cleanup();
      throw new Error("No audio to record. Re-share and tick “Share tab audio” / “Share system audio”, or allow the microphone.");
    }
    if (!hasMeetingAudio) this.onStatus("No meeting audio shared — only your microphone is being recorded.", true);

    // Mix meeting audio + mic into one track.
    this.ctx = new AudioContext();
    const dest = this.ctx.createMediaStreamDestination();
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 512;
    for (const s of [hasMeetingAudio ? new MediaStream(display.getAudioTracks()) : null, mic]) {
      if (!s) continue;
      const src = this.ctx.createMediaStreamSource(s);
      src.connect(dest);
      src.connect(analyser);
    }
    const buf = new Uint8Array(analyser.fftSize);
    const tick = () => {
      if (!this.ctx) return;
      analyser.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      this.onLevel(Math.min(1, peak / 64));
      this.raf = requestAnimationFrame(tick);
    };
    tick();

    const meeting = await api("/meetings", { method: "POST", body: { title: this.title, hasVideo: this.wantVideo } });
    this.meetingId = meeting.id;

    const add = (kind, stream, mimeType, bits) => {
      const up = new ChunkUploader(meeting.id, kind);
      const rec = new MediaRecorder(stream, { mimeType, ...bits });
      rec.ondataavailable = (e) => up.push(e.data);
      rec.start(5000);
      this.recorders.push({ rec, up });
    };
    add("audio", dest.stream, pickType(["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]), { audioBitsPerSecond: 64000 });
    if (this.wantVideo) {
      const vStream = new MediaStream([...display.getVideoTracks(), ...dest.stream.getAudioTracks()]);
      add("video", vStream, pickType(["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]), {
        videoBitsPerSecond: 1_200_000, audioBitsPerSecond: 64000,
      });
    }

    // The meeting "ends" when the user stops sharing or closes the shared tab.
    display.getVideoTracks()[0].addEventListener("ended", () => this.stop());
    this.startedAt = Date.now();
    window.addEventListener("beforeunload", this.guard);
    return meeting;
  }

  guard = (e) => { e.preventDefault(); e.returnValue = ""; };

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    const duration = (Date.now() - this.startedAt) / 1000;
    this.onStatus("Saving the last few seconds…");
    await Promise.all(this.recorders.map(({ rec }) => new Promise((res) => {
      if (rec.state === "inactive") return res();
      rec.addEventListener("stop", res, { once: true });
      rec.stop();
    })));
    this.cleanup();
    this.onStatus("Uploading…");
    await Promise.all(this.recorders.map(({ up }) => up.drain()));
    const m = await api(`/meetings/${this.meetingId}/finish`, { method: "POST", body: { durationSec: duration } });
    window.removeEventListener("beforeunload", this.guard);
    this.onStop(m);
  }

  cleanup() {
    cancelAnimationFrame(this.raf);
    this.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    this.ctx?.close();
    this.ctx = null;
  }
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
function renderRecorder() {
  main.replaceChildren($("#tpl-recorder").content.cloneNode(true));
  const root = $(".recorder"), btn = $("#recBtn"), label = $("#recLabel"), status = $("#recStatus");
  const setStatus = (t, err) => { status.textContent = t || ""; status.classList.toggle("err", !!err); };
  $("#sysInfo").innerHTML = [
    `Transcription: ${CONFIG.transcription}`,
    `Claude: ${CONFIG.claude ? CONFIG.model : "off"}`,
    `Storage: ${CONFIG.storage}`,
  ].map((t) => `<span class="pill">${esc(t)}</span>`).join("");
  if (!CONFIG.transcriptionReady) setStatus(CONFIG.transcription === "deepgram" ? "DEEPGRAM_API_KEY is not set on the server — recordings will be saved, and transcribed once you add the key and click Re-run." : "Transcription is not configured on the server — recordings will be saved but not transcribed.", true);
  if (!navigator.mediaDevices?.getDisplayMedia) setStatus("This browser cannot capture meeting audio. Use Chrome or Edge on desktop.", true);

  let timer;
  const syncUi = () => {
    const on = !!recorder && !recorder.stopping;
    root.classList.toggle("recording", on);
    label.textContent = on ? "Stop & process" : "Start recording";
    clearInterval(timer);
    if (on) timer = setInterval(() => ($("#timer").textContent = fmt((Date.now() - recorder.startedAt) / 1000)), 500);
  };
  if (recorder) { syncUi(); setStatus("Recording in progress."); }

  btn.onclick = async () => {
    if (recorder) { btn.disabled = true; await recorder.stop(); return; }
    setStatus("");
    const r = new Recorder({
      title: $("#recTitle").value,
      mic: $("#optMic").checked,
      video: $("#optVideo").checked,
      onLevel: (v) => { const bar = $("#meterBar"); if (bar) bar.style.width = `${v * 100}%`; },
      onStatus: (t, err) => document.contains(status) && setStatus(t, err),
      onStop: async (m) => { recorder = null; clearInterval(timer); await refreshList(); location.hash = `#/m/${m.id}`; },
    });
    try {
      await r.start();
      recorder = r;
      syncUi();
      setStatus("Recording. It stops automatically when you stop sharing.");
      refreshList();
    } catch (e) {
      r.cleanup();
      if (e.name !== "NotAllowedError") setStatus(e.message, true);
    }
  };
}

const segText = (m, s) => (s.speaker ? (m.summary?.speakers?.find((x) => x.label === s.speaker)?.name || s.speaker) : "");

async function renderMeeting(id) {
  let m;
  try { m = await api(`/meetings/${id}`); } catch { main.innerHTML = `<p class="empty">Meeting not found.</p>`; return; }
  const busy = ["recording", "transcribing", "summarizing"].includes(m.status);
  const s = m.summary;
  const media = m.media.video ? `<video id="player" controls preload="metadata" src="/api/meetings/${m.id}/media/video"></video>`
    : m.media.audio ? `<audio id="player" controls preload="metadata" src="/api/meetings/${m.id}/media/audio"></audio>` : "";
  main.innerHTML = `
    <div class="head">
      <div>
        <h1 contenteditable="true" spellcheck="false" id="title">${esc(m.title)}</h1>
        <div class="muted">${new Date(m.createdAt).toLocaleString()} · ${fmt(m.durationSec)} · <span class="pill ${m.status}">${m.status}</span></div>
      </div>
      <div class="actions">
        <button class="btn" id="copyClaude" ${m.transcript ? "" : "disabled"}>Copy for Claude</button>
        <button class="btn" id="openClaude" ${m.transcript ? "" : "disabled"}>Open in Claude</button>
        <a class="btn" href="/api/meetings/${m.id}/export.md" ${m.transcript ? "" : "hidden"}>Export .md</a>
        <button class="btn" id="reprocess" ${busy ? "disabled" : ""}>Re-run</button>
        <button class="btn danger" id="del">Delete</button>
      </div>
    </div>
    ${busy ? `<div class="banner">${m.status === "recording" ? "Recording in progress…" : m.status === "transcribing" ? "Transcribing audio…" : "Claude is writing the notes…"}</div>` : ""}
    ${m.status === "failed" ? `<div class="banner err">${esc(m.error)}</div>` : ""}
    <div class="player">${media}</div>
    <div class="tabs">
      <button class="tab on" data-p="notes">Notes</button>
      <button class="tab" data-p="transcript">Transcript${m.transcript ? ` (${m.transcript.segments.length})` : ""}</button>
      <button class="tab" data-p="ask">Ask Claude</button>
    </div>
    <div class="pane" id="p-notes">${notesHtml(m)}</div>
    <div class="pane" id="p-transcript" hidden>
      <input class="search" id="tq" placeholder="Search transcript…" style="width:100%;margin:14px 0;background:#fff;color:inherit;border-color:var(--line)" />
      <div id="segs"></div>
    </div>
    <div class="pane" id="p-ask" hidden>
      <div class="chat" id="chat"></div>
      <form class="ask" id="askForm"><input id="q" placeholder="${CONFIG.claude ? "e.g. What did we agree on pricing? Draft the follow-up email." : "Needs ANTHROPIC_API_KEY on the server — or use Open in Claude / the connector"}" ${CONFIG.claude && m.transcript ? "" : "disabled"} /><button class="btn primary">Ask</button></form>
    </div>`;

  document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("on", x === t));
    document.querySelectorAll(".pane").forEach((p) => (p.hidden = p.id !== `p-${t.dataset.p}`));
  }));

  const player = $("#player");
  const seek = (sec) => { if (player) { player.currentTime = sec; player.play(); } };
  main.querySelectorAll("[data-seek]").forEach((el) => (el.onclick = () => seek(Number(el.dataset.seek))));

  // Transcript with search + follow-along highlight
  const drawSegs = (q = "") => {
    const segs = m.transcript?.segments || [];
    const rx = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi") : null;
    $("#segs").innerHTML = segs.length
      ? segs.filter((x) => !rx || x.text.match(rx)).map((x) => `
        <div class="seg" data-start="${x.start}"><span class="ts" data-seek="${x.start}">${fmt(x.start)}</span>
        <span class="sp">${esc(segText(m, x))}</span><span class="tx">${rx ? esc(x.text).replace(rx, (w) => `<mark>${w}</mark>`) : esc(x.text)}</span></div>`).join("")
      : `<p class="empty">No transcript yet.</p>`;
    $("#segs").querySelectorAll("[data-seek]").forEach((el) => (el.onclick = () => seek(Number(el.dataset.seek))));
  };
  drawSegs();
  $("#tq").oninput = (e) => drawSegs(e.target.value.trim());
  player?.addEventListener("timeupdate", () => {
    let current;
    document.querySelectorAll(".seg").forEach((el) => { el.classList.remove("now"); if (Number(el.dataset.start) <= player.currentTime) current = el; });
    current?.classList.add("now");
  });

  // Title rename
  const title = $("#title");
  title.onkeydown = (e) => e.key === "Enter" && (e.preventDefault(), title.blur());
  title.onblur = async () => {
    if (title.textContent.trim() && title.textContent.trim() !== m.title) {
      await api(`/meetings/${m.id}`, { method: "PATCH", body: { title: title.textContent.trim() } });
      refreshList();
    }
  };

  // Speaker rename
  main.querySelectorAll("[data-speaker]").forEach((el) => (el.onclick = async () => {
    const name = prompt(`Name for ${el.dataset.speaker}`, el.dataset.name || "");
    if (name == null) return;
    await api(`/meetings/${m.id}`, { method: "PATCH", body: { speakers: { [el.dataset.speaker]: name } } });
    renderMeeting(m.id);
  }));

  $("#copyClaude").onclick = async () => {
    const md = await (await fetch(`/api/meetings/${m.id}/export.md`)).text();
    await navigator.clipboard.writeText(`Here are the notes and transcript from my meeting "${m.title}". \n\n${md}`);
    $("#copyClaude").textContent = "Copied ✓";
  };
  $("#openClaude").onclick = () => {
    const head = `Meeting: ${m.title} (${new Date(m.createdAt).toDateString()})`;
    let brief;
    if (s) {
      brief = [head, "", s.summary, "", "Action items:", ...s.action_items.map((a) => `- ${a.task}${a.owner ? ` (${a.owner})` : ""}`), "",
        "Help me follow up on this meeting."].join("\n");
    } else {
      // No API key on the server: let Claude (your claude.ai plan) write the notes.
      const lines = m.transcript.segments.map((x) => `[${fmt(x.start)}] ${x.speaker ? `${segText(m, x)}: ` : ""}${x.text}`).join("\n");
      const budget = 6000;
      brief = `${head}\n\nWrite crisp meeting notes: summary, decisions, action items (owner, due date), open questions.${
        lines.length > budget ? " The transcript below is cut short; fetch the full one with the MeetMind connector (get_meeting) if it is connected." : ""
      }\n\n<transcript>\n${lines.slice(0, budget)}\n</transcript>`;
    }
    window.open(`https://claude.ai/new?q=${encodeURIComponent(brief)}`, "_blank");
  };
  $("#reprocess").onclick = async () => {
    const step = m.transcript && confirm("Keep the transcript and only regenerate Claude's notes?\n(Cancel = re-transcribe from audio)") ? "summary" : "all";
    await api(`/meetings/${m.id}/reprocess`, { method: "POST", body: { step } });
    renderMeeting(m.id);
  };
  $("#del").onclick = async () => {
    if (!confirm(`Delete "${m.title}" and its recording?`)) return;
    await api(`/meetings/${m.id}`, { method: "DELETE" });
    await refreshList();
    location.hash = "#/";
  };

  // Ask Claude (streamed)
  const history = [];
  $("#askForm").onsubmit = async (e) => {
    e.preventDefault();
    const q = $("#q").value.trim();
    if (!q) return;
    $("#q").value = "";
    const chat = $("#chat");
    chat.insertAdjacentHTML("beforeend", `<div class="msg user">${esc(q)}</div><div class="msg bot">…</div>`);
    const out = chat.lastElementChild;
    let answer = "";
    const r = await fetch(`/api/meetings/${m.id}/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: q, history }) });
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = block.match(/^event: (.*)$/m)?.[1], data = JSON.parse(block.match(/^data: (.*)$/m)?.[1] || "null");
        if (ev === "text") answer += data, (out.textContent = answer);
        if (ev === "error") out.textContent = `Error: ${data.message}`;
      }
    }
    history.push({ role: "user", content: q }, { role: "assistant", content: answer });
  };

  if (busy) setTimeout(() => location.hash === `#/m/${id}` && renderMeeting(id).then(refreshList), 4000);
}

function notesHtml(m) {
  const s = m.summary;
  if (!s) {
    if (m.transcript && !CONFIG.claude) return `<div class="empty"><p><b>Transcript ready.</b> Get the notes from Claude on your own Claude plan — no API key needed:</p>
      <ul class="clean"><li><b>Open in Claude</b> — starts a chat with this transcript and asks for notes.</li>
      <li><b>Copy for Claude</b> — copies the full transcript to paste into any Claude chat.</li>
      <li><b>Connect to Claude</b> (sidebar) — then just ask Claude “summarise my latest meeting”.</li></ul></div>`;
    return `<p class="empty">${m.status === "failed" ? "No notes." : "Notes will appear here when processing finishes."}</p>`;
  }
  const li = (arr) => (arr?.length ? `<ul class="clean">${arr.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : `<p class="muted">None.</p>`);
  return `
    <h2>Summary</h2><div class="summary">${esc(s.summary)}</div>
    <div class="grid">
      <div class="card"><h2>Action items</h2>${s.action_items.length ? s.action_items.map((a) => `
        <div class="ai"><div>${esc(a.task)}${a.due ? `<div class="d">Due ${esc(a.due)}</div>` : ""}</div><div class="o">${esc(a.owner)}</div></div>`).join("") : `<p class="muted">None.</p>`}</div>
      <div class="card"><h2>Decisions</h2>${li(s.decisions)}</div>
      <div class="card"><h2>Key points</h2>${li(s.key_points)}</div>
      <div class="card"><h2>Open questions</h2>${li(s.open_questions)}</div>
      <div class="card"><h2>Chapters</h2>${s.topics.length ? `<ul class="clean">${s.topics.map((t) => `<li><span class="topic" data-seek="${t.start_seconds}">${fmt(t.start_seconds)}</span> ${esc(t.title)}</li>`).join("")}</ul>` : `<p class="muted">—</p>`}</div>
      <div class="card"><h2>Speakers <span class="muted" style="text-transform:none;letter-spacing:0">(click to rename)</span></h2>${s.speakers.length ? `<ul class="clean">${s.speakers.map((sp) => `<li><span class="topic" data-speaker="${esc(sp.label)}" data-name="${esc(sp.name)}">${esc(sp.name || sp.label)}</span>${sp.name && sp.name !== sp.label ? ` <span class="muted">(${esc(sp.label)})</span>` : ""}</li>`).join("")}</ul>` : `<p class="muted">—</p>`}</div>
    </div>
    <p class="muted" style="font-size:12px;margin-top:16px">Notes by ${esc(s.model)} · sentiment: ${esc(s.sentiment)}</p>`;
}

// ---------------------------------------------------------------------------
// Sidebar, dialogs, routing
// ---------------------------------------------------------------------------
async function refreshList() {
  meetingsCache = await api("/meetings");
  drawList();
}
function drawList() {
  const q = $("#search").value.toLowerCase();
  const current = location.hash.split("/")[2];
  $("#list").innerHTML = meetingsCache
    .filter((m) => !q || `${m.title} ${m.summary?.summary || ""}`.toLowerCase().includes(q))
    .map((m) => `<a class="item ${m.id === current ? "active" : ""}" href="#/m/${m.id}">
      <div class="t">${esc(m.title)}</div>
      <div class="m">${new Date(m.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })} · ${fmt(m.durationSec)}
      ${m.status !== "ready" ? `<span class="pill ${m.status}">${m.status}</span>` : ""}</div></a>`)
    .join("") || `<p class="muted" style="padding:10px;font-size:13px">No meetings yet.</p>`;
}

function dialog(html) {
  $("#dlgBody").innerHTML = html;
  $("#dlg").showModal();
}

$("#connectBtn").onclick = () => {
  const url = CONFIG.mcpUrl;
  dialog(`<h1>Send meetings to Claude</h1>
    <p class="muted">MeetMind runs an MCP server. Connect it once and Claude can pull every meeting's notes and transcript on request — e.g. “summarise my latest meeting” or “what did I promise the client last week?”.</p>
    <h2>Claude.ai / Claude Desktop</h2>
    <p>Settings → Connectors → <b>Add custom connector</b>, URL:</p><pre>${esc(url)}</pre>
    <h2>Claude Code</h2>
    <pre>claude mcp add --transport http meetmind ${esc(url)}</pre>
    <h2>Tools exposed</h2>
    <p class="muted"><code>get_latest_meeting</code> · <code>list_meetings</code> · <code>get_meeting</code> · <code>search_transcripts</code> · <code>list_action_items</code></p>
    <p class="muted">The server must be reachable from the internet for claude.ai (set PUBLIC_URL; use a tunnel such as Cloudflare Tunnel or ngrok when running locally). ${CONFIG.webhooks ? `${CONFIG.webhooks} webhook(s) also receive every finished meeting.` : "Add WEBHOOK_URLS to also push every finished meeting to Slack, Teams, Zapier or n8n."}</p>`);
};

$("#importBtn").onclick = () => {
  dialog(`<h1>Import</h1>
    <h2>Recording file</h2><p class="muted">Audio or video from Zoom, Teams, Meet, a phone…</p>
    <input type="file" id="impFile" accept="audio/*,video/*" /> <button type="button" class="btn primary" id="impFileBtn">Upload</button>
    <h2>Existing transcript</h2><p class="muted">Paste a .vtt / .srt / plain “Name: text” transcript — Claude writes the notes.</p>
    <input class="field" id="impTitle" placeholder="Title" style="width:100%;margin-bottom:8px;padding:9px;border:1px solid var(--line);border-radius:8px" />
    <textarea id="impText" placeholder="WEBVTT…"></textarea>
    <button type="button" class="btn primary" id="impTextBtn" style="margin-top:8px">Create notes</button>
    <div class="status" id="impStatus"></div>`);
  const go = (m) => { $("#dlg").close(); refreshList(); location.hash = `#/m/${m.id}`; };
  $("#impFileBtn").onclick = async () => {
    const f = $("#impFile").files[0];
    if (!f) return;
    $("#impStatus").textContent = "Uploading…";
    try {
      go(await api(`/import/media?title=${encodeURIComponent(f.name.replace(/\.[^.]+$/, ""))}`, { method: "POST", body: f, headers: { "Content-Type": f.type || "audio/webm" } }));
    } catch (e) { $("#impStatus").textContent = e.message; }
  };
  $("#impTextBtn").onclick = async () => {
    try {
      go(await api("/import/transcript", { method: "POST", body: { title: $("#impTitle").value, text: $("#impText").value } }));
    } catch (e) { $("#impStatus").textContent = e.message; }
  };
};

$("#newBtn").onclick = () => (location.hash = "#/");
$("#search").oninput = drawList;

function route() {
  const [, page, id] = location.hash.split("/");
  if (page === "m" && id) renderMeeting(id);
  else renderRecorder();
  drawList();
}
window.addEventListener("hashchange", route);

CONFIG = await api("/config");
await refreshList();
route();
