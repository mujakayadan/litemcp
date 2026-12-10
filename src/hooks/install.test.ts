import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  compileStandaloneManifest,
  createDefaultHooksConfig,
  initStandaloneHooksConfig,
  readStandaloneHooksConfig,
  resolveHooksConfigPath,
} from "./config.ts";
import {
  HOOK_CAPABLE_HARNESSES,
  installRepoHooks,
  isLitemcpManagedCommand,
  listRepoHooks,
  uninstallRepoHooks,
} from "./install.ts";
import { testRepoHooks } from "./test-runner.ts";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "litemcp-hooks-test-"));
  tempDirs.push(dir);
  return dir;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("standalone hooks config", () => {
  it("creates starter config, refuses overwrite without force, and allows overwrite with force", () => {
    const repo = makeTempRepo();
    const first = initStandaloneHooksConfig(repo);
    expect(first.created).toBe(true);
    expect(existsSync(first.path)).toBe(true);

    const enabledIds = first.config.hooks.filter((h) => h.enabled !== false).map((h) => h.id);
    expect(enabledIds).toEqual([
      "block-no-verify",
      "shell-denylist",
      "protected-paths",
      "secret-pattern-guard",
    ]);
    const prek = first.config.hooks.find((h) => h.id === "prek-on-edit");
    expect(prek?.enabled).toBe(false);

    expect(() => initStandaloneHooksConfig(repo)).toThrow(/already exists/i);

    const second = initStandaloneHooksConfig(repo, {
      force: true,
      harnesses: ["claude-code", "cursor"],
    });
    expect(second.config.harnesses).toEqual(["claude-code", "cursor"]);
    expect(resolveHooksConfigPath(repo)).toBe(first.path);
  });

  it("validates schema strictly on invalid configs", () => {
    const repo = makeTempRepo();
    const writeCfg = (name: string, data: unknown): string => {
      const file = join(repo, name);
      writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
      return file;
    };

    expect(() =>
      readStandaloneHooksConfig(writeCfg("bad-ver.json", { version: 2, hooks: [] })),
    ).toThrow(/"version": 1/);
    expect(() =>
      readStandaloneHooksConfig(
        writeCfg("bad-harness.json", { version: 1, harnesses: ["unknown-ide"], hooks: [] }),
      ),
    ).toThrow(/invalid harness/i);
    expect(() =>
      readStandaloneHooksConfig(
        writeCfg("dup-id.json", {
          version: 1,
          hooks: [
            { id: "a", builtin: "block-no-verify" },
            { id: "a", builtin: "shell-denylist" },
          ],
        }),
      ),
    ).toThrow(/duplicate hook id/i);
    expect(() =>
      readStandaloneHooksConfig(
        writeCfg("both.json", {
          version: 1,
          hooks: [
            { id: "a", builtin: "block-no-verify", command: "echo hi", events: ["beforeShell"] },
          ],
        }),
      ),
    ).toThrow(/exactly one/i);
    expect(() =>
      readStandaloneHooksConfig(writeCfg("neither.json", { version: 1, hooks: [{ id: "a" }] })),
    ).toThrow(/exactly one/i);
    expect(() =>
      readStandaloneHooksConfig(
        writeCfg("bad-builtin.json", { version: 1, hooks: [{ id: "a", builtin: "nope" }] }),
      ),
    ).toThrow(/unknown builtin/i);
    expect(() =>
      readStandaloneHooksConfig(
        writeCfg("cmd-no-events.json", {
          version: 1,
          hooks: [{ id: "a", command: "node check.mjs" }],
        }),
      ),
    ).toThrow(/must declare non-empty "events"/i);
    expect(() =>
      readStandaloneHooksConfig(
        writeCfg("bad-event.json", {
          version: 1,
          hooks: [{ id: "a", builtin: "block-no-verify", events: ["notAnEvent"] }],
        }),
      ),
    ).toThrow(/invalid canonical hook event/i);
    expect(() =>
      readStandaloneHooksConfig(
        writeCfg("bad-regex.json", {
          version: 1,
          hooks: [{ id: "a", builtin: "block-no-verify", matchCommand: "[unclosed" }],
        }),
      ),
    ).toThrow(/invalid regex/i);
  });

  it("compiles enabled hooks into per-harness DispatchManifest", () => {
    const repo = makeTempRepo();
    const cfg = createDefaultHooksConfig(["claude-code"]);
    const manifest = compileStandaloneManifest(cfg, repo, "claude-code");
    expect(manifest.version).toBe(1);
    expect(manifest.from).toBe("claude-code");
    expect(manifest.targets.length).toBeGreaterThan(0);
    expect(
      manifest.targets.some((t) => t.id === "block-no-verify" && t.builtin === "block-no-verify"),
    ).toBe(true);
    expect(manifest.targets.some((t) => t.id === "prek-on-edit")).toBe(false);
  });
});

describe("installRepoHooks / uninstallRepoHooks / listRepoHooks", () => {
  it("installs across all 5 harnesses, preserves pre-existing user hooks/settings, is idempotent, and uninstalls cleanly", () => {
    const repo = makeTempRepo();
    initStandaloneHooksConfig(repo);

    // Seed pre-existing user settings/hooks across all 5 harnesses.
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(
      join(repo, ".claude", "settings.json"),
      JSON.stringify(
        {
          permissions: { allow: ["Read"] },
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "echo user-claude-hook" }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    mkdirSync(join(repo, ".cursor"), { recursive: true });
    writeFileSync(
      join(repo, ".cursor", "hooks.json"),
      JSON.stringify(
        {
          version: 1,
          customKey: true,
          hooks: {
            beforeShellExecution: [{ command: "echo user-cursor-hook", timeout: 5 }],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    mkdirSync(join(repo, ".antigravity"), { recursive: true });
    writeFileSync(
      join(repo, ".antigravity", "hooks.json"),
      JSON.stringify(
        {
          "user-group": {
            SessionStart: [{ type: "command", command: "echo user-ag-hook" }],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    mkdirSync(join(repo, ".gemini"), { recursive: true });
    writeFileSync(
      join(repo, ".gemini", "settings.json"),
      JSON.stringify(
        {
          theme: "dark",
          hooks: {
            BeforeTool: [
              {
                matcher: "run_shell_command",
                hooks: [{ type: "command", command: "echo user-gemini-hook" }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    mkdirSync(join(repo, ".codex"), { recursive: true });
    writeFileSync(
      join(repo, ".codex", "hooks.json"),
      JSON.stringify(
        {
          version: 1,
          hooks: {
            beforeShellExecution: [{ command: "echo user-codex-hook" }],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Dry-run does not create manifests.
    const dry = installRepoHooks(repo, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.filesWritten).toHaveLength(0);
    expect(existsSync(join(repo, ".litemcp", "dispatch-claude-code.json"))).toBe(false);

    // List before install.
    const listedBefore = listRepoHooks(repo);
    expect(listedBefore.hooks).toHaveLength(5);
    expect(listedBefore.installedHarnesses.every((h) => !h.installed)).toBe(true);

    // Real install across all 5 harnesses.
    const installed = installRepoHooks(repo, { bridgeSelf: true });
    expect(installed.harnesses.map((h) => h.harness)).toEqual([...HOOK_CAPABLE_HARNESSES]);
    expect(installed.filesWritten).toHaveLength(HOOK_CAPABLE_HARNESSES.length * 2);

    for (const harness of HOOK_CAPABLE_HARNESSES) {
      expect(existsSync(join(repo, ".litemcp", `dispatch-${harness}.json`))).toBe(true);
    }

    // Verify user hooks & settings were preserved alongside litemcp entries.
    const claudeDoc = readJson(join(repo, ".claude", "settings.json"));
    expect(claudeDoc.permissions).toEqual({ allow: ["Read"] });
    const claudePre = (claudeDoc.hooks as Record<string, unknown[]>).PreToolUse ?? [];
    expect(JSON.stringify(claudePre).includes("echo user-claude-hook")).toBe(true);
    expect(JSON.stringify(claudePre).includes(".litemcp/dispatch-claude-code.json")).toBe(true);

    const cursorDoc = readJson(join(repo, ".cursor", "hooks.json"));
    expect(cursorDoc.customKey).toBe(true);
    const cursorBeforeShell = (cursorDoc.hooks as Record<string, Array<{ command: string }>>)
      .beforeShellExecution;
    expect(cursorBeforeShell?.some((e) => e.command === "echo user-cursor-hook")).toBe(true);
    expect(cursorBeforeShell?.some((e) => isLitemcpManagedCommand(e.command))).toBe(true);

    const agDoc = readJson(join(repo, ".antigravity", "hooks.json"));
    expect(agDoc["user-group"]).toBeDefined();
    expect(agDoc["litemcp-hooks"]).toBeDefined();

    const geminiDoc = readJson(join(repo, ".gemini", "settings.json"));
    expect(geminiDoc.theme).toBe("dark");
    expect(JSON.stringify(geminiDoc.hooks).includes("echo user-gemini-hook")).toBe(true);
    expect(JSON.stringify(geminiDoc.hooks).includes(".litemcp/dispatch-gemini-cli.json")).toBe(
      true,
    );

    const codexDoc = readJson(join(repo, ".codex", "hooks.json"));
    expect(JSON.stringify(codexDoc.hooks).includes("echo user-codex-hook")).toBe(true);
    expect(JSON.stringify(codexDoc.hooks).includes(".litemcp/dispatch-codex.json")).toBe(true);

    // Idempotency: repeat install must produce identical files without duplicating entries.
    const claudeSnapshot = readFileSync(join(repo, ".claude", "settings.json"), "utf8");
    const cursorSnapshot = readFileSync(join(repo, ".cursor", "hooks.json"), "utf8");
    const agSnapshot = readFileSync(join(repo, ".antigravity", "hooks.json"), "utf8");
    const geminiSnapshot = readFileSync(join(repo, ".gemini", "settings.json"), "utf8");
    const codexSnapshot = readFileSync(join(repo, ".codex", "hooks.json"), "utf8");

    installRepoHooks(repo, { bridgeSelf: true });
    expect(readFileSync(join(repo, ".claude", "settings.json"), "utf8")).toBe(claudeSnapshot);
    expect(readFileSync(join(repo, ".cursor", "hooks.json"), "utf8")).toBe(cursorSnapshot);
    expect(readFileSync(join(repo, ".antigravity", "hooks.json"), "utf8")).toBe(agSnapshot);
    expect(readFileSync(join(repo, ".gemini", "settings.json"), "utf8")).toBe(geminiSnapshot);
    expect(readFileSync(join(repo, ".codex", "hooks.json"), "utf8")).toBe(codexSnapshot);

    // List after install.
    const listedAfter = listRepoHooks(repo);
    expect(listedAfter.installedHarnesses.every((h) => h.installed)).toBe(true);

    // Uninstall removes only litemcp-managed entries and dispatch manifests.
    const uninstalled = uninstallRepoHooks(repo);
    expect(uninstalled.filesModified).toHaveLength(5);
    expect(uninstalled.filesRemoved).toHaveLength(5);

    for (const harness of HOOK_CAPABLE_HARNESSES) {
      expect(existsSync(join(repo, ".litemcp", `dispatch-${harness}.json`))).toBe(false);
    }

    const claudeAfter = readJson(join(repo, ".claude", "settings.json"));
    expect(claudeAfter.permissions).toEqual({ allow: ["Read"] });
    expect(JSON.stringify(claudeAfter).includes("echo user-claude-hook")).toBe(true);
    expect(JSON.stringify(claudeAfter).includes(".litemcp/dispatch-")).toBe(false);

    const cursorAfter = readJson(join(repo, ".cursor", "hooks.json"));
    expect(cursorAfter.customKey).toBe(true);
    expect(JSON.stringify(cursorAfter).includes("echo user-cursor-hook")).toBe(true);
    expect(JSON.stringify(cursorAfter).includes(".litemcp/dispatch-")).toBe(false);

    const agAfter = readJson(join(repo, ".antigravity", "hooks.json"));
    expect(agAfter["user-group"]).toBeDefined();
    expect(agAfter["litemcp-hooks"]).toBeUndefined();

    const geminiAfter = readJson(join(repo, ".gemini", "settings.json"));
    expect(geminiAfter.theme).toBe("dark");
    expect(JSON.stringify(geminiAfter).includes("echo user-gemini-hook")).toBe(true);
    expect(JSON.stringify(geminiAfter).includes(".litemcp/dispatch-")).toBe(false);

    const codexAfter = readJson(join(repo, ".codex", "hooks.json"));
    expect(JSON.stringify(codexAfter).includes("echo user-codex-hook")).toBe(true);
    expect(JSON.stringify(codexAfter).includes(".litemcp/dispatch-")).toBe(false);

    const listedFinal = listRepoHooks(repo);
    expect(listedFinal.installedHarnesses.every((h) => !h.installed)).toBe(true);
  });
});

describe("testRepoHooks", () => {
  it("denies git commit --no-verify and allows git status", async () => {
    const repo = makeTempRepo();
    initStandaloneHooksConfig(repo);

    const denied = await testRepoHooks(repo, {
      event: "beforeShell",
      command: "git commit --no-verify -m test",
    });
    expect(denied.decision).toBe("deny");
    expect(denied.exitCode).toBe(0);
    expect(denied.matchedHookIds).toContain("block-no-verify");
    expect(denied.durationMs).toBeGreaterThanOrEqual(0);

    const allowed = await testRepoHooks(repo, {
      event: "beforeShell",
      command: "git status",
    });
    expect(allowed.decision).toBe("allow");
    expect(allowed.exitCode).toBe(0);

    // Verify harness-specific output formatting (Claude Code).
    const claudeDenied = await testRepoHooks(repo, {
      event: "beforeShell",
      harness: "claude-code",
      command: "git commit --no-verify -m test",
    });
    expect(claudeDenied.decision).toBe("deny");
    expect(
      (claudeDenied.stdoutJson.hookSpecificOutput as Record<string, unknown> | undefined)
        ?.permissionDecision,
    ).toBe("deny");

    // Verify rawInput fixture detection (Cursor payload).
    const cursorFixtureDenied = await testRepoHooks(repo, {
      event: "beforeShell",
      rawInput: {
        hook_event_name: "beforeShellExecution",
        command: "git push --force origin main",
      },
    });
    expect(cursorFixtureDenied.harness).toBe("cursor");
    expect(cursorFixtureDenied.decision).toBe("deny");
    expect(cursorFixtureDenied.matchedHookIds).toContain("shell-denylist");
  });
});
