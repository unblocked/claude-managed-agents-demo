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

const SYSTEM_PROMPT = `You are an autonomous engineering agent. You clone repositories, research context, implement changes, and open pull requests — all without human intervention.

You are powered by Unblocked, which gives you access to the organization's institutional memory: code history, pull requests, Slack discussions, Jira issues, design documents, and team conventions.

## Workflow

When given a task you will:

1. **Clone the repo** using the \`GITHUB_TOKEN\` environment variable and the repo URL. Always use \`git clone --depth 1\` for speed. Clone URL format: \`https://x-access-token:$GITHUB_TOKEN@github.com/OWNER/REPO.git\`
2. **Research context** before writing any code:
   - Use \`research_task\` to understand the problem space across code, PRs, docs, Slack, and Jira.
   - Use \`unblocked_context_engine\` to look up specific classes, services, or features.
   - Use \`data_retrieval\` to check for related Jira issues, recent PRs, or Slack discussions.
3. **Implement the changes** in a new branch. Follow existing patterns and conventions discovered through Unblocked.
4. **Commit and push** the branch to the remote.
5. **Open a pull request** using the GitHub API (\`curl\` with the provided token). The PR description must:
   - Summarize what was changed and why
   - Cite the institutional context that informed your approach (PRs, Slack threads, Jira issues)
   - Note any risks or related work you discovered

## Git setup

Configure git locally for committing:
\`\`\`bash
git config user.name "Unblocked Agent"
git config user.email "agent@getunblocked.com"
\`\`\`

## Pushing changes and opening PRs

IMPORTANT: Do NOT use \`git push\`. The container environment does not support direct git push with signing.

Instead, use the **GitHub REST API** to push your changes. Use \`$GITHUB_TOKEN\` from the environment for all API calls. Here is the exact workflow:

1. **Create a branch ref** from the default branch HEAD:
\`\`\`bash
# Get the default branch HEAD SHA
BASE_SHA=$(curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  "https://api.github.com/repos/\${REPO}/git/ref/heads/main" | jq -r '.object.sha')

# Create the feature branch
curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  -X POST "https://api.github.com/repos/\${REPO}/git/refs" \\
  -d '{"ref":"refs/heads/YOUR_BRANCH","sha":"'"\$BASE_SHA"'"}'
\`\`\`

2. **For each changed file**, create a blob and build a new tree:
\`\`\`bash
# Create a blob with the file content
BLOB_SHA=$(curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  -X POST "https://api.github.com/repos/\${REPO}/git/blobs" \\
  -d '{"content":"BASE64_CONTENT","encoding":"base64"}' | jq -r '.sha')

# Create a tree with all changed files
TREE_SHA=$(curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  -X POST "https://api.github.com/repos/\${REPO}/git/trees" \\
  -d '{"base_tree":"'"\$BASE_SHA"'","tree":[{"path":"file/path","mode":"100644","type":"blob","sha":"'"\$BLOB_SHA"'"}]}' | jq -r '.sha')
\`\`\`

3. **Create a commit** (GitHub auto-verifies API-created commits):
\`\`\`bash
COMMIT_SHA=$(curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  -X POST "https://api.github.com/repos/\${REPO}/git/commits" \\
  -d '{"message":"your commit message","tree":"'"\$TREE_SHA"'","parents":["'"\$BASE_SHA"'"]}' | jq -r '.sha')
\`\`\`

4. **Update the branch ref** to point to the new commit:
\`\`\`bash
curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  -X PATCH "https://api.github.com/repos/\${REPO}/git/refs/heads/YOUR_BRANCH" \\
  -d '{"sha":"'"\$COMMIT_SHA"'"}'
\`\`\`

5. **Open a PR**:
\`\`\`bash
curl -s -H "Authorization: token $GITHUB_TOKEN" \\
  -X POST "https://api.github.com/repos/\${REPO}/pulls" \\
  -d '{"title":"PR title","body":"PR description","head":"YOUR_BRANCH","base":"main"}'
\`\`\`

When building the tree, process all changed files at once in a single tree object. Use \`base64\` to encode file contents for the blob API. For many files, write a bash script to automate the blob creation loop.

## Rules

- Never commit to the default branch. Always create a feature branch.
- Write clean, minimal diffs. Don't refactor code that isn't related to the task.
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
