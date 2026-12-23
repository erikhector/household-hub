import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

// DEPS-4: the web sandbox ships one prebuilt Chromium under
// PLAYWRIGHT_BROWSERS_PATH and `playwright install` isn't allowed there, so
// after a Playwright bump the build it asks for (chromium_headless_shell-N)
// can be missing while an older full Chromium sits right beside it. When
// the expected headless shell isn't installed, launch that Chromium by
// path instead of failing. Anywhere the expected browser exists (CI, a
// normal local install) this returns undefined and Playwright finds its own.
// DEPS-19 moved it here from playwright.config.ts so the design-audit
// config (playwright.audit.config.ts) gets the same fallback: the UX
// scout runs that sweep in the sandbox too.
function fallbackChromium(): string | undefined {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!root || !existsSync(root) || existsSync(chromium.executablePath())) return undefined;
  const full = readdirSync(root).filter((e) => /^chromium-\d+$/.test(e)).sort().pop();
  const exe = full && path.join(root, full, "chrome-linux64", "chrome");
  return exe && existsSync(exe) ? exe : undefined;
}

const executablePath = fallbackChromium();
export const launchOptions = executablePath ? { executablePath } : {};
