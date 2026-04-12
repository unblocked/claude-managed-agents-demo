/**
 * Clone a repo, execute a task with Unblocked context, push a PR.
 *
 * Usage:
 *   bun run start --repo owner/repo --task "Add rate limiting to the API"
 *   bun run start --repo owner/repo --task "Fix the auth bug described in JIRA-1234"
 */

import Anthropic from "@anthropic-ai/sdk";
import { parseArgs } from "util";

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
    "Usage: bun run start --repo owner/repo --task \"your task here\"\n\n" +
      "Required env vars: CLAUDE_AGENT_ID, CLAUDE_ENVIRONMENT_ID, VAULT_ID (run `bun run setup` first)\n" +
      "Optional env vars: GITHUB_TOKEN (for pushing branches and opening PRs)"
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

// ── ANSI ────────────────────────────────────────────────────────────────
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";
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

// ── Build the task message ──────────────────────────────────────────────
function buildMessage(): string {
  const parts = [
    `## Task\n\n${task}`,
    `## Repository\n\n\`${repo}\``,
  ];

  if (githubToken) {
    parts.push(
      `## Credentials\n\n` +
        `A GitHub token is available in the environment variable \`GITHUB_TOKEN\`.\n` +
        `Use it for git operations and GitHub API calls.\n` +
        `Clone URL: \`https://x-access-token:$GITHUB_TOKEN@github.com/${repo}.git\``
    );
  } else {
    parts.push(
      `## Credentials\n\n` +
        `No GitHub token provided. Clone the repo via HTTPS (public) and implement the changes locally.\n` +
        `Skip the push and PR steps.`
    );
  }

  return parts.join("\n\n");
}

// ── Main ────────────────────────────────────────────────────────────────
async function main() {
  const anthropic = new Anthropic();

  console.log(`${BOLD}repo:${RESET}  ${repo}`);
  console.log(`${BOLD}task:${RESET}  ${task}`);
  console.log();

  // Create session
  const session = await anthropic.beta.sessions.create({
    agent: agentId!,
    environment_id: environmentId!,
    vault_ids: [vaultId!],
    title: `${repo}: ${task!.slice(0, 80)}`,
  });

  console.log(`${DIM}session: ${session.id}${RESET}\n`);

  // Inject GITHUB_TOKEN as an env var in the container
  if (githubToken) {
    await anthropic.beta.sessions.events.send(session.id, {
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

  // Open stream, then send the task
  const stream = await anthropic.beta.sessions.events.stream(session.id);

  await anthropic.beta.sessions.events.send(session.id, {
    events: [
      {
        type: "user.message",
        content: [{ type: "text", text: buildMessage() }],
      },
    ],
  });

  // Stream events
  let unblockedCalls = 0;
  let toolCalls = 0;
  const startTime = Date.now();

  for await (const event of stream) {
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
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
        console.log(`\n\n${GREEN}${BOLD}Done.${RESET}`);
        console.log(
          `${DIM}${elapsed}s | ${unblockedCalls} Unblocked queries | ${toolCalls} tool calls${RESET}`
        );
        break;
      }

      case "session.status_terminated": {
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
}

main().catch((err) => {
  console.error("Failed:", err);
  process.exit(1);
});
