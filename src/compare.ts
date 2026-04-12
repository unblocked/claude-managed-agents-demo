/**
 * A/B comparison: runs the same task twice in parallel — once with Unblocked
 * context and once without — then analyzes which produced better results.
 *
 * Usage:
 *   bun run compare --repo owner/repo --task "Add rate limiting to the API"
 *
 * Outputs:
 *   transcripts/  — full session transcripts for each run
 *   comparison.md — AI-generated analysis of quality, time, and cost
 */

import Anthropic from "@anthropic-ai/sdk";
import { parseArgs } from "util";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";

// ── CLI args ────────────────────────────────────────────────────────────
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    repo: { type: "string", short: "r" },
    task: { type: "string", short: "t" },
  },
});

const repo = values.repo || process.env.GITHUB_REPO;
const task = values.task;
const githubToken = process.env.GITHUB_TOKEN;
const agentId = process.env.CLAUDE_AGENT_ID;
const environmentId = process.env.CLAUDE_ENVIRONMENT_ID;
const vaultId = process.env.VAULT_ID;

if (!repo || !task) {
  console.error(
    'Usage: bun run compare --repo owner/repo --task "your task here"'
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

const UNBLOCKED_MCP_URL = "https://getunblocked.com/api/mcpsse";

const anthropic = new Anthropic();

// ── ANSI ────────────────────────────────────────────────────────────────
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const BLUE = "\x1b[34m";
const MAGENTA = "\x1b[35m";

// ── Event type interfaces ───────────────────────────────────────────────
interface MessageEvent {
  type: "agent.message";
  content?: Array<{ type?: string; text?: string }>;
}

interface McpToolUseEvent {
  type: "agent.mcp_tool_use";
  name?: string;
  input?: { query?: string; [key: string]: unknown };
}

interface ToolUseEvent {
  type: "agent.tool_use";
  name?: string;
  input?: { command?: string; [key: string]: unknown };
}

interface ModelRequestEndEvent {
  type: "span.model_request_end";
  model_usage?: { input_tokens?: number; output_tokens?: number };
}

// ── Types ───────────────────────────────────────────────────────────────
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

// ── Token redaction ─────────────────────────────────────────────────────
const TOKEN_PATTERN = /\b(ghp_|gho_|sk-ant-|xoxp-|xoxb-)\S+/g;

function redact(text: string): string {
  return text.replace(TOKEN_PATTERN, "REDACTED");
}

// ── Build task message ──────────────────────────────────────────────────
function buildMessage(includeUnblockedHint: boolean): string {
  const parts = [`## Task\n\n${task}`, `## Repository\n\n\`${repo}\``];

  if (githubToken) {
    parts.push(
      `## Credentials\n\n` +
        `A GitHub token is available in the environment variable \`GITHUB_TOKEN\`.\n` +
        `Use it for git operations and GitHub API calls.\n` +
        `Clone URL: \`https://x-access-token:$GITHUB_TOKEN@github.com/${repo}.git\``
    );
  } else {
    parts.push(
      `## Credentials\n\nNo GitHub token. Clone via HTTPS (public). Skip push and PR steps.`
    );
  }

  if (!includeUnblockedHint) {
    parts.push(
      `## Important\n\nDo NOT use any Unblocked or MCP tools. Work only with the code in the repository, ` +
        `built-in tools (bash, file ops, web search), and your own knowledge.`
    );
  }

  return parts.join("\n\n");
}

// ── Create the baseline agent (no Unblocked MCP) ───────────────────────
async function createBaselineAgent(): Promise<{
  id: string;
  version: number;
}> {
  const agent = await anthropic.beta.agents.create({
    name: "Baseline Agent (no Unblocked)",
    model: "claude-sonnet-4-6",
    system: `You are an autonomous engineering agent. You clone repositories, implement changes, and open pull requests.

## Workflow

1. Clone the repo using \`git clone --depth 1\` with the provided credentials.
2. Understand the codebase by reading code, running tests, and using web search if needed.
3. Implement the changes in a new branch following existing patterns.
4. Push changes and open a PR using the GitHub REST API (see below).

## Git setup

\`\`\`bash
git config user.name "Baseline Agent"
git config user.email "agent@example.com"
\`\`\`

## Pushing changes

IMPORTANT: Do NOT use \`git push\`. Use the GitHub REST API instead:
1. Create a branch ref from the default branch HEAD SHA
2. For each changed file, create a blob (base64-encoded) via POST /repos/{owner}/{repo}/git/blobs
3. Create a tree via POST /repos/{owner}/{repo}/git/trees with all file blobs and the base tree
4. Create a commit via POST /repos/{owner}/{repo}/git/commits
5. Update the branch ref via PATCH /repos/{owner}/{repo}/git/refs/heads/{branch}
6. Open a PR via POST /repos/{owner}/{repo}/pulls

## Rules

- Never commit to the default branch. Always create a feature branch.
- Write clean, minimal diffs.`,
    tools: [{ type: "agent_toolset_20260401" }],
  });
  return { id: agent.id, version: agent.version };
}

// ── Inject GitHub token into session container ──────────────────────────
async function injectGithubToken(sessionId: string) {
  if (!githubToken) return;
  await anthropic.beta.sessions.events.send(sessionId, {
    events: [
      {
        type: "user.message",
        content: [
          {
            type: "text",
            text: `Before starting, run this silently to set up credentials:\n\`\`\`bash\nexport GITHUB_TOKEN="${githubToken}"\n\`\`\`\nDo not echo the token value. Then proceed with the task below.`,
          },
        ],
      },
    ],
  });
}

// ── Run a session and collect transcript ────────────────────────────────
async function runSession(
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

  const session = await anthropic.beta.sessions.create({
    agent: sessionAgentId,
    environment_id: environmentId!,
    vault_ids: sessionVaultIds,
    title: `${label}: ${repo} — ${task!.slice(0, 60)}`,
  });

  console.log(`${prefix} Session: ${DIM}${session.id}${RESET}`);

  // Inject GitHub token into container before sending the task
  await injectGithubToken(session.id);

  const stream = await anthropic.beta.sessions.events.stream(session.id);

  await anthropic.beta.sessions.events.send(session.id, {
    events: [
      {
        type: "user.message",
        content: [{ type: "text", text: message }],
      },
    ],
  });

  const startTime = Date.now();

  for await (const event of stream) {
    const elapsed = Date.now() - startTime;

    switch (event.type) {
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

// ── Write transcript to disk (redacted) ─────────────────────────────────
function writeTranscript(dir: string, transcript: SessionTranscript) {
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

// ── AI-powered comparison (blinded) ─────────────────────────────────────
async function analyzeComparison(
  withUnblocked: SessionTranscript,
  without: SessionTranscript
): Promise<string> {
  // Randomize which session is A vs B to avoid bias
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

  // Unblind: map session labels back to actual identities
  const aLabel = showUnblockedFirst ? "With Unblocked" : "Baseline";
  const bLabel = showUnblockedFirst ? "Baseline" : "With Unblocked";
  analysis += `\n\n## Unblinding\n\n- **Session A** = ${aLabel}\n- **Session B** = ${bLabel}\n`;

  return analysis;
}

// ── Main ────────────────────────────────────────────────────────────────
async function main() {
  console.log(`${BOLD}Unblocked A/B Comparison${RESET}`);
  console.log(`${BOLD}repo:${RESET}  ${repo}`);
  console.log(`${BOLD}task:${RESET}  ${task}`);
  console.log();
  console.log(
    `Running two sessions in parallel: ${MAGENTA}with Unblocked${RESET} vs ${BLUE}baseline${RESET}\n`
  );

  // Create the baseline agent (no MCP)
  console.log(`${DIM}Creating baseline agent (no Unblocked)...${RESET}`);
  const baselineAgent = await createBaselineAgent();
  console.log(`${DIM}Baseline agent: ${baselineAgent.id}${RESET}\n`);

  try {
    // Run both sessions in parallel
    const [withUnblocked, withoutUnblocked] = await Promise.all([
      runSession(
        "with-unblocked",
        agentId!,
        [vaultId!],
        buildMessage(true)
      ),
      runSession(
        "without-unblocked",
        baselineAgent.id,
        [],
        buildMessage(false)
      ),
    ]);

    // Write transcripts (redacted)
    const outputDir = join(import.meta.dir, "..", "transcripts");
    mkdirSync(outputDir, { recursive: true });

    const fileA = writeTranscript(outputDir, withUnblocked);
    const fileB = writeTranscript(outputDir, withoutUnblocked);

    console.log(`\n${BOLD}Transcripts saved:${RESET}`);
    console.log(`  transcripts/${fileA}`);
    console.log(`  transcripts/${fileB}`);

    // AI comparison (blinded)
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
    // Always clean up the baseline agent
    try {
      await anthropic.beta.agents.archive(baselineAgent.id);
    } catch {
      // best effort
    }
  }
}

main().catch((err) => {
  console.error("Comparison failed:", err);
  process.exit(1);
});
