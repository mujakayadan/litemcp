export type FrontmatterValue = string | number | boolean | string[];

export interface ParsedDocument {
  data: Record<string, FrontmatterValue>;
  body: string;
  hasFrontmatter: boolean;
}

function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseScalar(raw: string): FrontmatterValue {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed) && !trimmed.startsWith("0")) {
    return Number(trimmed);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => unquote(part));
  }
  return unquote(trimmed);
}

/** Parse YAML frontmatter (`--- ... ---`) and markdown body without external dependencies. */
export function parseFrontmatter(markdown: string): ParsedDocument {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }

  const endIdx = normalized.indexOf("\n---\n", 4);
  const eofEndIdx = endIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : endIdx;
  if (eofEndIdx === -1) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }

  const yamlText = normalized.slice(4, eofEndIdx);
  const bodyStart = eofEndIdx + 5;
  const body = bodyStart <= normalized.length ? normalized.slice(bodyStart) : "";
  const lines = yamlText.split("\n");
  const data: Record<string, FrontmatterValue> = {};

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim() || line.trimStart().startsWith("#")) {
      i += 1;
      continue;
    }

    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) {
      i += 1;
      continue;
    }

    const key = match[1] ?? "";
    const rest = (match[2] ?? "").trim();

    if (rest === ">-" || rest === ">" || rest === "|-" || rest === "|") {
      const blockLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        if (nextLine.trim() === "" || /^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine.replace(/^[ \t]{2}/, "").trimEnd());
          i += 1;
        } else {
          break;
        }
      }
      const joined = rest.startsWith(">")
        ? blockLines
            .map((l) => l.trim())
            .filter(Boolean)
            .join(" ")
        : blockLines.join("\n").trimEnd();
      data[key] = joined;
      continue;
    }

    if (rest === "") {
      const listItems: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const itemLine = lines[j] ?? "";
        const itemMatch = itemLine.match(/^[ \t]*-\s+(.*)$/);
        if (itemMatch) {
          listItems.push(unquote(itemMatch[1] ?? ""));
          j += 1;
        } else if (itemLine.trim() === "") {
          j += 1;
        } else {
          break;
        }
      }
      if (listItems.length > 0) {
        data[key] = listItems;
        i = j;
        continue;
      }
      data[key] = "";
      i += 1;
      continue;
    }

    data[key] = parseScalar(rest);
    i += 1;
  }

  return { data, body: body.replace(/^\n+/, ""), hasFrontmatter: true };
}

function formatYamlString(value: string): string {
  if (/[:#[\]{}&*!|>'"%@`\n]|^\s|\s$/.test(value) || value === "") {
    return JSON.stringify(value);
  }
  return value;
}

/** Serialize frontmatter key-value pairs and markdown body back into a markdown string. */
export function serializeFrontmatter(
  data: Record<string, FrontmatterValue | undefined>,
  body: string,
): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      lines.push(`${key}: [${value.map((v) => formatYamlString(v)).join(", ")}]`);
    } else if (typeof value === "boolean" || typeof value === "number") {
      lines.push(`${key}: ${String(value)}`);
    } else {
      lines.push(`${key}: ${formatYamlString(value)}`);
    }
  }
  lines.push("---", "");
  const cleanBody = body.replace(/^\r?\n+/, "");
  return `${lines.join("\n")}${cleanBody}${cleanBody.endsWith("\n") ? "" : "\n"}`;
}
