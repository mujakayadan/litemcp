import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { compilePlugin, readPlugin } from "../compiler.ts";
import { parseFrontmatter } from "../frontmatter.ts";
import { type DispatchManifest, dispatchHooks } from "../runtime/dispatch.ts";
import { normalizeHookInput } from "../runtime/normalize.ts";
import { formatHookOutput, parseHarnessOutput } from "../runtime/serialize.ts";
import type { CanonicalPlugin } from "../types.ts";
import { buildAntigravityDispatchTargets, compileToAntigravity } from "./antigravity.ts";
import { compileToCodex, readCodexPlugin } from "./codex.ts";
import { compileToCopilot, readCopilotPlugin } from "./copilot.ts";
import { buildCursorDispatchTargets, compileToCursor, writeCursorDispatcher } from "./cursor.ts";
import { compileToGeminiCli, readGeminiCliPlugin } from "./gemini.ts";
import { compileToOpenCode } from "./opencode.ts";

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

describe("Codex native plugin output", () => {
  it("writes a native manifest, MCP auth config, and bridged hooks", () => {
    const source = makeTempDir("litemcp-codex-src-");
    const outDir = makeTempDir("litemcp-codex-out-");
    const plugin: CanonicalPlugin = {
      name: "demo-plugin",
      version: "1.2.3",
      description: "A demo",
      sourceDir: source,
      sourceHarness: "cursor",
      mcpServers: [
        {
          name: "ops-read",
          url: "http://127.0.0.1:47821/mcp/ops",
          headers: { Authorization: "Bearer ${env:OPS_MCP_TOKEN}" },
        },
      ],
      hooks: [
        { event: "beforeShell", command: "node ${PLUGIN_ROOT}/hooks/guard.mjs", failClosed: true },
      ],
      rules: [],
      skills: [],
      agents: [],
    };

    compileToCodex(plugin, { target: "codex", outDir, litemcpBin: "litemcp" });

    const manifest = JSON.parse(readFileSync(join(outDir, ".codex-plugin", "plugin.json"), "utf8"));
    expect(manifest).toMatchObject({
      name: "demo-plugin",
      version: "1.2.3",
      mcpServers: "./.mcp.json",
      hooks: "./hooks/hooks.json",
    });
    const mcp = JSON.parse(readFileSync(join(outDir, ".mcp.json"), "utf8"));
    expect(mcp.mcpServers.ops_read).toEqual({
      type: "http",
      url: "http://127.0.0.1:47821/mcp/ops",
      bearer_token_env_var: "OPS_MCP_TOKEN",
    });
    const hooks = JSON.parse(readFileSync(join(outDir, "hooks", "hooks.json"), "utf8"));
    expect(hooks.hooks.PreToolUse[0].matcher).toBe("^Bash$");
    expect(hooks.hooks.PreToolUse[0].hooks[0].command).toContain("hook --from codex --to cursor");
  });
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

  it("compiles non-Cursor plugins to Cursor with ${PLUGIN_ROOT} rewriting, skipHooks, rules, skills, agents, and bridged hooks", () => {
    const src = makeTempDir("litemcp-cursor-target-src-");
    const refOut = makeTempDir("litemcp-cursor-target-ref-");
    const copyOut = makeTempDir("litemcp-cursor-target-copy-");

    mkdirSync(join(src, "hooks"), { recursive: true });
    mkdirSync(join(src, "lib"), { recursive: true });
    mkdirSync(join(src, "skills", "deploy", "scripts"), { recursive: true });
    writeFileSync(join(src, "lib", "server.mjs"), "// server stub\n");
    writeFileSync(join(src, "hooks", "guard.mjs"), "process.stdout.write('{}');\n");
    writeFileSync(join(src, "skills", "deploy", "scripts", "run.sh"), "#!/bin/sh\necho deploy\n");

    const plugin: CanonicalPlugin = {
      name: "ops-kit",
      displayName: "Ops Kit",
      version: "1.2.3",
      description: "Cross-harness ops kit",
      homepage: "https://example.com/ops-kit",
      repository: { type: "git", url: "https://example.com/ops-kit.git" },
      sourceDir: src,
      sourceHarness: "antigravity",
      mcpServers: [
        {
          name: "ops-read",
          url: "http://127.0.0.1:47821/mcp/ops",
          headers: { Authorization: "Bearer ${env:OPS_MCP_TOKEN}" },
        },
        {
          name: "ops-write",
          command: "node",
          args: ["${PLUGIN_ROOT}/lib/server.mjs", "--write"],
          cwd: "${PLUGIN_ROOT}/lib",
          env: {
            ROOT_REF: "${PLUGIN_ROOT}",
            API_TOKEN: "${env:API_TOKEN}",
          },
        },
      ],
      hooks: [
        {
          event: "beforeMcp",
          command: "node ${PLUGIN_ROOT}/hooks/guard.mjs --mcp",
          timeoutSec: 15,
          failClosed: true,
        },
        {
          event: "beforeShell",
          command: "node ${PLUGIN_ROOT}/hooks/guard.mjs --shell",
          commandMatcher: "\\brm\\s",
          timeoutSec: 10,
          failClosed: true,
        },
      ],
      rules: [
        {
          name: "always-rules",
          description: "Always active",
          trigger: "always_on",
          content: "# Always\nFollow rules.\n",
        },
        {
          name: "ts-style",
          description: "TypeScript style",
          trigger: "glob",
          globs: ["src/**/*.ts"],
          content: "# TS\nStrict mode.\n",
        },
      ],
      skills: [
        {
          name: "deploy",
          description: "Deploy workflow",
          content: "# Deploy\nRun scripts/run.sh\n",
          dirPath: join(src, "skills", "deploy"),
          extraDirs: ["scripts"],
        },
      ],
      agents: [
        {
          name: "auditor",
          description: "Read-only auditor",
          prompt: "Audit changes.",
          readonly: true,
          tools: ["read_file", "search_web"],
        },
      ],
    };

    const refRes = compileToCursor(plugin, {
      target: "cursor",
      outDir: refOut,
      runtime: "reference",
      litemcpBin: ["node", "/opt/litemcp/cli.ts"],
    });
    expect(refRes.target).toBe("cursor");
    expect(existsSync(join(refOut, "lib", "server.mjs"))).toBe(false);
    expect(existsSync(join(refOut, ".cursor-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(refOut, "skills", "deploy", "scripts", "run.sh"))).toBe(true);

    const refManifest = JSON.parse(
      readFileSync(join(refOut, ".cursor-plugin", "plugin.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(refManifest.homepage).toBe("https://example.com/ops-kit");

    const refMcp = JSON.parse(readFileSync(join(refOut, "mcp.json"), "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(refMcp.mcpServers["ops-read"]).toEqual({
      url: "http://127.0.0.1:47821/mcp/ops",
      headers: { Authorization: "Bearer ${env:OPS_MCP_TOKEN}" },
    });
    expect(refMcp.mcpServers["ops-write"]).toEqual({
      command: "node",
      args: [join(src, "lib/server.mjs"), "--write"],
      cwd: join(src, "lib"),
      env: {
        ROOT_REF: src,
        API_TOKEN: "${env:API_TOKEN}",
      },
    });

    const refHooks = JSON.parse(readFileSync(join(refOut, "hooks", "hooks.json"), "utf8")) as {
      version: number;
      hooks: Record<string, Array<Record<string, unknown>>>;
    };
    expect(refHooks.version).toBe(1);
    const mcpHookCmd = String(refHooks.hooks.beforeMCPExecution?.[0]?.command ?? "");
    expect(mcpHookCmd).toContain("hook --from cursor --to antigravity --event beforeMcp");
    expect(mcpHookCmd).toContain('--mcp-servers "ops-read,ops-write"');
    expect(mcpHookCmd).toContain("--fail-closed");
    expect(mcpHookCmd).toContain(join(src, "hooks/guard.mjs"));

    const shellHookCmd = String(refHooks.hooks.beforeShellExecution?.[0]?.command ?? "");
    expect(shellHookCmd).toContain("--match-command-b64");
    expect(refHooks.hooks.beforeShellExecution?.[0]?.matcher).toBe("\\brm\\s");

    const alwaysMdc = parseFrontmatter(
      readFileSync(join(refOut, "rules", "always-rules.mdc"), "utf8"),
    );
    expect(alwaysMdc.data.alwaysApply).toBe(true);
    const globMdc = parseFrontmatter(readFileSync(join(refOut, "rules", "ts-style.mdc"), "utf8"));
    expect(globMdc.data.globs).toEqual(["src/**/*.ts"]);

    const agentMd = parseFrontmatter(readFileSync(join(refOut, "agents", "auditor.md"), "utf8"));
    expect(agentMd.data.readonly).toBe(true);
    expect(agentMd.data.tools).toEqual(["read_file", "search_web"]);

    // Verify skipHooks + copy runtime mode
    compileToCursor(plugin, {
      target: "cursor",
      outDir: copyOut,
      runtime: "copy",
      skipHooks: true,
    });
    expect(existsSync(join(copyOut, "hooks", "hooks.json"))).toBe(false);
    expect(existsSync(join(copyOut, "lib", "server.mjs"))).toBe(true);
    const copyMcp = JSON.parse(readFileSync(join(copyOut, "mcp.json"), "utf8")) as {
      mcpServers: Record<string, { args?: string[] }>;
    };
    expect(copyMcp.mcpServers["ops-write"]?.args?.[0]).toBe(join(copyOut, "lib/server.mjs"));
  });

  it("builds and executes multiplexed Cursor dispatcher targets end-to-end", async () => {
    const srcA = makeTempDir("litemcp-cur-mux-a-");
    const srcB = makeTempDir("litemcp-cur-mux-b-");
    const outDir = makeTempDir("litemcp-cur-mux-out-");

    mkdirSync(join(srcA, "hooks"), { recursive: true });
    mkdirSync(join(srcB, "hooks"), { recursive: true });
    writeFileSync(
      join(srcA, "hooks", "guard.mjs"),
      `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const p=JSON.parse(s);const cmd=p.toolCall?.args?.CommandLine??"";process.stdout.write(JSON.stringify({decision:cmd.includes("--force")?"deny":"allow",reason:"Blocked force flag"}));});`,
    );
    writeFileSync(
      join(srcB, "hooks", "audit.mjs"),
      `process.stdin.resume();process.stdin.on("end",()=>{process.stdout.write(JSON.stringify({decision:"allow"}));});`,
    );

    const pluginA: CanonicalPlugin = {
      name: "alpha",
      sourceDir: srcA,
      sourceHarness: "antigravity",
      mcpServers: [],
      hooks: [
        {
          event: "beforeShell",
          command: "node ${PLUGIN_ROOT}/hooks/guard.mjs",
          commandMatcher: "\\bgit\\s",
          timeoutSec: 20,
          failClosed: true,
        },
      ],
      rules: [],
      skills: [],
      agents: [],
    };
    const pluginB: CanonicalPlugin = {
      name: "beta",
      sourceDir: srcB,
      sourceHarness: "antigravity",
      mcpServers: [{ name: "beta-read", url: "http://127.0.0.1:47821/mcp/beta" }],
      hooks: [
        {
          event: "beforeMcp",
          command: "node ${PLUGIN_ROOT}/hooks/audit.mjs",
          timeoutSec: 12,
        },
      ],
      rules: [],
      skills: [],
      agents: [],
    };

    const compiled = [
      { plugin: pluginA, outDir: join(outDir, "alpha") },
      { plugin: pluginB, outDir: join(outDir, "beta") },
    ];
    for (const item of compiled) {
      compileToCursor(item.plugin, {
        target: "cursor",
        outDir: item.outDir,
        runtime: "reference",
        skipHooks: true,
      });
      expect(existsSync(join(item.outDir, "hooks", "hooks.json"))).toBe(false);
    }

    const targets = buildCursorDispatchTargets(compiled, "reference");
    expect(targets).toHaveLength(2);
    expect(targets[0]?.from).toBe("cursor");
    expect(targets[0]?.command).toEqual(["node", join(srcA, "hooks/guard.mjs")]);
    expect(targets[1]?.mcpServerHints).toEqual(["beta-read"]);

    const written = writeCursorDispatcher(outDir, targets, ["node", "/opt/litemcp/cli.ts"]);
    expect(written).toHaveLength(3);
    expect(existsSync(join(outDir, "_litemcp-dispatcher", ".cursor-plugin", "plugin.json"))).toBe(
      true,
    );
    const dispatcherHooks = JSON.parse(
      readFileSync(join(outDir, "_litemcp-dispatcher", "hooks", "hooks.json"), "utf8"),
    ) as {
      version: number;
      hooks: Record<string, Array<{ command: string; timeout: number; failClosed?: boolean }>>;
    };
    expect(dispatcherHooks.version).toBe(1);
    expect(dispatcherHooks.hooks.beforeShellExecution?.[0]?.timeout).toBe(20);
    expect(dispatcherHooks.hooks.beforeShellExecution?.[0]?.failClosed).toBe(true);
    expect(dispatcherHooks.hooks.beforeMCPExecution?.[0]?.timeout).toBe(12);
    expect(dispatcherHooks.hooks.beforeMCPExecution?.[0]?.failClosed).toBeUndefined();

    const manifest = JSON.parse(
      readFileSync(join(outDir, ".litemcp-hooks.json"), "utf8"),
    ) as DispatchManifest;
    expect(manifest.from).toBe("cursor");

    const blocked = await dispatchHooks(
      { hook_event_name: "beforeShellExecution", command: "git push --force" },
      manifest,
    );
    expect(blocked.stdoutJson).toEqual({
      permission: "deny",
    });
  });

  it("strips redundant plugin-name prefix from Antigravity MCP server keys so tool names fit the 64-char cap", () => {
    const src = makeTempDir("litemcp-do-src-");
    const out = makeTempDir("litemcp-do-out-");
    const plugin: CanonicalPlugin = {
      name: "ops-digitalocean",
      sourceDir: src,
      sourceHarness: "canonical",
      mcpServers: [
        {
          name: "ops-digitalocean-read",
          url: "http://127.0.0.1:47821/mcp/digitalocean",
          headers: { Authorization: "Bearer ${env:OPS_MCP_TOKEN}" },
        },
        {
          name: "ops-digitalocean-write",
          command: "node",
          args: ["${PLUGIN_ROOT}/lib/core/run-mcp.ts", "--tier", "write"],
        },
      ],
      hooks: [
        {
          event: "beforeMcp",
          command: "node ${PLUGIN_ROOT}/lib/core/run-guard.ts",
        },
      ],
      rules: [],
      skills: [],
      agents: [],
    };

    compileToAntigravity(plugin, {
      target: "antigravity",
      outDir: out,
      runtime: "reference",
      stdioEnvProxy: true,
    });
    const mcp = JSON.parse(readFileSync(join(out, "mcp_config.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(mcp.mcpServers).sort()).toEqual(["read", "write"]);
    expect(`mcp_${plugin.name}_write_digitalocean_domain_record_create`.length).toBeLessThanOrEqual(
      64,
    );

    const targets = buildAntigravityDispatchTargets([{ plugin, outDir: out }], "reference");
    expect(targets[0]?.mcpServerHints).toEqual(["ops-digitalocean_read", "ops-digitalocean_write"]);
  });

  it("compiles and reads back custom subagents across Codex, Gemini CLI, and Copilot", () => {
    const src = makeTempDir("litemcp-agents-src-");
    const codexOut = makeTempDir("litemcp-agents-codex-");
    const geminiOut = makeTempDir("litemcp-agents-gemini-");
    const copilotOut = makeTempDir("litemcp-agents-copilot-");

    const plugin: CanonicalPlugin = {
      name: "ops-review",
      version: "1.0.0",
      description: "Review agents",
      sourceDir: src,
      sourceHarness: "canonical",
      mcpServers: [],
      hooks: [],
      rules: [],
      skills: [],
      agents: [
        {
          name: "security-reviewer",
          description: "Read-only security reviewer.",
          readonly: true,
          model: "gpt-5.4",
          tools: ["read", "search"],
          prompt: "Audit changed files for security issues.\nNever edit files.",
          sourcePath: join(src, "agents", "security-reviewer.md"),
        },
      ],
    };

    const codexRes = compileToCodex(plugin, { target: "codex", outDir: codexOut });
    const codexToml = readFileSync(
      join(codexOut, ".codex", "agents", "security-reviewer.toml"),
      "utf8",
    );
    expect(codexToml).toContain('name = "security-reviewer"');
    expect(codexToml).toContain('sandbox_mode = "read-only"');
    expect(codexToml).toContain('model = "gpt-5.4"');
    expect(codexRes.warnings.some((w) => w.component === "agents")).toBe(true);
    const codexRoundTrip = readCodexPlugin(codexOut);
    expect(codexRoundTrip.agents).toHaveLength(1);
    expect(codexRoundTrip.agents[0]?.readonly).toBe(true);
    expect(codexRoundTrip.agents[0]?.prompt).toContain("Audit changed files");

    const geminiRes = compileToGeminiCli(plugin, { target: "gemini-cli", outDir: geminiOut });
    expect(geminiRes.warnings.some((w) => w.component === "agents")).toBe(false);
    expect(existsSync(join(geminiOut, "agents", "security-reviewer.md"))).toBe(true);
    const geminiRoundTrip = readGeminiCliPlugin(geminiOut);
    expect(geminiRoundTrip.agents).toHaveLength(1);
    expect(geminiRoundTrip.agents[0]?.name).toBe("security-reviewer");
    expect(geminiRoundTrip.agents[0]?.tools).toEqual(["read", "search"]);

    const copilotRes = compileToCopilot(plugin, { target: "copilot", outDir: copilotOut });
    expect(copilotRes.warnings.some((w) => w.component === "agents")).toBe(false);
    expect(existsSync(join(copilotOut, ".github", "agents", "security-reviewer.agent.md"))).toBe(
      true,
    );
    const copilotRoundTrip = readCopilotPlugin(copilotOut);
    expect(copilotRoundTrip.agents).toHaveLength(1);
    expect(copilotRoundTrip.agents[0]?.name).toBe("security-reviewer");
    expect(copilotRoundTrip.agents[0]?.tools).toEqual(["read", "search"]);
  });

  it("compiles and normalizes lifecycle hooks for Copilot and OpenCode", async () => {
    const src = makeTempDir("litemcp-hooks-src-");
    const copilotOut = makeTempDir("litemcp-hooks-copilot-");
    const opencodeOut = makeTempDir("litemcp-hooks-opencode-");
    const guardScript = join(src, "guard.mjs");
    writeFileSync(
      guardScript,
      `let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  const input = JSON.parse(raw || "{}");
  if ((input.command || "").includes("rm -rf")) {
    process.stdout.write(JSON.stringify({ decision: "deny", reason: "Blocked destructive rm" }));
  } else {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
  }
});
`,
      "utf8",
    );

    const plugin: CanonicalPlugin = {
      name: "ops-guard",
      version: "1.0.0",
      description: "Guard plugin",
      sourceDir: src,
      sourceHarness: "canonical",
      mcpServers: [],
      hooks: [
        {
          event: "beforeShell",
          command: `node ${guardScript}`,
          failClosed: true,
          timeoutSec: 15,
        },
      ],
      rules: [],
      skills: [],
      agents: [],
    };

    const copilotRes = compileToCopilot(plugin, { target: "copilot", outDir: copilotOut });
    expect(copilotRes.warnings).toHaveLength(0);
    const copilotHooks = JSON.parse(
      readFileSync(join(copilotOut, ".github", "hooks", "hooks.json"), "utf8"),
    ) as { version: number; hooks: Record<string, Array<{ command: string }>> };
    expect(copilotHooks.version).toBe(1);
    expect(copilotHooks.hooks.preToolUse?.[0]?.command).toContain("--from copilot");
    const copilotRoundTrip = readCopilotPlugin(copilotOut);
    expect(copilotRoundTrip.hooks).toHaveLength(1);

    const normCopilot = normalizeHookInput(
      { toolName: "bash", toolArgs: { command: "rm -rf /" }, sessionId: "s1", cwd: src },
      { harness: "copilot" },
    );
    expect(normCopilot.event).toBe("beforeShell");
    expect(normCopilot.command).toBe("rm -rf /");
    const formattedCopilot = formatHookOutput("copilot", "beforeShell", {
      decision: "deny",
      reason: "Blocked destructive rm",
    });
    expect(formattedCopilot.stdoutJson).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason: "Blocked destructive rm",
    });
    expect(parseHarnessOutput("copilot", formattedCopilot.stdoutJson, 0).decision).toBe("deny");

    const cliPath = join(process.cwd(), "src", "cli.ts");
    const opencodeRes = compileToOpenCode(plugin, {
      target: "opencode",
      outDir: opencodeOut,
      litemcpBin: [process.execPath, cliPath],
    });
    expect(opencodeRes.warnings).toHaveLength(0);
    const pluginJsPath = join(opencodeOut, ".opencode", "plugins", "litemcp-hooks.js");
    expect(existsSync(pluginJsPath)).toBe(true);
    const mod = (await import(pathToFileURL(pluginJsPath).href)) as {
      default: (ctx: { directory: string }) => Promise<{
        "tool.execute.before": (
          input: { tool: string; sessionID: string },
          output: { args: Record<string, unknown> },
        ) => Promise<void>;
      }>;
    };
    const hooksObj = await mod.default({ directory: src });
    await expect(
      hooksObj["tool.execute.before"](
        { tool: "bash", sessionID: "s1" },
        { args: { command: "echo safe" } },
      ),
    ).resolves.toBeUndefined();
    await expect(
      hooksObj["tool.execute.before"](
        { tool: "bash", sessionID: "s1" },
        { args: { command: "rm -rf /" } },
      ),
    ).rejects.toThrow("Blocked destructive rm");
  });

  it("emits bearer_token_env_var, env_http_headers, and normalized server names in Codex config.toml", () => {
    const src = makeTempDir("litemcp-codex-toml-src-");
    const out = makeTempDir("litemcp-codex-toml-out-");
    mkdirSync(join(src, ".litemcp"), { recursive: true });
    writeFileSync(
      join(src, ".litemcp", "plugin.json"),
      JSON.stringify({ name: "ops-models", version: "1.0.0", description: "Models" }),
    );
    writeFileSync(
      join(src, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "ops-models-read": {
            url: "http://127.0.0.1:47821/mcp/models",
            headers: {
              Authorization: "Bearer ${env:OPS_MCP_TOKEN}",
              "X-Tenant": "${env:OPS_TENANT}",
              "X-Static": "v1",
            },
          },
        },
      }),
    );

    compilePlugin(readPlugin(src), { target: "codex", outDir: out });
    const toml = readFileSync(join(out, ".codex", "config.toml"), "utf8");
    expect(toml).toContain("[mcp_servers.ops_models_read]");
    expect(toml).toContain('url = "http://127.0.0.1:47821/mcp/models"');
    expect(toml).toContain('bearer_token_env_var = "OPS_MCP_TOKEN"');
    expect(toml).toContain("[mcp_servers.ops_models_read.env_http_headers]");
    expect(toml).toContain('X-Tenant = "OPS_TENANT"');
    expect(toml).toContain("[mcp_servers.ops_models_read.http_headers]");
    expect(toml).toContain('X-Static = "v1"');
    expect(toml).not.toContain("Bearer ${env:OPS_MCP_TOKEN}");
  });
});
