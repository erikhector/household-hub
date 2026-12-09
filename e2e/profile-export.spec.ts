import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { unique, uniqueId, withDb } from "./db";
import { E2E_HOUSEHOLD, E2E_USER } from "./seed";

// SEC-10: "Export my data" on the Profile page downloads the signed-in
// user's own data, including their part of shared features. A note written
// through the UI must turn up in the file the button downloads, and the
// response must never be cacheable. The exact key set is pinned by the
// route's unit test; this proves the real query and download work end to end.

test("export my data includes a note I wrote and isn't cached", async ({ page }) => {
  const note = unique("Plumber comes Thursday");
  // MCP-8: an AI-assistant token, made straight in the database (the
  // Profile UI path is covered by mcp.spec.ts), must be listed by name
  // without its hash.
  const tokenId = uniqueId("export-token");
  const tokenName = unique("Export assistant");
  const tokenHash = `hash-${tokenId}`;
  await withDb((db) =>
    db.query(
      `INSERT INTO "AgentToken" (id, "userId", "householdId", name, "tokenHash", prefix) VALUES ($1, $2, $3, $4, $5, 'sqr_Test')`,
      [tokenId, E2E_USER.id, E2E_HOUSEHOLD.id, tokenName, tokenHash],
    ),
  );
  try {
    await page.goto("/dashboard/household?tab=notes");
    await page.getByRole("textbox", { name: "New note" }).fill(note);
    await page.getByRole("button", { name: "Add note" }).click();
    await expect(page.getByText(note)).toBeVisible();

    await page.goto("/dashboard/profile");
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("link", { name: "Export my data" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^squirrel-my-data-\d{4}-\d{2}-\d{2}\.json$/);

    const data = JSON.parse(await readFile(await download.path(), "utf8"));
    expect(data.householdNotes.map((n: { body: string }) => n.body)).toContain(note);
    expect(data).toHaveProperty("preferences.locale");
    expect(data).toHaveProperty("pushSubscriptions");
    expect(data).toHaveProperty("householdTasks");
    expect(data).toHaveProperty("transactionSplits");
    expect(data).toHaveProperty("memberSettlements");
    expect(JSON.stringify(data)).not.toContain("passwordHash");
    expect(data.agentTokens).toContainEqual(
      expect.objectContaining({ name: tokenName, prefix: "sqr_Test", householdName: E2E_HOUSEHOLD.name, lastUsedAt: null }),
    );
    expect(JSON.stringify(data)).not.toContain(tokenHash);

    const response = await page.request.get("/dashboard/profile/export-data");
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
  } finally {
    // A user may hold only 10 tokens, and every project reruns this spec as
    // the same seed user, so the row goes even when an assertion fails.
    await withDb((db) =>
      db.query(`DELETE FROM "AgentToken" WHERE id = $1 AND "userId" = $2`, [tokenId, E2E_USER.id]),
    );
  }
});
