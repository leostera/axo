import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { chromePath, sid, startApp, startCloud } from "./fake-cloud.mjs";

const browserOptions = { skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000 };
const base = "/__tests__/chat";

test("Settings → Projects persists parallelism, global instructions, and default models, updates per-project Inherit hints, and renders cleanly on desktop + mobile", browserOptions, async () => {
  const models = [
    { provider: "primary", id: "fast", name: "Fast", thinkingLevels: ["low", "medium"] },
    { provider: "other", id: "deep", name: "Deep", thinkingLevels: ["low", "high"] },
  ];
  const project = {
    id: sid(61),
    name: "AlloyKit",
    icon: "folder",
    instructions: "Own packages/alloykit.",
    pinned: false,
    archived: false,
    sessions: [],
  };
  const cloud = await startCloud(new Map(), [], { models, projects: [project] });
  const app = await startApp(cloud);
  try {
    const context = await app.browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));

    await page.goto(`${app.appUrl}${base}`, { waitUntil: "networkidle" });

    // Open Settings → Projects tab (with folder icon)
    await page.getByRole("button", { name: "Settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "Projects" }).click();

    const panel = dialog.getByRole("region", { name: "Projects" });
    const toggle = panel.getByRole("switch", { name: "Maximize parallelism with subagents" });
    await toggle.waitFor();
    assert.equal(await toggle.isChecked(), false);

    // 1. Toggle Maximize parallelism with subagents -> instant persistence + Saved feedback
    await toggle.click();
    await panel.getByText("Saved", { exact: true }).waitFor();
    assert.equal(cloud.projectDefaults.maximizeParallelism, true);

    // 2. Edit and save Global project instructions
    const instructions = panel.getByRole("textbox", { name: "Global project instructions" });
    await instructions.fill("Always run typecheck, unit tests, and semguard check before reporting.");
    await panel.getByRole("button", { name: "Save instructions" }).click();
    await panel.getByText("Saved", { exact: true }).waitFor();
    assert.equal(cloud.projectDefaults.instructions, "Always run typecheck, unit tests, and semguard check before reporting.");

    // 3. Configure Default coordinator model (Codex · other/deep · High) and Default session model (Pi · primary/fast)
    const coordinator = panel.getByRole("group", { name: "Default coordinator model", exact: true });
    await coordinator.getByLabel("Default coordinator model harness").selectOption("codex");
    await coordinator.getByRole("button", { name: "Model: Host default" }).click();
    await coordinator.getByRole("combobox", { name: "Search models" }).fill("other");
    await coordinator.getByRole("option", { name: /Deep/ }).click();
    await coordinator.getByRole("button", { name: "Thinking: Default" }).click();
    await coordinator.getByText("High", { exact: true }).click();
    await panel.getByText("Saved", { exact: true }).waitFor();

    const sessionGroup = panel.getByRole("group", { name: "Default session model", exact: true });
    await sessionGroup.getByLabel("Default session model harness").selectOption("pi");
    await sessionGroup.getByRole("button", { name: "Model: Host default" }).click();
    await sessionGroup.getByRole("option", { name: /Fast/ }).click();
    await panel.getByText("Saved", { exact: true }).waitFor();

    assert.deepEqual(cloud.projectDefaults.coordinatorModel, {
      agent: "codex",
      model: { provider: "other", id: "deep" },
      thinkingLevel: "high",
    });
    assert.deepEqual(cloud.projectDefaults.sessionModel, {
      agent: "pi",
      model: { provider: "primary", id: "fast" },
    });

    // Capture desktop screenshot
    const desktopShot = join(tmpdir(), "axo-settings-projects-desktop.png");
    await page.screenshot({ path: desktopShot });

    // Capture mobile screenshot (390×844) and check zero horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileShot = join(tmpdir(), "axo-settings-projects-mobile.png");
    await page.screenshot({ path: mobileShot });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `unexpected horizontal overflow on mobile: ${overflow}px`);

    // 4. Reload and verify all Settings → Projects values survive reload
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Settings" }).click();
    await dialog.getByRole("button", { name: "Projects" }).click();
    assert.equal(await panel.getByRole("switch", { name: "Maximize parallelism with subagents" }).isChecked(), true);
    assert.equal(
      await panel.getByRole("textbox", { name: "Global project instructions" }).inputValue(),
      "Always run typecheck, unit tests, and semguard check before reporting.",
    );
    await panel.getByRole("button", { name: "Thinking: High" }).waitFor();
    await panel.getByRole("button", { name: "Model: primary/fast" }).waitFor();

    // 5. Verify per-project settings clearly show inherited Global Project Defaults on "Inherit"
    await page.goto(`${app.appUrl}${base}/projects/${project.id}/?view=settings`, { waitUntil: "networkidle" });
    const projectForm = page.getByRole("form", { name: "Project settings" });
    await projectForm.getByText("Global Project Defaults · Codex · other/deep · high").waitFor();
    await projectForm.getByText("Global Project Defaults · Pi · primary/fast").waitFor();

    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});
