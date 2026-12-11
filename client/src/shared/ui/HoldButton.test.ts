import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { chromium, type Browser, type Page } from "@playwright/test";

let server: ViteDevServer;
let browser: Browser;
let page: Page;
let url: string;
beforeAll(async () => {
  server = await createServer({ configFile: false, server: { port: 0, strictPort: false }, appType: "spa" });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("No test server address");
  url = `http://127.0.0.1:${address.port}/src/shared/ui/hold-fixture.html`;
  browser = await chromium.launch({ headless: true, executablePath: process.env.UI_TEST_BROWSER || undefined });
}, 20000);
afterAll(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => { page = await browser.newPage(); await page.goto(url); });
afterAll(async () => { await page?.close(); });

describe("HoldButton", () => {
  it("completes once after holding and cancels on release or pointer exit", async () => {
    const button = page.getByRole("button", { name: "按住" });
    expect(await button.evaluate(el => getComputedStyle(el).backgroundColor)).toBe("rgb(162, 45, 37)");
    expect(await page.locator("section").evaluate(el => getComputedStyle(el).padding)).toBe("16px");
    const box = (await button.boundingBox())!;
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down(); await page.waitForTimeout(250); await page.mouse.up();
    expect(await page.locator("output").textContent()).toBe("1");
    await page.mouse.down(); await page.waitForTimeout(50); await page.mouse.up();
    await page.waitForTimeout(250);
    await page.mouse.down(); await page.mouse.move(box.x + box.width + 20, box.y + 10);
    await page.waitForTimeout(250); await page.mouse.up();
    expect(await page.locator("output").textContent()).toBe("1");
    await page.close();
  });
  it("cancels on disable and supports keyboard release and Escape", async () => {
    const button = page.getByRole("button", { name: "按住" });
    await button.focus(); await page.keyboard.down("Space"); await page.keyboard.up("Space");
    await page.waitForTimeout(250);
    await page.keyboard.down("Enter"); await page.keyboard.press("Escape"); await page.keyboard.up("Enter");
    await page.waitForTimeout(250);
    await page.keyboard.down("Space");
    await page.getByRole("button", { name: "disable" }).evaluate((el: HTMLButtonElement) => el.click());
    await page.waitForTimeout(250); await page.keyboard.up("Space");
    expect(await page.locator("output").textContent()).toBe("0");
    await page.close();
  });
  it("uses the latest callback without restarting an active hold", async () => {
    await page.getByRole("button", { name: "按住" }).focus();
    await page.keyboard.down("Space");
    await page.getByRole("button", { name: "update callback" }).evaluate((el: HTMLButtonElement) => el.click());
    await page.waitForTimeout(250); await page.keyboard.up("Space");
    expect(await page.locator("output").textContent()).toBe("10");
    await page.close();
  });
});
