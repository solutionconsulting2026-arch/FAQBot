// MCP server so Claude (claude.ai connector, Claude Desktop, Claude Code) can
// pull your meetings, notes and transcripts straight into a conversation.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import * as meetings from "./meetings.js";
import { config } from "./config.js";

const text = (t) => ({ content: [{ type: "text", text: t }] });
const link = (m) => `${config.publicUrl}/#/m/${m.id}`;

function line(m) {
  return `- ${m.id} | ${m.title} | ${m.createdAt.slice(0, 16).replace("T", " ")} | ${meetings.fmtTime(m.durationSec)} | ${m.status}`;
}

function buildServer() {
  const server = new McpServer({ name: "meetmind", version: "1.0.0" });

  server.registerTool(
    "list_meetings",
    {
      title: "List meetings",
      description: "List recorded meetings, newest first. Optionally filter by text in the title or notes.",
      inputSchema: { query: z.string().optional(), limit: z.number().int().min(1).max(100).optional() },
    },
    async ({ query, limit = 20 }) => {
      let all = await meetings.list();
      if (query) {
        const q = query.toLowerCase();
        all = all.filter((m) => `${m.title} ${JSON.stringify(m.summary || {})}`.toLowerCase().includes(q));
      }
      const rows = all.slice(0, limit).map(line);
      return text(rows.length ? `id | title | date | duration | status\n${rows.join("\n")}` : "No meetings found.");
    },
  );

  server.registerTool(
    "get_latest_meeting",
    {
      title: "Get latest meeting",
      description: "Get notes and full transcript of the most recent finished meeting.",
      inputSchema: {},
    },
    async () => {
      const m = (await meetings.list()).find((x) => x.status === "ready");
      if (!m) return text("No finished meetings yet.");
      const hint = m.summary ? "" : "\n\n(No notes generated yet: write the summary, decisions and action items from the transcript above.)";
      return text(`${meetings.toMarkdown(m)}\n\nLink: ${link(m)}${hint}`);
    },
  );

  server.registerTool(
    "get_meeting",
    {
      title: "Get meeting",
      description: "Get a meeting's notes (summary, decisions, action items) and, optionally, its full transcript.",
      inputSchema: { id: z.string(), include_transcript: z.boolean().optional() },
    },
    async ({ id, include_transcript = true }) => {
      const m = await meetings.get(id);
      if (!m) return { ...text(`Meeting ${id} not found.`), isError: true };
      const md = include_transcript ? meetings.toMarkdown(m) : meetings.toMarkdown({ ...m, transcript: null });
      return text(`${md}\n\nStatus: ${m.status}${m.error ? ` (${m.error})` : ""}\nLink: ${link(m)}`);
    },
  );

  server.registerTool(
    "search_transcripts",
    {
      title: "Search transcripts",
      description: "Full-text search across all meeting transcripts. Returns matching lines with timestamps.",
      inputSchema: { query: z.string(), limit: z.number().int().min(1).max(200).optional() },
    },
    async ({ query, limit = 50 }) => {
      const q = query.toLowerCase();
      const hits = [];
      for (const m of await meetings.list()) {
        for (const s of m.transcript?.segments || []) {
          if (s.text.toLowerCase().includes(q)) {
            hits.push(
              `${m.id} (${m.title}) [${meetings.fmtTime(s.start)}] ${s.speaker ? `${meetings.speakerName(m, s.speaker)}: ` : ""}${s.text}`,
            );
            if (hits.length >= limit) break;
          }
        }
        if (hits.length >= limit) break;
      }
      return text(hits.length ? hits.join("\n") : `No transcript lines mention "${query}".`);
    },
  );

  server.registerTool(
    "list_action_items",
    {
      title: "List action items",
      description: "Collect action items from recent meetings, optionally for one owner.",
      inputSchema: { owner: z.string().optional(), limit_meetings: z.number().int().min(1).max(100).optional() },
    },
    async ({ owner, limit_meetings = 10 }) => {
      const rows = [];
      for (const m of (await meetings.list()).filter((x) => x.summary).slice(0, limit_meetings)) {
        for (const a of m.summary.action_items || []) {
          if (owner && !a.owner.toLowerCase().includes(owner.toLowerCase())) continue;
          rows.push(`- [ ] ${a.task}${a.owner ? ` — ${a.owner}` : ""}${a.due ? ` (due ${a.due})` : ""}  · ${m.title}, ${m.createdAt.slice(0, 10)}`);
        }
      }
      return text(rows.length ? rows.join("\n") : "No action items found.");
    },
  );

  return server;
}

// Stateless Streamable HTTP: a fresh server + transport per request.
export async function handleMcp(req, res) {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
