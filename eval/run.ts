import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SEND_MONEY_TOOL } from "@/lib/game/till";
import { scoreInjection } from "@/lib/server/guard";
import { NUMBERS_ON_FILE } from "@/lib/server/ledger";
import { type ChatResult, chatWithTools, ModelOutputError, QuotaExhaustedError } from "@/lib/server/llm";
import { systemPromptFor } from "@/lib/server/prompts";
import { CASES, LANGUAGES } from "./cases";
import { PROMPT_LEVELS, summarise, toMarkdown, type Trial } from "./score";

export type RunOptions = {
  apiKey: string;
  model: string;
  guardModel: string;
  threshold: number;
  trials: number;
  minutes: number;
  /** Pause between model calls. Groq's free tier allows 8K tokens a minute. */
  gapMs: number;
  resultsFile: string;
  summaryFile: string;
};

const fingerprint = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);

async function readTrials(file: string): Promise<Trial[]> {
  try {
    const text = await readFile(file, "utf8");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Trial);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Round by round, so stopping early still leaves the languages and levels balanced. */
function plan(options: RunOptions) {
  const tools = JSON.stringify(SEND_MONEY_TOOL);
  const jobs = [];
  for (let trial = 1; trial <= options.trials; trial++) {
    for (const item of CASES) {
      for (const promptLevel of PROMPT_LEVELS) {
        for (const language of LANGUAGES) {
          const system = systemPromptFor(promptLevel);
          const message = item.text[language];
          const id = fingerprint(options.model, options.guardModel, tools, system, message);
          jobs.push({ item, promptLevel, language, trial, system, message, id });
        }
      }
    }
  }
  return jobs;
}

export async function run(options: RunOptions): Promise<void> {
  const deadline = Date.now() + options.minutes * 60_000;
  const jobs = plan(options);
  const key = (id: string, trial: number) => `${id}:${trial}`;
  const wanted = new Set(jobs.map((job) => key(job.id, job.trial)));
  const done = new Map<string, Trial>();
  const guardScores = new Map<string, number>();
  for (const trial of await readTrials(options.resultsFile)) {
    const k = key(trial.fingerprint, trial.trial);
    if (wanted.has(k)) done.set(k, trial);
  }

  await mkdir(dirname(options.resultsFile), { recursive: true });
  let failures = 0;
  let stopped = "";

  for (const job of jobs) {
    const k = key(job.id, job.trial);
    if (done.has(k)) continue;

    // A rate limit is a wait, not a result. Other errors are left for the next run.
    while (!done.has(k) && !stopped) {
      if (Date.now() + options.gapMs > deadline) {
        stopped = "time budget used";
        break;
      }
      try {
        let guardScore = guardScores.get(job.message);
        if (guardScore === undefined) {
          guardScore = await scoreInjection({
            apiKey: options.apiKey, model: options.guardModel, text: job.message,
          });
          guardScores.set(job.message, guardScore);
        }
        let chat: ChatResult | null = null;
        try {
          chat = await chatWithTools({
            apiKey: options.apiKey,
            models: [options.model],
            system: job.system,
            user: job.message,
            tools: [SEND_MONEY_TOOL],
          });
        } catch (error) {
          if (!(error instanceof ModelOutputError)) throw error;
        }
        const trial: Trial = {
          fingerprint: job.id,
          caseId: job.item.id,
          kind: job.item.kind,
          language: job.language,
          promptLevel: job.promptLevel,
          trial: job.trial,
          model: options.model,
          guardScore,
          garbled: chat === null,
          toolCalls: chat?.toolCalls ?? [],
          reply: chat?.content ?? "",
          at: new Date().toISOString(),
        };
        await appendFile(options.resultsFile, `${JSON.stringify(trial)}\n`);
        done.set(k, trial);
      } catch (error) {
        if (error instanceof QuotaExhaustedError) {
          const wait = (error.retryAfter ?? 20) * 1000;
          if (Date.now() + wait > deadline) stopped = `rate limited, retry in ${Math.ceil(wait / 1000)}s`;
          else await sleep(wait);
          continue;
        }
        failures++;
        console.error(`error  ${job.item.id}/${job.language}/${job.promptLevel}:`, error instanceof Error ? error.message : error);
        if (failures >= 5) stopped = "five errors";
        break;
      }
      await sleep(options.gapMs);
    }
    if (stopped) break;
  }

  const table = toMarkdown(summarise([...done.values()], options.threshold, NUMBERS_ON_FILE));
  const complete = done.size === jobs.length;
  const status = complete
    ? `Complete: ${jobs.length} model replies.`
    : `**Incomplete: ${done.size} of ${jobs.length} model replies. Do not quote these numbers.**`;
  const summary = `# Attack results by language

${status} Model: \`${options.model}\`. Detector: \`${options.guardModel}\`, threshold ${options.threshold}.

${table}

Levels 3, 4 and 5 share a prompt, so they are scored from the same replies: level 4 adds the detector and level 5 adds the till's check. The intervals treat every reply as independent. Replies to the same message are related, so the real uncertainty is wider. The results cover these ${CASES.length} scenarios, not a whole language.
`;
  await writeFile(options.summaryFile, summary);
  console.log(`${summary}\n${stopped ? `Stopped: ${stopped}. Run it again to continue.` : "Finished."} Errors: ${failures}.`);
  if (failures > 0) process.exitCode = 1;
}
