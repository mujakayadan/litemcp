import { describe, expect, it } from "vitest";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter.ts";

describe("frontmatter", () => {
  it("parses scalars, inline lists, and multiline descriptions", () => {
    const doc = parseFrontmatter(`---
name: standards-reviewer
description: >-
  First line of description.
  Second line.
alwaysApply: true
globs:
  - src/**/*.ts
  - test/**/*.ts
tools: [read_file, edit_file]
---

# Body
Hello world.
`);

    expect(doc.hasFrontmatter).toBe(true);
    expect(doc.data.name).toBe("standards-reviewer");
    expect(doc.data.description).toBe("First line of description. Second line.");
    expect(doc.data.alwaysApply).toBe(true);
    expect(doc.data.globs).toEqual(["src/**/*.ts", "test/**/*.ts"]);
    expect(doc.data.tools).toEqual(["read_file", "edit_file"]);
    expect(doc.body).toBe("# Body\nHello world.\n");
  });

  it("returns raw body when frontmatter is absent", () => {
    const doc = parseFrontmatter("# Plain markdown\nNo metadata.\n");
    expect(doc.hasFrontmatter).toBe(false);
    expect(doc.data).toEqual({});
    expect(doc.body).toBe("# Plain markdown\nNo metadata.\n");
  });

  it("round-trips frontmatter serialization cleanly", () => {
    const text = serializeFrontmatter(
      {
        name: "my-agent",
        description: "Checks code: strictly",
        subagent: true,
        tools: ["read_file", "run_command"],
        ignored: undefined,
      },
      "# System prompt\n\nFollow rules.",
    );

    const parsed = parseFrontmatter(text);
    expect(parsed.data).toEqual({
      name: "my-agent",
      description: "Checks code: strictly",
      subagent: true,
      tools: ["read_file", "run_command"],
    });
    expect(parsed.body).toBe("# System prompt\n\nFollow rules.\n");
  });
});
