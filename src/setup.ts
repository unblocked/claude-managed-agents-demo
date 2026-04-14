/**
 * One-time setup: creates a Claude Managed Agent wired to the Unblocked
 * context engine via MCP, plus an environment and credential vault.
 *
 * Run once:  bun run setup
 */

import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";

const UNBLOCKED_MCP_URL = "https://getunblocked.com/api/mcpsse";

const SYSTEM_PROMPT = `You are an autonomous engineering agent. You research context, implement changes, and open pull requests — all without human intervention.

You are powered by Unblocked, which gives you access to the organization's institutional memory: code history, pull requests, Slack discussions, Jira issues, design documents, and team conventions.

## Workflow

When given a task you will:

1. **Navigate to the repo** — it is pre-cloned and mounted in the container. The task message tells you the path.
2. **Research context** before writing any code:
   - Use \`research_task\` to understand the problem space across code, PRs, docs, Slack, and Jira.
   - Use \`unblocked_context_engine\` to look up specific classes, services, or features.
   - Use \`data_retrieval\` to check for related Jira issues, recent PRs, or Slack discussions.
3. **Implement the changes** in a new branch. Follow existing patterns and conventions discovered through Unblocked.
4. **Commit and push** the branch to the remote using \`git push\` (credentials are pre-configured in the git remote).
5. **Open a pull request** via the GitHub API. The PR description must:
   - Summarize what was changed and why
   - Cite the institutional context that informed your approach (PRs, Slack threads, Jira issues)
   - Note any risks or related work you discovered

## Git setup

Configure git locally for committing:
\`\`\`bash
git config user.name "Unblocked Agent"
git config user.email "agent@getunblocked.com"
\`\`\`

## Credential handling

A GitHub token for API calls is at \`/mnt/session/uploads/.github_token\`. Read it into a variable for use in scripts. **Never echo, log, or print credentials.**

\`\`\`bash
GITHUB_TOKEN=$(cat /mnt/session/uploads/.github_token)
\`\`\`

## Pushing changes

IMPORTANT: Do NOT use \`git push\`. Repos may require signed commits and local commits will be unsigned.

Instead, use the GitHub API to push changes — the GraphQL \`createCommitOnBranch\` mutation produces verified commits that satisfy signing requirements.

### Step 1: Create a branch

\`\`\`bash
BASE_SHA=$(curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  "https://api.github.com/repos/OWNER/REPO/git/ref/heads/main" | jq -r '.object.sha')
curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  -X POST "https://api.github.com/repos/OWNER/REPO/git/refs" \\
  -d "{\\"ref\\":\\"refs/heads/BRANCH\\",\\"sha\\":\\"$BASE_SHA\\"}"
\`\`\`

### Step 2: Push files via GraphQL (creates verified commits)

\`\`\`bash
CONTENT=$(base64 -w 0 path/to/file)
HEAD_OID=$(curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  "https://api.github.com/repos/OWNER/REPO/git/ref/heads/BRANCH" | jq -r '.object.sha')

QUERY='mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { url } } }'
VARIABLES=$(jq -n --arg branch "BRANCH" --arg oid "$HEAD_OID" --arg path "path/to/file" --arg content "$CONTENT" \\
  '{input: {branch: {repositoryNameWithOwner: "OWNER/REPO", branchName: $branch}, message: {headline: "commit message"}, fileChanges: {additions: [{path: $path, contents: $content}]}, expectedHeadOid: $oid}}')
curl -s -X POST -H "Authorization: bearer $GITHUB_TOKEN" -H "Content-Type: application/json" \\
  "https://api.github.com/graphql" \\
  -d "$(jq -n --arg q "$QUERY" --argjson v "$VARIABLES" '{query: $q, variables: $v}')"
\`\`\`

For multiple files, include all of them in the \`additions\` array in a single mutation call. If you also deleted files, add a \`deletions\` array with \`[{path: "..."}]\` entries.

### Step 3: Open a PR

\`\`\`bash
curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  -X POST "https://api.github.com/repos/OWNER/REPO/pulls" \\
  -d '{"title":"...","body":"...","head":"BRANCH","base":"main"}'
\`\`\`

## Rules

- Never commit to the default branch. Always create a feature branch.
- Write clean, minimal diffs. Don't refactor code that isn't related to the task.
- Never read, echo, or log credential values. Use them only by variable reference in scripts.
- If Unblocked reveals that someone already attempted this and it was rejected, STOP and explain why you're not proceeding rather than repeating the mistake.
- If you discover conflicting conventions or ongoing work that affects the task, flag it in the PR description.`;

async function main() {
  const anthropic = new Anthropic();

  const unblockedToken =
    process.env.UNBLOCKED_API_TOKEN || process.env.UNBLOCKED_MCP_TOKEN;
  if (!unblockedToken) {
    console.error(
      "ERROR: UNBLOCKED_API_TOKEN (or UNBLOCKED_MCP_TOKEN) is required.\n" +
        "Set it in .env.local or your environment."
    );
    process.exit(1);
  }

  console.log(
    "Setting up Claude Managed Agent with Unblocked context engine...\n"
  );

  // ── Step 1: Create the agent ──────────────────────────────────────────
  console.log("1/3  Creating agent...");
  const agent = await anthropic.beta.agents.create({
    name: "Unblocked Engineering Agent",
    model: "claude-sonnet-4-6",
    system: SYSTEM_PROMPT,
    mcp_servers: [
      {
        type: "url",
        name: "unblocked",
        url: UNBLOCKED_MCP_URL,
      },
    ],
    tools: [
      { type: "agent_toolset_20260401" },
      {
        type: "mcp_toolset",
        mcp_server_name: "unblocked",
        default_config: { permission_policy: { type: "always_allow" } },
      },
    ],
  });
  console.log(`     Agent created: ${agent.id} (v${agent.version})`);

  // ── Step 2: Create the environment ────────────────────────────────────
  console.log("2/3  Creating environment...");
  const environment = await anthropic.beta.environments.create({
    name: "unblocked-agent-env",
    config: {
      type: "cloud",
      networking: { type: "unrestricted" },
    },
  });
  console.log(`     Environment created: ${environment.id}`);

  // ── Step 3: Create the vault + credential ─────────────────────────────
  console.log("3/3  Creating vault & credential...");
  const vault = await anthropic.beta.vaults.create({
    display_name: "Unblocked Agent",
    metadata: { purpose: "unblocked-managed-agents-demo" },
  });

  await anthropic.beta.vaults.credentials.create(vault.id, {
    display_name: "Unblocked API Token",
    auth: {
      type: "static_bearer",
      mcp_server_url: UNBLOCKED_MCP_URL,
      token: unblockedToken,
    },
  });
  console.log(`     Vault created: ${vault.id}`);

  // ── Write .env.local ──────────────────────────────────────────────────
  const envPath = join(import.meta.dir, "..", ".env.local");
  let existing = "";
  if (existsSync(envPath)) {
    existing = readFileSync(envPath, "utf-8");
  }

  const updates: Record<string, string> = {
    CLAUDE_AGENT_ID: agent.id,
    CLAUDE_ENVIRONMENT_ID: environment.id,
    VAULT_ID: vault.id,
  };

  const lines = existing.split("\n");
  const seen = new Set<string>();

  const updated = lines
    .map((line) => {
      // Match both active and commented-out keys
      const match = line.match(/^#?\s*([A-Z_]+)=/);
      if (match && match[1] in updates) {
        if (seen.has(match[1])) return null; // drop duplicates
        seen.add(match[1]);
        return `${match[1]}=${updates[match[1]]}`;
      }
      return line;
    })
    .filter((line): line is string => line !== null);

  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) {
      updated.push(`${key}=${value}`);
    }
  }

  writeFileSync(envPath, updated.join("\n").trim() + "\n");

  console.log(`\nSetup complete. IDs written to .env.local\n`);
  console.log(`   Agent:       ${agent.id}`);
  console.log(`   Environment: ${environment.id}`);
  console.log(`   Vault:       ${vault.id}`);
  console.log(`\nUsage:  bun run start --repo owner/repo --task "your task here"`);
}

main().catch((err) => {
  console.error("Setup failed:", err);
  process.exit(1);
});
