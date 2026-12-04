import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compilePlugin, readPlugin } from "../compiler.ts";
import { parseFrontmatter } from "../frontmatter.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFixtureCursorPlugin(root: string): void {
  mkdirSync(join(root, ".cursor-plugin"), { recursive: true });
  mkdirSync(join(root, "hooks"), { recursive: true });
  mkdirSync(join(root, "rules"), { recursive: true });
  mkdirSync(join(root, "skills", "ops-check", "scripts"), { recursive: true });
  mkdirSync(join(root, "agents"), { recursive: true });
  mkdirSync(join(root, "lib", "core"), { recursive: true });

  writeFileSync(
    join(root, ".cursor-plugin", "plugin.json"),
    JSON.stringify({
      name: "demo-plugin",
      displayName: "Demo Plugin",
      version: "1.0.0",
      description: "Example plugin for adapter tests.",
      author: { name: "Example Author" },
    }),
  );

  writeFileSync(
    join(root, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "demo-read": {
          url: "http://127.0.0.1:47821/mcp/demo",
          headers: { Authorization: "Bearer ${env:DEMO_MCP_TOKEN}" },
        },
        "demo-write": {
          command: "node",
          args: ["${CURSOR_PLUGIN_ROOT}/lib/core/run-mcp.ts", "--tier", "write"],
          env: {
            DEMO_PASSTHROUGH: "${env:DEMO_PASSTHROUGH}",
            DEMO_MODE: "strict",
          },
        },
      },
    }),
  );

  writeFileSync(
    join(root, "hooks", "hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: {
        beforeMCPExecution: [
          {
            command: "node ./lib/core/run-guard.ts beforeMCPExecution",
            timeout: 10,
            failClosed: true,
          },
        ],
        beforeShellExecution: [
          {
            command: "node ./lib/core/run-guard.ts beforeShellExecution",
            matcher: "\\bdemo\\s",
            timeout: 10,
            failClosed: true,
          },
        ],
        stop: [{ command: "node ./hooks/review.ts", timeout: 10, loop_limit: 5 }],
      },
    }),
  );

  writeFileSync(
    join(root, "rules", "style.mdc"),
    `---
description: Enforce clean TypeScript files
globs:
  - src/**/*.{ts,tsx}
---

# Clean TS
Keep functions small.
`,
  );

  writeFileSync(
    join(root, "rules", "always.mdc"),
    `---
description: Always active rule
alwaysApply: true
---

# Always Active
No dead code.
`,
  );

  writeFileSync(
    join(root, "skills", "ops-check", "SKILL.md"),
    `---
name: ops-check
description: Verify operations before shipping.
---

# Ops Check
Run checks.
`,
  );
  writeFileSync(join(root, "skills", "ops-check", "scripts", "check.sh"), "#!/bin/sh\necho ok\n");

  writeFileSync(
    join(root, "agents", "reviewer.md"),
    `---
name: reviewer
description: Read-only code reviewer
model: inherit
readonly: true
---

Review code carefully.
`,
  );

  writeFileSync(join(root, "lib", "core", "run-mcp.ts"), "// runtime stub\n");
}

describe("plugin adapters", () => {
  it("reads a Cursor plugin and compiles it into Antigravity format", () => {
    const src = makeTempDir("litemcp-cursor-src-");
    const out = makeTempDir("litemcp-agy-out-");
    createFixtureCursorPlugin(src);

    const canonical = readPlugin(src);
    expect(canonical.name).toBe("demo-plugin");
    expect(canonical.mcpServers).toHaveLength(2);
    expect(canonical.hooks).toHaveLength(3);
    expect(canonical.rules).toHaveLength(2);
    expect(canonical.skills).toHaveLength(1);
    expect(canonical.agents).toHaveLength(1);

    const result = compilePlugin(canonical, {
      target: "antigravity",
      outDir: out,
      runtime: "reference",
      litemcpBin: "litemcp",
    });

    expect(result.target).toBe("antigravity");
    expect(existsSync(join(out, "plugin.json"))).toBe(true);
    expect(existsSync(join(out, "mcp_config.json"))).toBe(true);
    expect(existsSync(join(out, "hooks.json"))).toBe(true);
    expect(existsSync(join(out, "skills", "ops-check", "scripts", "check.sh"))).toBe(true);

    const mcp = JSON.parse(readFileSync(join(out, "mcp_config.json"), "utf8"));
    expect(mcp.mcpServers["demo-read"]).toEqual({
      url: "http://127.0.0.1:47821/mcp/demo",
      headers: { Authorization: "Bearer ${DEMO_MCP_TOKEN}" },
      variables: [
        {
          name: "DEMO_MCP_TOKEN",
          title: "Demo Mcp Token",
          description: "Value for DEMO_MCP_TOKEN.",
        },
      ],
    });
    expect(mcp.mcpServers["demo-write"]).toEqual({
      command: "node",
      args: [join(src, "lib/core/run-mcp.ts"), "--tier", "write"],
      env: { DEMO_MODE: "strict" },
    });

    const hooks = JSON.parse(readFileSync(join(out, "hooks.json"), "utf8"));
    expect(hooks["demo-plugin"].PreToolUse).toHaveLength(2);
    expect(hooks["demo-plugin"].Stop).toHaveLength(1);
    const shellPreTool = hooks["demo-plugin"].PreToolUse.find(
      (entry: { matcher: string }) => entry.matcher === "run_command",
    );
    expect(shellPreTool.hooks[0].command).toContain("--match-command-b64");
    expect(shellPreTool.hooks[0].command).toContain("--fail-closed");

    const globRule = parseFrontmatter(readFileSync(join(out, "rules", "style.md"), "utf8"));
    expect(globRule.data.trigger).toBe("glob");
    expect(globRule.data.globs).toBe("**/src/**/*.ts, **/src/**/*.tsx");

    const alwaysRule = parseFrontmatter(readFileSync(join(out, "rules", "always.md"), "utf8"));
    expect(alwaysRule.data.trigger).toBe("always_on");

    const agent = parseFrontmatter(readFileSync(join(out, "agents", "reviewer.md"), "utf8"));
    expect(agent.data.subagent).toBe(true);
    expect(agent.data.mainAgent).toBe(false);
    expect(agent.data.tools).toEqual(["read_file", "search_web"]);
  });

  it("compiles a Cursor plugin to Claude Code and Codex formats", () => {
    const src = makeTempDir("litemcp-cursor-src-");
    const claudeOut = makeTempDir("litemcp-claude-out-");
    const codexOut = makeTempDir("litemcp-codex-out-");
    createFixtureCursorPlugin(src);

    const canonical = readPlugin(src);

    compilePlugin(canonical, { target: "claude-code", outDir: claudeOut, runtime: "reference" });
    expect(existsSync(join(claudeOut, ".claude-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(claudeOut, ".mcp.json"))).toBe(true);
    expect(existsSync(join(claudeOut, "hooks", "hooks.json"))).toBe(true);

    const codexRes = compilePlugin(canonical, { target: "codex", outDir: codexOut });
    expect(existsSync(join(codexOut, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(codexOut, ".codex", "config.toml"))).toBe(true);
    expect(existsSync(join(codexOut, "skills", "ops-check", "SKILL.md"))).toBe(true);
    expect(codexRes.warnings.length).toBeGreaterThan(0);
  });

  it("reads a Claude Code plugin and compiles to Antigravity", () => {
    const src = makeTempDir("litemcp-claude-src-");
    const out = makeTempDir("litemcp-agy-from-claude-");

    mkdirSync(join(src, ".claude-plugin"), { recursive: true });
    mkdirSync(join(src, "hooks"), { recursive: true });
    mkdirSync(join(src, "commands"), { recursive: true });
    mkdirSync(join(src, "rules"), { recursive: true });
    mkdirSync(join(src, "agents"), { recursive: true });

    writeFileSync(
      join(src, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "claude-kit", version: "2.0.0", description: "Claude tools." }),
    );
    writeFileSync(
      join(src, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          api: {
            type: "http",
            url: "https://api.example.com/mcp",
            headers: { Authorization: "Bearer ${API_KEY}" },
          },
        },
      }),
    );
    writeFileSync(
      join(src, "hooks", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "node ./guard.mjs", timeout: 5 }],
            },
          ],
        },
      }),
    );
    writeFileSync(
      join(src, "commands", "deploy.md"),
      "---\ndescription: Deploy app\n---\nDeploy $ARGUMENTS safely.\n",
    );
    writeFileSync(
      join(src, "rules", "ts.md"),
      '---\npaths: ["src/**/*.ts"]\n---\nUse strict TS.\n',
    );
    writeFileSync(
      join(src, "agents", "auditor.md"),
      "---\nname: auditor\ndescription: Security auditor\ntools: [Read, Grep]\n---\nAudit only.\n",
    );

    const canonical = readPlugin(src);
    expect(canonical.sourceHarness).toBe("claude-code");
    expect(canonical.skills.map((s) => s.name)).toEqual(["deploy"]);
    expect(canonical.skills[0]?.content).toContain("what the user asked for");
    expect(canonical.hooks[0]?.event).toBe("beforeShell");
    expect(canonical.rules[0]?.trigger).toBe("glob");
    expect(canonical.agents[0]?.readonly).toBe(true);

    compilePlugin(canonical, { target: "antigravity", outDir: out, runtime: "reference" });
    expect(existsSync(join(out, "plugin.json"))).toBe(true);
    expect(existsSync(join(out, "skills", "deploy", "SKILL.md"))).toBe(true);
    const agent = parseFrontmatter(readFileSync(join(out, "agents", "auditor.md"), "utf8"));
    expect(agent.data.tools).toEqual(["read_file", "search_web"]);
  });

  it("reads a Codex bundle and round-trips Antigravity back to Cursor", () => {
    const codexSrc = makeTempDir("litemcp-codex-src-");
    const agyOut = makeTempDir("litemcp-agy-from-codex-");
    const cursorRoundTrip = makeTempDir("litemcp-cursor-rt-");

    mkdirSync(join(codexSrc, ".codex"), { recursive: true });
    mkdirSync(join(codexSrc, "skills", "lint-fix"), { recursive: true });
    writeFileSync(
      join(codexSrc, ".codex", "config.toml"),
      `[mcp_servers.docs]
url = "https://docs.example.com/mcp"
bearer_token_env_var = "DOCS_TOKEN"

[mcp_servers.local_helper]
command = "node"
args = ["./helper.js", "--stdio"]

[mcp_servers.local_helper.env]
MODE = "read"
`,
    );
    writeFileSync(join(codexSrc, "AGENTS.md"), "# Standards\nKeep code clean.\n");
    writeFileSync(
      join(codexSrc, "skills", "lint-fix", "SKILL.md"),
      "---\nname: lint-fix\ndescription: Fix lint errors\n---\nRun lint.\n",
    );

    const codexPlugin = readPlugin(codexSrc);
    expect(codexPlugin.sourceHarness).toBe("codex");
    expect(codexPlugin.mcpServers).toHaveLength(2);
    expect(codexPlugin.mcpServers[0]?.headers?.Authorization).toBe("Bearer ${env:DOCS_TOKEN}");
    expect(codexPlugin.rules[0]?.name).toBe("AGENTS");

    compilePlugin(codexPlugin, { target: "antigravity", outDir: agyOut });
    const agyPlugin = readPlugin(agyOut);
    expect(agyPlugin.sourceHarness).toBe("antigravity");

    compilePlugin(agyPlugin, { target: "cursor", outDir: cursorRoundTrip });
    expect(existsSync(join(cursorRoundTrip, ".cursor-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(cursorRoundTrip, "mcp.json"))).toBe(true);
    expect(existsSync(join(cursorRoundTrip, "rules", "AGENTS.mdc"))).toBe(true);
  });

  it("reads and compiles Gemini CLI, OpenCode, and Copilot bundles", () => {
    const geminiSrc = makeTempDir("litemcp-gemini-src-");
    const opencodeOut = makeTempDir("litemcp-opencode-out-");
    const copilotOut = makeTempDir("litemcp-copilot-out-");
    const roundTripGemini = makeTempDir("litemcp-gemini-rt-");

    mkdirSync(join(geminiSrc, "commands", "git"), { recursive: true });
    writeFileSync(
      join(geminiSrc, "gemini-extension.json"),
      JSON.stringify({
        name: "gemini-kit",
        version: "1.2.0",
        description: "Gemini tools",
        contextFileName: "GEMINI.md",
        mcpServers: {
          remote_docs: {
            httpUrl: "https://docs.example.com/mcp",
            headers: { Authorization: "Bearer ${env:TOKEN}" },
          },
          local_bin: { command: "node", args: ["./cli.js"] },
        },
      }),
    );
    writeFileSync(join(geminiSrc, "GEMINI.md"), "# Context\nFollow standards.\n");
    writeFileSync(
      join(geminiSrc, "commands", "git", "commit.toml"),
      'description = "Write a commit"\nprompt = """Create a commit for {{args}}."""\n',
    );

    const geminiPlugin = readPlugin(geminiSrc);
    expect(geminiPlugin.sourceHarness).toBe("gemini-cli");
    expect(geminiPlugin.mcpServers[0]?.url).toBe("https://docs.example.com/mcp");
    expect(geminiPlugin.skills[0]?.name).toBe("git-commit");
    expect(geminiPlugin.skills[0]?.content).toContain("what the user asked for");

    compilePlugin(geminiPlugin, { target: "opencode", outDir: opencodeOut });
    const opencodeJson = JSON.parse(readFileSync(join(opencodeOut, "opencode.json"), "utf8"));
    expect(opencodeJson.mcp.remote_docs).toEqual({
      type: "remote",
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "Bearer {env:TOKEN}" },
    });
    expect(opencodeJson.mcp.local_bin.type).toBe("local");
    expect(readPlugin(opencodeOut).sourceHarness).toBe("opencode");

    compilePlugin(geminiPlugin, { target: "copilot", outDir: copilotOut });
    expect(existsSync(join(copilotOut, ".github", "copilot-instructions.md"))).toBe(true);
    expect(existsSync(join(copilotOut, ".github", "skills", "git-commit", "SKILL.md"))).toBe(true);
    expect(existsSync(join(copilotOut, ".vscode", "mcp.json"))).toBe(true);
    expect(readPlugin(copilotOut).sourceHarness).toBe("copilot");

    compilePlugin(readPlugin(copilotOut), { target: "gemini-cli", outDir: roundTripGemini });
    expect(existsSync(join(roundTripGemini, "gemini-extension.json"))).toBe(true);
  });

  it("rewrites env-gated remote MCP servers to mcp-proxy under stdioEnvProxy without declaring variables", () => {
    const src = makeTempDir("litemcp-proxy-flag-src-");
    const out = makeTempDir("litemcp-proxy-flag-out-");
    createFixtureCursorPlugin(src);

    writeFileSync(
      join(src, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote_auth: {
            url: "http://127.0.0.1:47821/mcp/github",
            headers: {
              Authorization: "Bearer ${env:OPS_MCP_TOKEN}",
              "X-Tenant": "${env:OPS_TENANT}",
            },
          },
          remote_public: {
            url: "https://public.example.com/mcp",
          },
        },
      }),
    );

    const result = compilePlugin(readPlugin(src), {
      target: "antigravity",
      outDir: out,
      litemcpBin: ["node", "/opt/litemcp/cli.ts"],
      stdioEnvProxy: true,
      proxyTokenFile: "~/.ops/serve.token",
    });

    expect(result.warnings.some((w) => w.message.includes("Declares Antigravity variables"))).toBe(
      false,
    );

    const compiledMcp = JSON.parse(readFileSync(join(out, "mcp_config.json"), "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };

    expect(compiledMcp.mcpServers.remote_auth).toEqual({
      command: "node",
      args: [
        "/opt/litemcp/cli.ts",
        "mcp-proxy",
        "--url",
        "http://127.0.0.1:47821/mcp/github",
        "--token-env",
        "OPS_MCP_TOKEN",
        "--token-file",
        "~/.ops/serve.token",
        "--header-env",
        "X-Tenant=OPS_TENANT",
      ],
    });
    expect(compiledMcp.mcpServers.remote_auth?.variables).toBeUndefined();
    expect(compiledMcp.mcpServers.remote_public).toEqual({
      url: "https://public.example.com/mcp",
    });
  });
});
