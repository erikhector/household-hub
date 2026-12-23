// Guards BACKLOG.md's Phase 1 promise: "independent, no schema changes,
// parallel-safe except where noted". The builder picks every Phase 1 item it
// can run at once, so an item filed there that adds a migration, or that
// rewrites package-lock.json without saying so, gets built in parallel with
// another one and the two PRs clash. Scout and product PRs filed both kinds
// in one week (#2190: a migration in Phase 1; #2264: two lockfile bumps,
// neither marked), and each cost a review round to catch. Same idea as
// page-coverage.test.ts: the mistake fails `npm test` instead of waiting for
// a reviewer to notice.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const BACKLOG = readFileSync(path.resolve(__dirname, "../../BACKLOG.md"), "utf8");

// Each open item in Phase 1, as { id, text } with its wrapped lines joined.
function phase1Items(): { id: string; text: string }[] {
  const start = BACKLOG.indexOf("\n## Phase 1");
  const end = BACKLOG.indexOf("\n## Phase 2");
  expect(start, "BACKLOG.md has no '## Phase 1' heading").toBeGreaterThan(-1);
  expect(end, "BACKLOG.md has no '## Phase 2' heading").toBeGreaterThan(start);
  return BACKLOG.slice(start, end)
    .split(/\n(?=- \[|#)/)
    .filter((block) => block.startsWith("- ["))
    .map((block) => ({
      id: /\*\*([A-Z]+-\d+[a-z]?)\./.exec(block)?.[1] ?? block.slice(0, 40),
      text: block.replace(/\s+/g, " "),
    }));
}

// "adds a migration", "a data-only migration", `prisma/migrations/`, … but
// not a quoted REQUIREMENTS.md heading like "Migration drift and tooling pins".
const ADDS_MIGRATION =
  /prisma\/migrations|schema\.prisma|migrate dev|\b(?:adds?|adding|a|an|new|one)\s+(?:[\w-]+\s+)?migration\b/i;
const TOUCHES_LOCKFILE = /package(?:-lock)?\.json|lockfile/i;

describe("BACKLOG.md Phase 1", () => {
  const items = phase1Items();

  it("holds no item that adds a migration", () => {
    for (const { id, text } of items) {
      expect(
        ADDS_MIGRATION.test(text),
        `${id} adds a migration: move it to "## Phase 2 — schema changes, one at a time"`,
      ).toBe(false);
    }
  });

  it("marks every item that rewrites the lockfile as its own PR", () => {
    for (const { id, text } of items) {
      if (!TOUCHES_LOCKFILE.test(text)) continue;
      expect(
        /own PR/.test(text),
        `${id} touches package.json/the lockfile: mark it "own PR — touches \`package.json\`/lockfile" ` +
          `(and "after <ID>" if it must wait for another), like MAINT-12`,
      ).toBe(true);
    }
  });
});
