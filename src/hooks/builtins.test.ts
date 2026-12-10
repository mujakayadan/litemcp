import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalHookInput } from "../types.ts";
import {
  BUILTIN_HOOK_CATALOG,
  evaluateBuiltinHook,
  isBuiltinHookId,
  type PrekRunner,
} from "./builtins.ts";
import { BUILTIN_HOOK_IDS } from "./types.ts";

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

function makeInput(overrides: Partial<CanonicalHookInput>): CanonicalHookInput {
  return {
    harness: "canonical",
    event: "beforeShell",
    raw: {},
    ...overrides,
  };
}

describe("built-in hooks catalog", () => {
  it("exposes catalog metadata for every built-in hook id", () => {
    for (const id of BUILTIN_HOOK_IDS) {
      expect(isBuiltinHookId(id)).toBe(true);
      expect(BUILTIN_HOOK_CATALOG[id].id).toBe(id);
      expect(BUILTIN_HOOK_CATALOG[id].defaultEvents.length).toBeGreaterThan(0);
    }
    expect(isBuiltinHookId("unknown-hook")).toBe(false);
  });
});

describe("block-no-verify", () => {
  it("denies git commit, push, and merge with --no-verify", async () => {
    for (const cmd of [
      'git commit --no-verify -m "wip"',
      "git push --no-verify origin main",
      "git merge --no-verify feature",
      'git -C repo commit --no-verify -m "wip"',
    ]) {
      const res = await evaluateBuiltinHook("block-no-verify", makeInput({ command: cmd }));
      expect(res.decision).toBe("deny");
      expect(res.continue).toBe(false);
    }
  });

  it("denies -n on git commit and git merge, but allows git push -n (dry-run)", async () => {
    const commitN = await evaluateBuiltinHook(
      "block-no-verify",
      makeInput({ command: 'git commit -n -m "skip"' }),
    );
    expect(commitN.decision).toBe("deny");

    const commitCombined = await evaluateBuiltinHook(
      "block-no-verify",
      makeInput({ command: 'git commit -anm "skip"' }),
    );
    expect(commitCombined.decision).toBe("deny");

    const mergeN = await evaluateBuiltinHook(
      "block-no-verify",
      makeInput({ command: "git merge -n feature" }),
    );
    expect(mergeN.decision).toBe("deny");

    const pushDryRun = await evaluateBuiltinHook(
      "block-no-verify",
      makeInput({ command: "git push -n origin feature" }),
    );
    expect(pushDryRun).toEqual({});
  });

  it("denies HUSKY=0, PREK_SKIP=, and SKIP= on git commit/push/merge", async () => {
    for (const cmd of [
      'HUSKY=0 git commit -m "wip"',
      'PREK_SKIP=lint git commit -m "wip"',
      'SKIP=flake8 git commit -m "wip"',
      "export HUSKY=0 && git push origin feature",
    ]) {
      const res = await evaluateBuiltinHook("block-no-verify", makeInput({ command: cmd }));
      expect(res.decision).toBe("deny");
    }
  });

  it("allows normal git commands and mentions of --no-verify inside quoted commit messages", async () => {
    for (const cmd of [
      'git commit -m "feat: add --no-verify guard"',
      'git commit -am "document -n flag"',
      "git push origin feature",
      "git status",
    ]) {
      const res = await evaluateBuiltinHook("block-no-verify", makeInput({ command: cmd }));
      expect(res).toEqual({});
    }
  });
});

describe("protected-paths", () => {
  it("denies edits to default protected paths via filePath and toolInput", async () => {
    for (const input of [
      makeInput({ event: "preToolUse", filePath: ".env" }),
      makeInput({ event: "preToolUse", filePath: "apps/api/.env.local" }),
      makeInput({
        event: "preToolUse",
        toolName: "Write",
        toolInput: { file_path: "certs/a.pem" },
      }),
      makeInput({
        event: "preToolUse",
        toolName: "edit_file",
        toolInput: { TargetFile: "id.key" },
      }),
      makeInput({ event: "preToolUse", toolName: "edit_file", toolInput: { path: ".git/config" } }),
    ]) {
      const res = await evaluateBuiltinHook("protected-paths", input);
      expect(res.decision).toBe("deny");
      expect(res.continue).toBe(false);
    }
  });

  it("supports decision: 'ask' and custom paths via config", async () => {
    const askRes = await evaluateBuiltinHook(
      "protected-paths",
      makeInput({ event: "preToolUse", filePath: ".env.production" }),
      { decision: "ask" },
    );
    expect(askRes.decision).toBe("ask");

    const customRes = await evaluateBuiltinHook(
      "protected-paths",
      makeInput({ event: "preToolUse", filePath: "config/prod.json" }),
      { paths: ["config/prod.json"] },
    );
    expect(customRes.decision).toBe("deny");

    const replaceRes = await evaluateBuiltinHook(
      "protected-paths",
      makeInput({ event: "preToolUse", filePath: ".env" }),
      { paths: ["secrets/**"], replaceDefaults: true },
    );
    expect(replaceRes).toEqual({});
  });

  it("denies shell redirections and write commands targeting protected paths", async () => {
    for (const cmd of [
      "echo SECRET=1 > .env",
      "echo EXTRA=2 >> .env.local",
      "cat foo | tee certs/server.pem",
      "rm -f private.key",
      "mv .git/HEAD /tmp/head",
      "cp backup.env .env",
    ]) {
      const res = await evaluateBuiltinHook("protected-paths", makeInput({ command: cmd }));
      expect(res.decision).toBe("deny");
    }
  });

  it("allows safe file paths, read-only tools, and harmless shell commands", async () => {
    expect(
      await evaluateBuiltinHook(
        "protected-paths",
        makeInput({ event: "preToolUse", filePath: "src/index.ts" }),
      ),
    ).toEqual({});

    expect(
      await evaluateBuiltinHook(
        "protected-paths",
        makeInput({ event: "preToolUse", toolName: "read_file", filePath: ".env" }),
      ),
    ).toEqual({});

    expect(
      await evaluateBuiltinHook(
        "protected-paths",
        makeInput({ command: "echo ok > /dev/null && cp README.md docs/readme-copy.md" }),
      ),
    ).toEqual({});
  });
});

describe("shell-denylist", () => {
  it("denies destructive default shell commands", async () => {
    for (const cmd of [
      "rm -rf /",
      "rm -fr /*",
      "rm -rf ~",
      "rm -rf $HOME",
      "git push --force origin main",
      "git push -f origin master",
      "git push origin dev -f",
      "git reset --hard HEAD~1",
      "git clean -fd",
      "git clean -xdf",
      "chmod -R 777 /",
      'psql -c "DROP TABLE users;"',
      'psql -c "drop database prod;"',
    ]) {
      const res = await evaluateBuiltinHook("shell-denylist", makeInput({ command: cmd }));
      expect(res.decision).toBe("deny");
      expect(res.continue).toBe(false);
    }
  });

  it("supports extending patterns via config.patterns", async () => {
    const res = await evaluateBuiltinHook(
      "shell-denylist",
      makeInput({ command: "kubectl delete namespace prod" }),
      { patterns: ["\\bkubectl\\s+delete\\s+namespace\\b"] },
    );
    expect(res.decision).toBe("deny");
  });

  it("allows safe shell commands", async () => {
    for (const cmd of [
      "rm -rf /tmp/build-cache",
      "git push --force-with-lease origin feature/demo",
      "git push --force origin feature/demo",
      "git clean -n -d",
      "chmod -R 755 ./scripts",
      "git status",
    ]) {
      const res = await evaluateBuiltinHook("shell-denylist", makeInput({ command: cmd }));
      expect(res).toEqual({});
    }
  });
});

describe("secret-pattern-guard", () => {
  it("denies high-confidence secrets across command, prompt, and toolInput without echoing values", async () => {
    const awsKey = ["AKIA", "0123456789ABCDEF"].join("");
    const ghToken = ["ghp_", "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8"].join("");
    const ghPat = ["github_pat_", "11AABBCCDD_0123456789abcdef"].join("");
    const stripeKey = ["sk_live_", "0123456789abcdef01234567"].join("");
    const pemHeader = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const slackToken = ["xox", "b-1234567890-abcdefghij"].join("");

    const cases: Array<{ label: string; secret: string; input: CanonicalHookInput }> = [
      {
        label: "aws-access-key-id",
        secret: awsKey,
        input: makeInput({ event: "beforeShell", command: `export AWS_KEY=${awsKey}` }),
      },
      {
        label: "github-token",
        secret: ghToken,
        input: makeInput({ event: "beforePrompt", prompt: `use token ${ghToken}` }),
      },
      {
        label: "github-token",
        secret: ghPat,
        input: makeInput({ event: "preToolUse", toolInput: { auth: ghPat } }),
      },
      {
        label: "stripe-live-secret-key",
        secret: stripeKey,
        input: makeInput({ event: "beforeShell", command: `curl -u ${stripeKey}: https://api` }),
      },
      {
        label: "private-key-pem",
        secret: pemHeader,
        input: makeInput({ event: "preToolUse", toolInput: { content: `${pemHeader}\nABC` } }),
      },
      {
        label: "slack-token",
        secret: slackToken,
        input: makeInput({ event: "beforePrompt", prompt: `bot=${slackToken}` }),
      },
    ];

    for (const testCase of cases) {
      const res = await evaluateBuiltinHook("secret-pattern-guard", testCase.input);
      expect(res.decision).toBe("deny");
      expect(res.continue).toBe(false);
      expect(res.reason).toContain(testCase.label);
      expect(res.reason).not.toContain(testCase.secret);
      expect(res.userMessage).not.toContain(testCase.secret);
      expect(res.agentMessage).not.toContain(testCase.secret);
    }
  });

  it("allows inputs without high-confidence secrets", async () => {
    const res = await evaluateBuiltinHook(
      "secret-pattern-guard",
      makeInput({
        event: "beforePrompt",
        prompt: "Update README with example env var names like AWS_ACCESS_KEY_ID.",
      }),
    );
    expect(res).toEqual({});
  });
});

describe("prek-on-edit", () => {
  it("returns empty result when no prek or pre-commit config exists", async () => {
    const dir = makeTempDir("litemcp-prek-noconf-");
    let called = false;
    const runner: PrekRunner = async () => {
      called = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const res = await evaluateBuiltinHook(
      "prek-on-edit",
      makeInput({ event: "afterFileEdit", cwd: dir, filePath: "src/app.ts" }),
      { runner },
    );
    expect(called).toBe(false);
    expect(res).toEqual({});
  });

  it("returns empty result when prek is not installed (ENOENT) or exits 0", async () => {
    const dir = makeTempDir("litemcp-prek-ok-");
    writeFileSync(join(dir, "prek.toml"), "[hooks]\n");

    const enoentRunner: PrekRunner = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "spawn prek ENOENT",
      errorCode: "ENOENT",
    });
    expect(
      await evaluateBuiltinHook(
        "prek-on-edit",
        makeInput({ event: "afterFileEdit", cwd: dir, filePath: "src/app.ts" }),
        { runner: enoentRunner },
      ),
    ).toEqual({});

    const okRunner: PrekRunner = async (file, args) => {
      expect(file).toBe("prek");
      expect(args).toEqual(["run", "--files", "src/app.ts"]);
      return { exitCode: 0, stdout: "Passed", stderr: "" };
    };
    expect(
      await evaluateBuiltinHook(
        "prek-on-edit",
        makeInput({ event: "postToolUse", cwd: dir, filePath: "src/app.ts" }),
        { runner: okRunner },
      ),
    ).toEqual({});
  });

  it("returns truncated additionalContext and agentMessage when prek fails", async () => {
    const dir = makeTempDir("litemcp-prek-fail-");
    writeFileSync(join(dir, ".pre-commit-config.yaml"), "repos: []\n");

    const failRunner: PrekRunner = async () => ({
      exitCode: 1,
      stdout: "x".repeat(300),
      stderr: "lint error on line 4",
    });

    const res = await evaluateBuiltinHook(
      "prek-on-edit",
      makeInput({ event: "afterFileEdit", cwd: dir, filePath: "src/app.ts" }),
      { runner: failRunner, maxOutputChars: 80 },
    );
    expect(res.decision).toBeUndefined();
    expect(res.additionalContext).toContain("prek-on-edit reported issues for src/app.ts");
    expect(res.additionalContext).toContain("... (truncated)");
    expect(res.agentMessage).toBe(res.additionalContext);
  });
});
