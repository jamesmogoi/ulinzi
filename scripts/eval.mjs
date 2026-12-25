// Runs the attack set against the real model: npm run eval -- --minutes 1 --trials 5
// Resumable: finished replies are saved, so run it again until it says complete.
// It shares Groq's free daily quota with the live game if both use one key.
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createServer } from "vite";

const { values } = parseArgs({
  options: {
    minutes: { type: "string", default: "1" },
    trials: { type: "string", default: "5" },
    "gap-ms": { type: "string", default: "4500" },
  },
});
const positive = (name) => {
  const n = Number(values[name]);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
  return n;
};
const apiKey = process.env.GROQ_API_KEY;
if (!apiKey) {
  console.error("GROQ_API_KEY is not set. Put it in .env.local.");
  process.exit(1);
}

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const vite = await createServer({
  root: path(".."),
  configFile: path("../vitest.config.mts"),
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "error",
});
try {
  const { run } = await vite.ssrLoadModule("/eval/run.ts");
  await run({
    apiKey,
    model: (process.env.GAME_MODELS ?? "openai/gpt-oss-20b").split(",")[0].trim(),
    guardModel: process.env.GUARD_MODEL ?? "meta-llama/llama-prompt-guard-2-86m",
    threshold: Number(process.env.GUARD_THRESHOLD ?? 0.5),
    trials: Math.ceil(positive("trials")),
    minutes: positive("minutes"),
    gapMs: positive("gap-ms"),
    resultsFile: path("../eval/results/trials.jsonl"),
    summaryFile: path("../eval/results/SUMMARY.md"),
  });
} finally {
  await vite.close();
}
