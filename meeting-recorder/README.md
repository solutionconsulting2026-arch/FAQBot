# MeetMind — bot-free meeting recorder with Claude

Records any meeting **from outside the call** — no bot joins. Your browser captures the meeting tab or screen audio plus your microphone. Each recording is transcribed and turned into notes by Claude, then made available **inside Claude** through an MCP connector.

```
Browser (Chrome/Edge)                Server (Node)                          Claude
┌───────────────────────┐   5 s     ┌──────────────────────────┐  MCP   ┌──────────────────────┐
│ tab/system audio + mic│──chunks──▶│ spool ─▶ storage         │◀──────│ claude.ai · Desktop  │
│ MediaRecorder (webm)  │           │ (local disk or S3/R2)    │       │ · Claude Code        │
│ auto-stop on share end│           │ transcribe (Deepgram /   │       └──────────────────────┘
└───────────────────────┘           │  whisper.cpp offline)    │──webhook──▶ Slack / Zapier / n8n
                                    │ Claude Opus 5.5 → notes  │
                                    └──────────────────────────┘
```

## What you get

- **One-click capture** of Google Meet, Teams, Zoom (web or desktop), Webex — anything that plays audio.
- **Crash-safe**: audio uploads every 5 s; a recording survives a closed tab or a server restart.
- **Auto-stop** when you stop sharing or close the meeting tab, then processing starts on its own.
- **Claude notes**: summary, decisions, action items with owners/dates, open questions, chapters, speaker names.
- **Ask Claude** about any meeting (streamed answers with timestamps).
- **Meetings inside Claude**: MCP tools `get_latest_meeting`, `list_meetings`, `get_meeting`, `search_transcripts`, `list_action_items`.
- **Push delivery** after every meeting to Slack, Teams, Zapier, n8n or any webhook.
- **Import** existing recordings or `.vtt/.srt/.txt` transcripts (e.g. Teams/Zoom exports).
- **Storage**: local disk or any S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Backblaze).

## Run it

```bash
cd meeting-recorder && npm install
```

```bash
cp .env.example .env
```

Set `DEEPGRAM_API_KEY`, and optionally `ANTHROPIC_API_KEY` (Deepgram is the default transcription engine; for offline use set `TRANSCRIBE_PROVIDER=whisper-local` + `WHISPER_MODEL`), then:

```bash
npm start
```

Open http://localhost:3000 in **Chrome or Edge** (desktop).

Behind a corporate HTTP proxy, start with `NODE_USE_ENV_PROXY=1 npm start` (Node 22.21+) so Deepgram and Claude calls use `HTTPS_PROXY`.

Docker:

```bash
docker build -t meetmind . && docker run -p 3000:3000 --env-file .env -v meetmind-data:/data meetmind
```

## Recording

1. **Start recording** → choose what to share:
   - Browser meeting: the meeting **tab**, tick **Share tab audio**.
   - Desktop app (Zoom/Teams): **Entire screen**, tick **Share system audio** (Windows/ChromeOS; macOS 14.2+ in recent Chrome).
2. Keep **Include my microphone** on so your own voice is captured.
3. Stop sharing (or click **Stop & process**). Notes appear in 1–2 minutes.

> Recording people may require their consent. Announce that the meeting is recorded.

## Connect to Claude

The app runs an MCP server at `PUBLIC_URL/mcp/<MCP_TOKEN>`.

- **claude.ai / Claude Desktop**: Settings → Connectors → *Add custom connector* → paste the URL. The server must be reachable from the internet: deploy it, or expose a local run with `cloudflared tunnel --url http://localhost:3000` and set `PUBLIC_URL` accordingly.
- **Claude Code**:

```bash
claude mcp add --transport http meetmind https://your-host/mcp/<MCP_TOKEN>
```

Then ask Claude: *“Summarise my latest meeting and draft the follow-up email.”*

**No Anthropic API key?** Everything still works: notes are written by Claude in your own claude.ai chat, via the connector or the buttons below, on your Claude plan. The API key only adds notes generated on the server automatically and the in-app *Ask Claude* tab.

Other routes into Claude from each meeting page: **Copy for Claude** (full notes + transcript to clipboard) and **Open in Claude** (starts a claude.ai chat with the brief).

## Configuration

All settings are in [`.env.example`](.env.example). Key ones:

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Claude notes + Q&A (`CLAUDE_MODEL`, default `claude-opus-5-5`) |
| `DEEPGRAM_API_KEY` | Default transcription (Deepgram Nova-3, speaker separation, auto language detection) |
| `TRANSCRIBE_PROVIDER=whisper-local` | Optional offline alternative via whisper.cpp + ffmpeg (`WHISPER_MODEL`) |
| `STORAGE_DRIVER=s3` + `S3_*` | Store recordings in a cloud bucket |
| `APP_PASSWORD` | Password-protect the web app |
| `MCP_TOKEN` | Secret in the Claude connector URL |
| `WEBHOOK_URLS` | Push each finished meeting to Slack / automation tools |

Claude calls use server-side refusal fallback (`fallbacks: "default"`), so a declined request is retried on a fallback model automatically.

## Project layout

```
server.js           Express app, REST API, auth
src/meetings.js     meeting store, chunk spooling, markdown export
src/storage.js      local disk / S3-compatible drivers
src/transcribe.js   Deepgram, whisper.cpp, transcript import (.vtt/.srt/.txt)
src/claude.js       structured notes + streamed Q&A
src/pipeline.js     transcribe → notes → webhooks
src/mcp.js          MCP connector for Claude
public/             web app (no build step)
```
