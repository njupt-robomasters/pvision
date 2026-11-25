const assert = require("node:assert/strict");
const {execFileSync} = require('node:child_process');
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
    await page.goto(`${base}/?source=sim`);
    assert.equal(await page.getByRole('link', {name: '云台响应'}).count(), 0);
    await page.click('#open-sim');
    const panel = page.locator('#simulator');
    const initial = await panel.boundingBox();
    await page.locator('#resize-sim').press('ArrowLeft');
    assert.equal((await panel.boundingBox()).width, initial.width - 24);
    await page.locator('#resize-sim').press('ArrowUp');
    assert.ok((await panel.boundingBox()).height < initial.height);
    await page.click('#reset-panel');
    if (await page.locator('#start').getAttribute('aria-pressed') === 'true') await page.click('#start');
    await page.click('#reset');
    await page.fill('[name="yaw"]', '25'); await page.fill('[name="pitch"]', '-12');
    await page.click('#send-rig');
    await page.locator('#rig-status').filter({hasText: '设定值已接收'}).waitFor();
    await page.click('#start');
    await page.locator('nav').getByRole('link', {name: '响应曲线'}).click();
    await page.locator('#readings').filter({hasText: /测试指令\s+0.4363 rad/}).waitFor();
    await page.locator('#readings').filter({hasText: /仿真姿态\s+0\.[1-9]/}).waitFor();
    await page.click('#axis [data-key="pitch"]');
    await page.locator('#readings').filter({hasText: /测试指令\s+-0.2094 rad/}).waitFor();
    await page.locator('#imu').filter({hasText: 'q (w, x, y, z)'}).waitFor();
    if (process.env.RIG_SCREENSHOT) await page.screenshot({path: process.env.RIG_SCREENSHOT});
    await page.getByRole('button', {name: 'IMU 观测'}).click();
    assert.doesNotMatch(await page.textContent('#readings'), /IMU 观测/);
    await page.locator('#timeline').fill('0');
    await page.getByRole('button', {name: '回到实时'}).click();
    await page.getByRole('link', {name: '设置', exact: true}).click();
    await page.locator('#save').waitFor();
    if (process.env.TEST_TEMP_PROFILE === '1') {
      await page.fill('[name="rig_delay_s"]', '.22'); await page.click('#save');
      await page.getByText('已应用并保存 · 服务重启后自动加载').waitFor();
      await page.reload(); await page.locator('#save').waitFor();
      assert.equal(Number(await page.inputValue('[name="rig_delay_s"]')), .22);
    }
    const writes = [];
    page.on('request', request => { if (request.method() !== 'GET') writes.push(request.url()); });
    await page.selectOption('#source', 'live'); await page.locator('#live-note').waitFor();
    assert.equal(await page.isVisible('#save'), false);
    await page.getByRole('link', {name: '响应曲线'}).click();
    await page.locator('#status').filter({hasText: '实车只读'}).waitFor();
    assert.equal(await page.locator('#legend button').count(), 1);
    const port = process.env.TELEMETRY_PORT || '19870';
    const sender = "import socket,sys; socket.socket(socket.AF_INET,socket.SOCK_DGRAM).sendto(sys.argv[2].encode(), ('127.0.0.1',int(sys.argv[1])))";
    const args = ['-c', sender, port, JSON.stringify({imu_yaw: 30, imu_pitch: -12})];
    if (process.platform === 'win32') execFileSync('wsl', ['-d', process.env.WSL_DISTRO || 'Ubuntu', '--', 'python3', ...args]);
    else execFileSync('python3', args);
    await page.locator('#readings').filter({hasText: /IMU 观测\s+0\.5236 rad/}).waitFor();
    await page.setViewportSize({width: 390, height: 844});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('link', {name: '观测台', exact: true}).click();
    await page.waitForFunction(() => document.querySelector('#source').value === 'live');
    assert.equal(await page.isDisabled('#open-sim'), true);
    assert.deepEqual(writes, []);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    console.log('通过独立手动云台、四元数与曲线、浮窗缩放、双源切换和窄屏检查');
  } finally {
    await browser.close();
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
