const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("http://127.0.0.1:8765/");
    await page.waitForFunction(() => document.querySelector("#status").textContent === "就绪");
    assert.equal(await page.locator("#frame").textContent(), "1 / 401");
    assert.ok(await page.locator("#previous").isDisabled());
    await page.click("#next");
    assert.equal(await page.locator("#time").textContent(), "0.04 / 16.00 s");
    await page.click("#previous");
    await page.locator("#speed").selectOption("2");
    await page.clock.install();
    await page.click("#play");
    await page.clock.runFor(1000);
    await page.click("#play");
    const stopped = Number(await page.locator("#timeline").inputValue());
    assert.ok(stopped >= 48 && stopped <= 54);
    await page.clock.runFor(200);
    assert.equal(Number(await page.locator("#timeline").inputValue()), stopped);
    await page.locator("#timeline").fill("200");
    assert.equal(await page.locator("#pos-x").textContent(), "9.80 m");
    const field = () => page.locator("canvas").evaluate((canvas) => canvas.toDataURL());
    const before = await field();
    await page.uncheck("#trail");
    assert.notEqual(await field(), before);
    const withoutTrail = await field();
    await page.uncheck("#grid");
    assert.notEqual(await field(), withoutTrail);
    await page.locator("#timeline").fill("399");
    await page.click("#play");
    await page.clock.runFor(100);
    assert.equal(await page.locator("#play").textContent(), "重播");
    assert.ok(await page.locator("#next").isDisabled());
    await page.click("#play");
    assert.ok(Number(await page.locator("#timeline").inputValue()) < 10);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const scene = await page.locator(".workspace > section").boundingBox();
    const details = await page.locator("aside").boundingBox();
    assert.ok(details.y >= scene.y + scene.height);
    await page.route("**/scene.json", (route) => route.fulfill({ json: { frames: [] } }));
    await page.reload();
    await page.getByText("场景载入失败", { exact: false }).waitFor();
    assert.ok(await page.locator("#play").isDisabled());
    assert.deepEqual(errors, []);
    console.log("通过：逐帧、倍速、暂停、拖动、图层、结束重播、窄屏布局、错误反馈");
  } finally {
    await browser.close();
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
