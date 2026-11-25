// 后端参数侧栏的浏览器回归：草稿隔离、应用后车端火控实际生效、文件读写、开火诊断与窄屏布局。
// 只允许对临时参数文件的服务运行：TEST_TEMP_PROFILE=1，TEST_AIM_PROFILE 指向 --aim-profile 的副本（Windows 路径）。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {setTimeout: delay} = require('node:timers/promises');
const {chromium} = require('playwright-core');

const base = process.env.SIM_URL || 'http://127.0.0.1:8781';
const file = process.env.TEST_AIM_PROFILE;
const endpoint = '/api/observation/';
const degrees = angle => angle * 180 / Math.PI;

async function api(name, payload) {
  const response = await fetch(new URL(endpoint + name, base), payload && {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

async function run() {
  assert.ok(file && process.env.TEST_TEMP_PROFILE === '1', '只允许使用临时配置服务');
  const browser = await chromium.launch({executablePath: process.env.CHROME_PATH});
  try {
    const page = await browser.newPage({viewport: {width: 1280, height: 900}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('potential.source', 'sim'));
    await page.goto(base);
    await page.locator('#aim-apply:enabled').waitFor();
    const profile = () => api('profile/aim');
    const latest = async () => (await api('session')).frames.at(-1);
    const session = (action, options) => api('session', {action, ...options});
    const status = message => page.locator('#aim-profile-status').filter({hasText: message}).waitFor();
    const apply = async () => { await page.click('#aim-apply'); await status('已应用到仿真火控'); };
    const field = name => page.locator(`[name="${name}"]`);
    assert.equal(await page.locator('#aim-groups details').count(), 6);
    assert.equal(await page.textContent('#aim-file-name'), '参数文件 agents/tmp/aim_sim/sim_aim.test.yaml');
    const baseline = (await profile()).current;
    assert.equal(baseline.yaw_offset, 0);

    // 静止目标、手动云台：跑 1 s 让 Tracker 进入 tracking 后暂停，之后每次应用只重算一帧
    await session('reset'); await session('rig-mode', {follow: false});
    await session('mode', {mode: 'auto', translate: false, rotate: false});
    await session('start'); await delay(1000); await session('pause');
    const before = await latest();
    assert.equal(before.state, 'tracking');

    await field('yaw_offset').fill('3');
    await page.locator('#aim-offset summary[data-dirty="1 项待应用"]').waitFor();
    assert.equal((await profile()).current.yaw_offset, 0);
    await apply();
    await page.locator('#aim-offset summary[data-dirty=""]').waitFor();
    const shifted = await latest();
    assert.equal(shifted.state, 'tracking');
    const change = degrees(shifted.aim.command_rad[0] - before.aim.command_rad[0]);
    // 应用时补录的一帧也会更新一次 EKF，允许 0.01° 的估计变化
    assert.ok(Math.abs(change - 3) < 0.01, `偏航指令变化 ${change}°`);

    await field('min_detect_count').fill('50'); await apply();
    assert.equal((await latest()).state, 'detecting');

    await page.click('#aim-import'); await status('已导入车端 sentry.yaml');
    assert.equal(await field('yaw_offset').inputValue(), '-0.7');
    assert.equal(await page.locator('#aim-groups label.dirty').count(), 4);

    await page.click('#aim-reload'); await status('已重新读取参数文件');
    await field('yaw_offset').fill('0'); await field('min_detect_count').fill('5');
    await apply();
    await page.click('#aim-save'); await status('已把当前应用值写入参数文件');
    const saved = await fs.readFile(file, 'utf8');
    assert.match(saved, /^yaw_offset: 0 {2}# 偏航补偿/m);
    assert.match(saved, /^pitch_offset: 0 /m);
    await field('yaw_offset').fill('1.5');
    try {
      await fs.writeFile(file, 'yaw_offset: [\n');
      await page.click('#aim-reload'); await status('YAML 格式有误');
      assert.equal(await field('yaw_offset').inputValue(), '1.5');
      assert.equal((await profile()).current.yaw_offset, 0);
    } finally { await fs.writeFile(file, saved); }

    // 开火诊断：补偿清零后跟随自瞄打静止靶
    await session('rig-mode', {follow: true}); await session('start'); await delay(4000);
    const frame = await latest();
    assert.ok(frame.shots.totals.hits > 10, JSON.stringify(frame.shots.totals));
    await page.locator('#fire-summary').filter({hasText: '命中'}).waitFor();
    await page.locator('#fire-events button').first().waitFor();
    await page.locator('#tracker-state').filter({hasText: '跟踪'}).waitFor();
    await page.locator('#selection-mode').filter({hasText: '直瞄'}).waitFor();
    if (process.env.AIM_DESKTOP) await page.screenshot({path: process.env.AIM_DESKTOP, fullPage: true});
    await page.locator('#fire-events button').first().click();
    assert.equal(await page.textContent('#metric-time'), await page.textContent('#fire-time'));
    await page.click('#return-live');
    await session('rig-mode', {follow: false}); await session('mode', {mode: 'auto', translate: true, rotate: true});

    await page.setViewportSize({width: 390, height: 844});
    await delay(300);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.AIM_MOBILE) await page.screenshot({path: process.env.AIM_MOBILE, fullPage: true});
    await session('pause');
    assert.deepEqual(errors, []);
    console.log(`应用 yaw_offset 0 → 3°：偏航指令变化 ${change.toFixed(3)}°；改确认帧数后 Tracker 重建；`
      + `补偿清零后 4 s 发射 ${frame.shots.totals.fired} 发、命中 ${frame.shots.totals.hits}；文件读写与坏文件回归通过`);
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
