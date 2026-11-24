const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

async function run() {
  const base = process.env.SIM_URL || "http://127.0.0.1:8766";
  const schema = await (await fetch(`${base}/api/parameters`)).json();
  const params = new URLSearchParams(Object.entries(schema).map(([name, spec]) => [name, spec[2]]));
  const result = async () => (await fetch(`${base}/api/response?${params}`)).json();
  const first = await result();
  assert.deepEqual(await result(), first);
  assert.equal(first.frames.length, 251);
  assert.deepEqual(first.frames[25].slice(0, 4), [40, -18, 0, 0]);
  const end = first.frames.at(-1);
  assert.ok(Math.abs(end[2] - 40) < 0.01 && Math.abs(end[3] + 18) < 0.01);
  assert.ok(end[10] > 0);
  const peak = (frames) => Math.max(...frames.map((row) => row[2]));
  params.set("yaw_damping", "1");
  const damped = await result();
  assert.ok(peak(first.frames) > 44 && peak(damped.frames) < 40.01);
  assert.deepEqual(first.frames.map((row) => row[3]), damped.frames.map((row) => row[3]));
  params.set("yaw_damping", "NaN");
  assert.equal((await fetch(`${base}/api/response?${params}`)).status, 400);
  console.log(`40° 阶跃峰值 ${peak(first.frames).toFixed(2)}° / ${peak(damped.frames).toFixed(2)}°`);

  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(base);
    await page.getByRole("link", { name: "云台响应" }).click();
    await page.getByText("251 帧 · 仿真完成").waitFor();
    await page.locator("#timeline").fill("75");
    assert.equal(await page.locator("#time").textContent(), "1.50 s");
    const image = () => page.locator("#rig").evaluate((canvas) => canvas.toDataURL());
    const original = await image();
    await page.locator("#view").selectOption("90");
    assert.notEqual(await image(), original);
    await page.locator('[name="yaw_deg"]').fill("-15");
    await page.click("#run");
    await page.getByText("251 帧 · 仿真完成").waitFor();
    await page.locator("#timeline").fill("250");
    assert.equal(await page.locator("#pose").textContent(), "yaw -15.0° · pitch -18.0°");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    console.log("通过后端回归、重新计算、视角、回放及窄屏检查");
  } finally {
    await browser.close();
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
