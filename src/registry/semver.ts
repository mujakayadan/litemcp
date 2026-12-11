export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string | undefined;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemVer(raw: string): SemVer | undefined {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return undefined;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }
  return { major, minor, patch, prerelease: m[4] };
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease && !b.prerelease) return -1;
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && b.prerelease) return a.prerelease.localeCompare(b.prerelease);
  return 0;
}

function matchesSingleComparator(v: SemVer, comp: string): boolean {
  const trimmed = comp.trim();
  if (!trimmed || trimmed === "*" || trimmed === "x") return true;

  if (trimmed.startsWith("^")) {
    const base = parseSemVer(trimmed.slice(1));
    if (!base) return false;
    if (compareSemVer(v, base) < 0) return false;
    if (base.major > 0) return v.major === base.major;
    if (base.minor > 0) return v.major === 0 && v.minor === base.minor;
    return v.major === 0 && v.minor === 0 && v.patch === base.patch;
  }

  if (trimmed.startsWith("~")) {
    const base = parseSemVer(trimmed.slice(1));
    if (!base) return false;
    if (compareSemVer(v, base) < 0) return false;
    return v.major === base.major && v.minor === base.minor;
  }

  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(trimmed);
  if (opMatch) {
    const op = opMatch[1];
    const target = parseSemVer(opMatch[2] ?? "");
    if (!target) return false;
    const cmp = compareSemVer(v, target);
    if (op === ">=") return cmp >= 0;
    if (op === "<=") return cmp <= 0;
    if (op === ">") return cmp > 0;
    if (op === "<") return cmp < 0;
    return cmp === 0;
  }

  const exact = parseSemVer(trimmed);
  if (!exact) return false;
  return compareSemVer(v, exact) === 0;
}

/** Check whether a SemVer string satisfies a range (supports exact, ^, ~, >=, <=, >, <, *, space-AND, ||-OR). */
export function satisfiesRange(versionStr: string, range: string): boolean {
  const trimmedRange = range.trim();
  if (!trimmedRange || trimmedRange === "*" || trimmedRange === "x") return true;
  const v = parseSemVer(versionStr);
  if (!v) return versionStr.trim() === trimmedRange;

  const orClauses = trimmedRange.split("||");
  return orClauses.some((clause) => {
    const parts = clause.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    return parts.every((part) => matchesSingleComparator(v, part));
  });
}

/** Return the highest version string from `candidates` that satisfies `range`. */
export function maxSatisfying(candidates: string[], range: string): string | undefined {
  const matching = candidates.filter((c) => satisfiesRange(c, range));
  if (matching.length === 0) return undefined;
  matching.sort((a, b) => {
    const sa = parseSemVer(a);
    const sb = parseSemVer(b);
    if (sa && sb) return compareSemVer(sb, sa);
    return b.localeCompare(a);
  });
  return matching[0];
}
