import path from "node:path";

try {
  process.loadEnvFile?.(".env");
} catch {
  // no .env file; rely on the real environment
}

const env = process.env;
const list = (v) => (v || "").split(",").map((s) => s.trim()).filter(Boolean);

export const config = {
  port: Number(env.PORT || 3000),
  publicUrl: (env.PUBLIC_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ""),
  dataDir: path.resolve(env.DATA_DIR || "./data"),

  // Access control
  appPassword: env.APP_PASSWORD || "",
  mcpToken: env.MCP_TOKEN || "",

  // Storage: "local" (default) or "s3" (AWS S3, Cloudflare R2, MinIO, GCS interop...)
  storage: {
    driver: env.STORAGE_DRIVER || "local",
    bucket: env.S3_BUCKET || "",
    region: env.S3_REGION || "auto",
    endpoint: env.S3_ENDPOINT || undefined,
    prefix: (env.S3_PREFIX || "").replace(/\/?$/, env.S3_PREFIX ? "/" : ""),
    forcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
  },

  // Transcription: "deepgram" | "whisper-local" | "none"
  transcription: {
    provider: env.TRANSCRIBE_PROVIDER || (env.DEEPGRAM_API_KEY ? "deepgram" : "none"),
    deepgramKey: env.DEEPGRAM_API_KEY || "",
    deepgramModel: env.DEEPGRAM_MODEL || "nova-3",
    language: env.TRANSCRIBE_LANGUAGE || "",
    whisperBin: env.WHISPER_CPP_BIN || "whisper-cli",
    whisperModel: env.WHISPER_MODEL || "",
    ffmpegBin: env.FFMPEG_BIN || "ffmpeg",
  },

  // Claude
  claude: {
    enabled: Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_ENABLED === "true"),
    model: env.CLAUDE_MODEL || "claude-opus-5-5",
  },

  // Delivery after every meeting
  webhooks: list(env.WEBHOOK_URLS),
};
