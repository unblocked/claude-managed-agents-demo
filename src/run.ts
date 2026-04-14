/**
 * Clone a repo, execute a task with Unblocked context, push a PR.
 *
 * Usage:
 *   bun run start --repo owner/repo --task "Add rate limiting to the API"
 *   bun run start --repo owner/repo --task "Fix the auth bug described in JIRA-1234"
 *
 * A/B comparison mode (runs with and without Unblocked, then analyzes):
 *   bun run start --repo owner/repo --task "Add rate limiting" --compare
 */

import Anthropic from "@anthropic-ai/sdk";
import type { BetaManagedAgentsStreamSessionEvents } from "@anthropic-ai/sdk/resources/beta/sessions/events";
import { parseArgs } from "util";
import { mkdirSync, writeFileSync, createReadStream, unlinkSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// ── CLI args ────────────────────────────────────────────────────────────
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    repo: { type: "string", short: "r" },
    task: { type: "string", short: "t" },
    compare: { type: "boolean", default: false },
    "max-turns": { type: "string" },
  },
});

const repo = values.repo || process.env.GITHUB_REPO;
const task = values.task;
const compare = values.compare;
const maxTurns = values["max-turns"] ? parseInt(values["max-turns"], 10) : undefined;
const githubToken = process.env.GITHUB_TOKEN;
const agentId = process.env.CLAUDE_AGENT_ID;
const environmentId = process.env.CLAUDE_ENVIRONMENT_ID;
const vaultId = process.env.VAULT_ID;

if (!repo || !task) {
  console.error(
    "Usage: bun run start --repo owner/repo --task \"your task here\" [--compare] [--max-turns N]\n\n" +
      "Required env vars: CLAUDE_AGENT_ID, CLAUDE_ENVIRONMENT_ID, VAULT_ID (run `bun run setup` first)\n" +
      "Optional env vars: GITHUB_TOKEN (for pushing branches and opening PRs)\n" +
      "Flags: --compare     Run an A/B comparison (with vs without Unblocked)\n" +
      "       --max-turns N  Limit agent to N tool calls before it must finalize"
  );
  process.exit(1);
}

if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.error("Invalid repo format. Expected: owner/repo");
  process.exit(1);
}

if (!agentId || !environmentId || !vaultId) {
  console.error("Missing agent config. Run `bun run setup` first.");
  process.exit(1);
}

if (!githubToken) {
  console.error(
    "WARNING: GITHUB_TOKEN not set. The agent will clone and implement changes\n" +
      "but won't be able to push or open a PR.\n"
  );
}

const anthropic = new Anthropic({
  timeout: 30 * 60 * 1000, // 30 minutes — agent sessions can run a long time
});

// ── ANSI ────────────────────────────────────────────────────────────────
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";
const BLUE = "\x1b[34m";
const MAGENTA = "\x1b[35m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const BG_MAGENTA = "\x1b[45m";
const BLACK = "\x1b[30m";

// ── Event type interfaces ───────────────────────────────────────────────
interface ThinkingEvent {
  type: "agent.thinking";
  content?: Array<{ text?: string }>;
}

interface McpToolUseEvent {
  type: "agent.mcp_tool_use";
  name?: string;
  input?: { query?: string; urls?: string; [key: string]: unknown };
}

interface ToolUseEvent {
  type: "agent.tool_use";
  name?: string;
  input?: { command?: string; [key: string]: unknown };
}

interface MessageEvent {
  type: "agent.message";
  content?: Array<{ type?: string; text?: string }>;
}

interface ErrorEvent {
  type: "session.status_terminated" | "session.error";
  error?: { message?: string };
}

interface ModelRequestEndEvent {
  type: "span.model_request_end";
  model_usage?: { input_tokens?: number; output_tokens?: number };
}

// ── Comparison types ───────────────────────────────────────────────────
interface SessionTranscript {
  label: string;
  events: TranscriptEvent[];
  responseText: string;
  unblockedCalls: number;
  toolCalls: number;
  elapsedMs: number;
  tokenUsage: { input: number; output: number };
}

interface TranscriptEvent {
  type: string;
  timestamp: number;
  data: string;
}

// ── Token redaction ────────────────────────────────────────────────────
const TOKEN_PATTERN = /\b(ghp_|gho_|ghs_|ghu_|github_pat_|sk-ant-|xoxp-|xoxb-)\S+/g;

function redact(text: string): string {
  return text.replace(TOKEN_PATTERN, "REDACTED");
}

// ── Session resources ──────────────────────────────────────────────────
const repoName = repo!.split("/")[1];
const repoMountPath = `/workspace/${repoName}`;
// The platform prepends /mnt/session/uploads/ to mount_path, so use a
// simple relative name — the actual path becomes /mnt/session/uploads/.github_token
const TOKEN_MOUNT_PATH = ".github_token";
const TOKEN_CONTAINER_PATH = "/mnt/session/uploads/.github_token";

type SessionResource =
  | { type: "github_repository"; authorization_token: string; url: string }
  | { type: "file"; file_id: string; mount_path: string };

// Upload the token file once and reuse across sessions.
let _tokenFileId: string | undefined;

async function getTokenFileId(): Promise<string> {
  if (_tokenFileId) return _tokenFileId;
  // Bun's File constructor doesn't work with the Anthropic upload API.
  // Use a temp file + ReadStream instead.
  const tmpPath = join(tmpdir(), `.github_token_${Date.now()}`);
  writeFileSync(tmpPath, githubToken!);
  const file = await anthropic.beta.files.upload({
    file: createReadStream(tmpPath),
  });
  unlinkSync(tmpPath);
  _tokenFileId = file.id;
  return _tokenFileId;
}

async function buildSessionResources(): Promise<SessionResource[]> {
  const resources: SessionResource[] = [];
  if (!githubToken) return resources;

  resources.push({
    type: "github_repository",
    authorization_token: githubToken,
    url: `https://github.com/${repo}`,
  });

  // Mount the token as a file so the agent can use it for GitHub API
  // calls without the token ever entering the model's context.
  const fileId = await getTokenFileId();
  resources.push({
    type: "file",
    file_id: fileId,
    mount_path: TOKEN_MOUNT_PATH,
  });

  return resources;
}

// ── Resilient SSE stream consumer ──────────────────────────────────────
// Bun's fetch drops idle SSE connections after ~5 minutes regardless of
// the SDK timeout. This helper reconnects transparently until the session
// reaches a terminal state (idle or terminated).
async function* resilientStream(
  sessionId: string,
): AsyncGenerator<BetaManagedAgentsStreamSessionEvents> {
  const MAX_RECONNECTS = 20;
  let reconnects = 0;

  while (reconnects < MAX_RECONNECTS) {
    // Before (re)connecting, check if the session already finished.
    // The idle/terminated event may have fired while we were disconnected.
    if (reconnects > 0) {
      const session = await anthropic.beta.sessions.retrieve(sessionId);
      if (session.status === "idle" || session.status === "terminated") {
        return;
      }
    }

    try {
      const stream = await anthropic.beta.sessions.events.stream(
        sessionId, {}, { timeout: 30 * 60 * 1000 },
      );
      for await (const event of stream) {
        reconnects = 0; // reset on any successful event
        yield event;
        if (event.type === "session.status_idle" || event.type === "session.status_terminated") {
          return;
        }
      }
      // Stream ended without a terminal event — reconnect
      reconnects++;
      console.log(`${DIM}  [stream ended, reconnecting ${reconnects}/${MAX_RECONNECTS}]${RESET}`);
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name;
      if (name === "TimeoutError") {
        reconnects++;
        console.log(`${DIM}  [reconnecting stream ${reconnects}/${MAX_RECONNECTS}]${RESET}`);
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Stream reconnection limit (${MAX_RECONNECTS}) exceeded`);
}

// ── Build the task message ──────────────────────────────────────────────
function buildMessage(): string {
  const parts = [
    `## Task\n\n${task}`,
    `## Repository\n\n\`${repo}\``,
  ];

  if (githubToken) {
    parts.push(
      `## Repository access\n\n` +
        `The repo is pre-cloned at \`${repoMountPath}\`. ` +
        `A GitHub token for API calls is at \`${TOKEN_CONTAINER_PATH}\`. ` +
        `Read it into a variable — never echo or log it:\n` +
        `\`\`\`bash\nGITHUB_TOKEN=$(cat ${TOKEN_CONTAINER_PATH})\n\`\`\`\n\n` +
        `## Pushing changes\n\n` +
        `Do NOT use \`git push\` — repos may require signed commits and local commits will be unsigned.\n\n` +
        `Instead, use the GitHub API:\n` +
        `1. Create a branch ref via POST /repos/{owner}/{repo}/git/refs\n` +
        `2. Push files via the GraphQL \`createCommitOnBranch\` mutation (produces verified commits). ` +
        `Base64-encode file contents and include all changed files in the \`additions\` array.\n` +
        `3. Open a PR via POST /repos/{owner}/{repo}/pulls`
    );
  } else {
    parts.push(
      `## Repository access\n\n` +
        `No GitHub token provided. Clone the repo via HTTPS (public) and implement the changes locally.\n` +
        `Skip the push and PR steps.`
    );
  }

  if (maxTurns) {
    parts.push(
      `## Budget\n\n` +
        `You have a budget of ${maxTurns} tool calls. ` +
        `Be efficient: research just enough to make the change, implement it, then push and open the PR. ` +
        `Do not over-explore the codebase.`
    );
  }

  return parts.join("\n\n");
}

// ── Run a single interactive session (default mode) ────────────────────
async function runInteractive() {
  const resources = await buildSessionResources();
  const session = await anthropic.beta.sessions.create({
    agent: agentId!,
    environment_id: environmentId!,
    vault_ids: [vaultId!],
    ...(resources.length > 0 && { resources }),
    title: `${repo}: ${task!.slice(0, 80)}`,
  });

  console.log(`${DIM}session: ${session.id}${RESET}\n`);

  await anthropic.beta.sessions.events.send(session.id, {
    events: [
      {
        type: "user.message",
        content: [{ type: "text", text: buildMessage() }],
      },
    ],
  });

  let unblockedCalls = 0;
  let toolCalls = 0;
  let printed = false;
  const startTime = Date.now();

  for await (const event of resilientStream(session.id)) {
    switch (event.type) {
      case "agent.thinking": {
        const e = event as ThinkingEvent;
        const text = e.content?.[0]?.text || "";
        const first = text.split("\n")[0]?.slice(0, 120);
        if (first) console.log(`${DIM}${ITALIC}${first}${RESET}`);
        break;
      }

      case "agent.mcp_tool_use": {
        const e = event as McpToolUseEvent;
        const name = (e.name || "").replace(/^mcp_unblocked__/, "");
        const query =
          (e.input?.query as string) ||
          (e.input?.urls as string) ||
          JSON.stringify(e.input || {});
        const short = query.length > 160 ? query.slice(0, 160) + "..." : query;

        console.log(
          `\n  ${BG_MAGENTA}${BLACK} UNBLOCKED ${RESET} ${MAGENTA}${name}${RESET}`
        );
        console.log(`  ${DIM}${short}${RESET}\n`);
        unblockedCalls++;
        break;
      }

      case "agent.tool_use": {
        const e = event as ToolUseEvent;
        const name = e.name || "tool";
        if (name === "bash") {
          const cmd = e.input?.command || "";
          const short = cmd.length > 120 ? cmd.slice(0, 120) + "..." : cmd;
          console.log(`  ${DIM}$ ${short}${RESET}`);
        } else {
          process.stdout.write(`  ${DIM}[${name}]${RESET} `);
        }
        toolCalls++;
        break;
      }

      case "agent.message": {
        const e = event as MessageEvent;
        for (const block of e.content || []) {
          if (block.text) process.stdout.write(block.text);
        }
        break;
      }

      case "session.status_idle": {
        printed = true;
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
        console.log(`\n\n${GREEN}${BOLD}Done.${RESET}`);
        console.log(
          `${DIM}${elapsed}s | ${unblockedCalls} Unblocked queries | ${toolCalls} tool calls${RESET}`
        );
        break;
      }

      case "session.status_terminated": {
        printed = true;
        const e = event as ErrorEvent;
        console.log(`\n${RED}Session terminated.${RESET}`);
        if (e.error?.message) console.log(`${RED}${e.error.message}${RESET}`);
        break;
      }

      case "session.error": {
        const e = event as ErrorEvent;
        console.log(
          `\n${RED}Error: ${e.error?.message || "unknown"}${RESET}`
        );
        break;
      }
    }
  }

  if (!printed) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
    console.log(`\n\n${GREEN}${BOLD}Done.${RESET}`);
    console.log(
      `${DIM}${elapsed}s | ${unblockedCalls} Unblocked queries | ${toolCalls} tool calls${RESET}`
    );
  }
}

// ── Comparison helpers ─────────────────────────────────────────────────

async function createBaselineAgent(): Promise<{
  id: string;
  version: number;
}> {
  const agent = await anthropic.beta.agents.create({
    name: "Baseline Agent (no Unblocked)",
    model: "claude-sonnet-4-6",
    system: `You are an autonomous engineering agent. You implement changes and open pull requests.

## Workflow

1. Navigate to the pre-cloned repo (the task message tells you the path).
2. Understand the codebase by reading code, running tests, and using web search if needed.
3. Implement the changes in a new branch following existing patterns.
4. Commit your changes locally, then push using the GitHub API (see below).
5. Open a PR via the GitHub API.

## Git setup

\`\`\`bash
git config user.name "Baseline Agent"
git config user.email "agent@example.com"
\`\`\`

## Credential handling

A GitHub token for API calls is at \`/mnt/session/uploads/.github_token\`. Read it into a variable — never echo or log it:

\`\`\`bash
GITHUB_TOKEN=$(cat /mnt/session/uploads/.github_token)
\`\`\`

## Pushing changes

Do NOT use \`git push\` — repos may require signed commits and local commits will be unsigned.

Instead, use the GitHub API:
1. Create a branch ref via POST /repos/{owner}/{repo}/git/refs
2. Push files via the GraphQL \`createCommitOnBranch\` mutation (produces verified commits). Base64-encode file contents and include all changed files in the \`additions\` array.
3. Open a PR via POST /repos/{owner}/{repo}/pulls

## Rules

- Never commit to the default branch. Always create a feature branch.
- Write clean, minimal diffs.
- Never read, echo, or log credential values.`,
    tools: [{ type: "agent_toolset_20260401" }],
  });
  return { id: agent.id, version: agent.version };
}

async function runComparisonSession(
  label: string,
  sessionAgentId: string,
  sessionVaultIds: string[],
  message: string
): Promise<SessionTranscript> {
  const transcript: SessionTranscript = {
    label,
    events: [],
    responseText: "",
    unblockedCalls: 0,
    toolCalls: 0,
    elapsedMs: 0,
    tokenUsage: { input: 0, output: 0 },
  };

  const tag = label === "with-unblocked" ? MAGENTA : BLUE;
  const prefix = `${tag}[${label}]${RESET}`;

  console.log(`${prefix} Creating session...`);

  const resources = await buildSessionResources();
  const session = await anthropic.beta.sessions.create({
    agent: sessionAgentId,
    environment_id: environmentId!,
    vault_ids: sessionVaultIds,
    ...(resources.length > 0 && { resources }),
    title: `${label}: ${repo} — ${task!.slice(0, 60)}`,
  });

  console.log(`${prefix} Session: ${DIM}${session.id}${RESET}`);

  await anthropic.beta.sessions.events.send(session.id, {
    events: [
      {
        type: "user.message",
        content: [{ type: "text", text: message }],
      },
    ],
  });

  const startTime = Date.now();

  for await (const event of resilientStream(session.id)) {
    const elapsed = Date.now() - startTime;

    switch (event.type) {
      case "agent.thinking": {
        const e = event as ThinkingEvent;
        const text = e.content?.[0]?.text || "";
        const first = text.split("\n")[0]?.slice(0, 120);
        if (first) console.log(`${prefix} ${DIM}${ITALIC}${first}${RESET}`);
        break;
      }

      case "agent.message": {
        const e = event as MessageEvent;
        for (const block of e.content || []) {
          if (block.text) {
            transcript.responseText += block.text;
            transcript.events.push({
              type: "message",
              timestamp: elapsed,
              data: block.text,
            });
            // Print first line of each message block
            const first = block.text.split("\n")[0]?.slice(0, 120);
            if (first) console.log(`${prefix} ${first}`);
          }
        }
        break;
      }

      case "agent.mcp_tool_use": {
        const e = event as McpToolUseEvent;
        const name = (e.name || "").replace(/^mcp_unblocked__/, "");
        const query = e.input?.query || JSON.stringify(e.input || {});
        transcript.unblockedCalls++;
        transcript.events.push({
          type: "mcp_tool_use",
          timestamp: elapsed,
          data: `${name}: ${query}`,
        });
        console.log(`${prefix} ${MAGENTA}UNBLOCKED${RESET} ${name}`);
        break;
      }

      case "agent.tool_use": {
        const e = event as ToolUseEvent;
        const name = e.name || "tool";
        transcript.toolCalls++;
        const detail =
          name === "bash" ? e.input?.command?.slice(0, 100) || "" : "";
        transcript.events.push({
          type: "tool_use",
          timestamp: elapsed,
          data: `${name}${detail ? ": " + detail : ""}`,
        });
        if (name === "bash") {
          console.log(`${prefix} ${DIM}$ ${detail}${RESET}`);
        } else {
          console.log(`${prefix} ${DIM}[${name}]${RESET}`);
        }
        break;
      }

      case "span.model_request_end": {
        const e = event as ModelRequestEndEvent;
        if (e.model_usage) {
          transcript.tokenUsage.input += e.model_usage.input_tokens || 0;
          transcript.tokenUsage.output += e.model_usage.output_tokens || 0;
        }
        break;
      }

      case "session.status_idle": {
        transcript.elapsedMs = Date.now() - startTime;
        console.log(
          `${prefix} ${GREEN}Done${RESET} ${DIM}(${(transcript.elapsedMs / 1000).toFixed(0)}s)${RESET}`
        );
        return transcript;
      }

      case "session.status_terminated": {
        transcript.elapsedMs = Date.now() - startTime;
        console.log(`${prefix} Session terminated`);
        return transcript;
      }
    }
  }

  transcript.elapsedMs = Date.now() - startTime;
  return transcript;
}

function writeTranscript(dir: string, transcript: SessionTranscript): string {
  const lines: string[] = [
    `# Session Transcript: ${transcript.label}`,
    ``,
    `**Task:** ${task}`,
    `**Repo:** ${repo}`,
    `**Duration:** ${(transcript.elapsedMs / 1000).toFixed(1)}s`,
    `**Tokens:** ${transcript.tokenUsage.input.toLocaleString()} input, ${transcript.tokenUsage.output.toLocaleString()} output`,
    `**Unblocked queries:** ${transcript.unblockedCalls}`,
    `**Tool calls:** ${transcript.toolCalls}`,
    ``,
    `---`,
    ``,
    `## Event Log`,
    ``,
  ];

  for (const event of transcript.events) {
    const ts = `[${(event.timestamp / 1000).toFixed(1)}s]`;
    switch (event.type) {
      case "message":
        lines.push(`${ts} **Agent:** ${redact(event.data)}`);
        break;
      case "mcp_tool_use":
        lines.push(`${ts} **Unblocked:** ${redact(event.data)}`);
        break;
      case "tool_use":
        lines.push(`${ts} **Tool:** ${redact(event.data)}`);
        break;
    }
  }

  lines.push(
    "",
    "---",
    "",
    "## Full Response",
    "",
    redact(transcript.responseText)
  );

  const filename = `${transcript.label}.md`;
  writeFileSync(join(dir, filename), lines.join("\n"));
  return filename;
}

async function analyzeComparison(
  withUnblocked: SessionTranscript,
  without: SessionTranscript
): Promise<string> {
  const showUnblockedFirst = Math.random() < 0.5;
  const sessionA = showUnblockedFirst ? withUnblocked : without;
  const sessionB = showUnblockedFirst ? without : withUnblocked;

  const prompt = `You are evaluating two AI agent sessions that performed the same task on the same codebase. One session had access to additional institutional context tools (code history, PRs, Slack discussions, Jira issues, docs) and the other did not. You do NOT know which is which — evaluate purely on output quality.

## Task
${task}

## Repository
${repo}

## Session A
- Duration: ${(sessionA.elapsedMs / 1000).toFixed(1)}s
- Tokens: ${sessionA.tokenUsage.input.toLocaleString()} input / ${sessionA.tokenUsage.output.toLocaleString()} output
- Tool calls: ${sessionA.toolCalls}

### Response:
${sessionA.responseText.slice(0, 30000)}

## Session B
- Duration: ${(sessionB.elapsedMs / 1000).toFixed(1)}s
- Tokens: ${sessionB.tokenUsage.input.toLocaleString()} input / ${sessionB.tokenUsage.output.toLocaleString()} output
- Tool calls: ${sessionB.toolCalls}

### Response:
${sessionB.responseText.slice(0, 30000)}

## Your Analysis

Compare these two sessions across these dimensions:

1. **Quality of understanding** — Did the agent correctly understand the context, conventions, and intent behind the task?
2. **Quality of implementation** — Were the code changes appropriate, following existing patterns and conventions?
3. **Awareness of context** — Did the agent discover relevant prior work, discussions, or decisions?
4. **Risk awareness** — Did the agent flag risks, conflicts, or related ongoing work?
5. **Time and cost** — Compare wall-clock time and token usage.

Provide a structured comparison in markdown with a clear verdict on which session produced better results and why. End with a section called "## Verdict" stating the winner (Session A or Session B).`;

  const response = await anthropic.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 4096,
    messages: [{ role: "user", content: prompt }],
  });

  let analysis = "";
  for (const block of response.content) {
    if (block.type === "text") analysis += block.text;
  }

  const aLabel = showUnblockedFirst ? "With Unblocked" : "Baseline";
  const bLabel = showUnblockedFirst ? "Baseline" : "With Unblocked";
  analysis += `\n\n## Unblinding\n\n- **Session A** = ${aLabel}\n- **Session B** = ${bLabel}\n`;

  return analysis;
}

async function runComparison() {
  console.log(
    `Running two sessions in parallel: ${MAGENTA}with Unblocked${RESET} vs ${BLUE}baseline${RESET}\n`
  );

  console.log(`${DIM}Creating baseline agent (no Unblocked)...${RESET}`);
  const baselineAgent = await createBaselineAgent();
  console.log(`${DIM}Baseline agent: ${baselineAgent.id}${RESET}\n`);

  try {
    // Upload the token file once before launching parallel sessions.
    if (githubToken) await getTokenFileId();

    const message = buildMessage();
    const [withUnblocked, withoutUnblocked] = await Promise.all([
      runComparisonSession(
        "with-unblocked",
        agentId!,
        [vaultId!],
        message
      ),
      runComparisonSession(
        "without-unblocked",
        baselineAgent.id,
        [],
        message
      ),
    ]);

    const outputDir = join(import.meta.dir, "..", "transcripts");
    mkdirSync(outputDir, { recursive: true });

    const fileA = writeTranscript(outputDir, withUnblocked);
    const fileB = writeTranscript(outputDir, withoutUnblocked);

    console.log(`\n${BOLD}Transcripts saved:${RESET}`);
    console.log(`  transcripts/${fileA}`);
    console.log(`  transcripts/${fileB}`);

    console.log(`\n${DIM}Analyzing results...${RESET}\n`);
    const analysis = await analyzeComparison(withUnblocked, withoutUnblocked);

    const comparisonPath = join(outputDir, "comparison.md");
    const comparisonContent = [
      `# A/B Comparison: With Unblocked vs Baseline`,
      ``,
      `**Task:** ${task}`,
      `**Repo:** ${repo}`,
      `**Date:** ${new Date().toISOString().split("T")[0]}`,
      ``,
      `## Summary`,
      ``,
      `| Metric | With Unblocked | Baseline |`,
      `|---|---|---|`,
      `| Duration | ${(withUnblocked.elapsedMs / 1000).toFixed(0)}s | ${(withoutUnblocked.elapsedMs / 1000).toFixed(0)}s |`,
      `| Input tokens | ${withUnblocked.tokenUsage.input.toLocaleString()} | ${withoutUnblocked.tokenUsage.input.toLocaleString()} |`,
      `| Output tokens | ${withUnblocked.tokenUsage.output.toLocaleString()} | ${withoutUnblocked.tokenUsage.output.toLocaleString()} |`,
      `| Unblocked queries | ${withUnblocked.unblockedCalls} | 0 |`,
      `| Tool calls | ${withUnblocked.toolCalls} | ${withoutUnblocked.toolCalls} |`,
      ``,
      `## Analysis`,
      ``,
      analysis,
    ].join("\n");

    writeFileSync(comparisonPath, comparisonContent);

    console.log(
      `${BOLD}Comparison saved:${RESET} transcripts/comparison.md\n`
    );
    console.log(analysis);
  } finally {
    try {
      await anthropic.beta.agents.archive(baselineAgent.id);
    } catch {
      // best effort
    }
  }
}

// ── Main ────────────────────────────────────────────────────────────────
async function main() {
  console.log(`${BOLD}repo:${RESET}  ${repo}`);
  console.log(`${BOLD}task:${RESET}  ${task}`);
  console.log();

  if (compare) {
    await runComparison();
  } else {
    await runInteractive();
  }
}

main().catch((err) => {
  console.error("Failed:", err);
  process.exit(1);
});
