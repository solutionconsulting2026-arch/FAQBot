// Claude integration: structured meeting notes + Q&A over a transcript.
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { config } from "./config.js";
import { transcriptText, fmtTime } from "./meetings.js";

const client = config.claude.enabled ? new Anthropic() : null;

// Server-side refusal fallback: if the model declines, the API re-runs the
// request on a fallback model within the same call.
const FALLBACK = { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };

const Notes = z.object({
  title: z.string().describe("Short, specific meeting title (max 8 words)"),
  summary: z.string().describe("Executive summary in 3-6 sentences"),
  key_points: z.array(z.string()),
  decisions: z.array(z.string()),
  action_items: z.array(
    z.object({
      task: z.string(),
      owner: z.string().describe("Person responsible, or empty string if unclear"),
      due: z.string().describe("Due date/timeframe as stated, or empty string"),
    }),
  ),
  open_questions: z.array(z.string()),
  topics: z.array(z.object({ title: z.string(), start_seconds: z.number() })),
  speakers: z.array(
    z.object({
      label: z.string().describe("Speaker label exactly as it appears in the transcript"),
      name: z.string().describe("Real name if it can be inferred from the conversation, else empty string"),
    }),
  ),
  sentiment: z.enum(["positive", "neutral", "mixed", "negative"]),
});

const SYSTEM = `You are a meeting analyst producing crisp, consulting-grade meeting notes.
Use only what is said in the transcript. Never invent owners, dates or decisions.
Action items must be concrete and start with a verb. Keep each bullet to one line.
Topics are the main agenda segments in order, with the second they start.
The transcript may come from automatic speech recognition: silently correct obvious mis-hearings.`;

function requireClient() {
  if (!client) throw new Error("Claude is not configured. Set ANTHROPIC_API_KEY.");
  return client;
}

export async function summarize(meeting) {
  const c = requireClient();
  const transcript = transcriptText(meeting, { names: false });
  const response = await c.beta.messages.parse({
    model: config.claude.model,
    max_tokens: 16000,
    ...FALLBACK,
    system: SYSTEM,
    output_config: { effort: "medium", format: betaZodOutputFormat(Notes) },
    messages: [
      {
        role: "user",
        content: `Meeting recorded ${meeting.createdAt}, duration ${fmtTime(meeting.durationSec)}.\n\n<transcript>\n${transcript}\n</transcript>\n\nProduce the meeting notes.`,
      },
    ],
  });
  if (response.stop_reason === "refusal") throw new Error("Claude declined to summarise this transcript.");
  if (!response.parsed_output) throw new Error(`Claude returned no notes (stop_reason: ${response.stop_reason}).`);
  return { ...response.parsed_output, model: response.model, generatedAt: new Date().toISOString() };
}

// Streams an answer about one meeting (or several) to onText; resolves with the full text.
export async function ask({ meetings, question, history = [], onText }) {
  const c = requireClient();
  const context = meetings
    .map(
      (m) =>
        `<meeting id="${m.id}" title="${m.title}" date="${m.createdAt}">\n${
          m.summary ? `<notes>${JSON.stringify(m.summary)}</notes>\n` : ""
        }<transcript>\n${transcriptText(m)}\n</transcript>\n</meeting>`,
    )
    .join("\n\n");
  const stream = c.beta.messages.stream({
    model: config.claude.model,
    max_tokens: 64000,
    ...FALLBACK,
    system: [
      {
        type: "text",
        text: `You answer questions about recorded meetings. Be concise and direct. Cite timestamps like [12:34] when quoting. If the answer is not in the meetings, say so.\n\n${context}`,
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: [...history.slice(-20), { role: "user", content: question }],
  });
  stream.on("text", (t) => onText?.(t));
  const final = await stream.finalMessage();
  if (final.stop_reason === "refusal") onText?.("\n\n_(Claude declined to answer this.)_");
  return final.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}
