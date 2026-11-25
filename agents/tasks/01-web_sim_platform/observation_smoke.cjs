const assert = require("node:assert/strict");
const { createHash } = require('node:crypto');
const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright-core");

const base = process.env.SIM_URL || "http://127.0.0.1:8767";
const telemetryPort = process.env.TELEMETRY_PORT || "19870";
const api = (endpoint, options) => fetch(new URL(`/api/observation/${endpoint}`, base), options);
const post = (endpoint, values) => api(endpoint, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(values),
});
const action = async (action, args) => assert.equal((await post("session", { action, ...args })).status, 200);
const session = async () => (await api("session")).json();

function sendTelemetry(packet) {
  const source = "import socket,sys; socket.socket(socket.AF_INET,socket.SOCK_DGRAM).sendto(sys.argv[2].encode(), ('127.0.0.1',int(sys.argv[1])))";
  const args = ["-c", source, telemetryPort, JSON.stringify(packet)];
  if (process.platform === "win32") execFileSync("wsl", ["-d", process.env.WSL_DISTRO || "Ubuntu", "--", "python3", ...args]);
  else execFileSync("python3", args);
}

async function waitForFrame(predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const state = await session();
    if (predicate(state.frames.at(-1))) return state;
    await delay(80);
  }
  throw Error("仿真帧等待超时");
}

async function run() {
  assert.equal((await fetch(new URL("/scene.json", base))).status, 404);
  const { defaults } = await (await api("settings")).json();
  assert.equal(defaults.source_hz, 249.1);
  const values = (await session()).settings;
  try {
    assert.equal((await post("session", { action: "drive", axes: [2, 0, 0] })).status, 400);
    assert.equal((await post("settings", defaults)).status, 405);
    assert.equal((await post("session", {action: "settings", values: {...defaults, corner_noise_px: true}})).status, 400);
    await action("pause");
    await action('rig-mode', {follow: false});
    await action("settings", { values: defaults });
    await action("mode", { mode: "manual", translate: true, rotate: true });
    await action("reset");
    const start = await session();
    const initial = start.frames[0];
    assert.ok(initial.detections.length);
    assert.equal(start.observer, true);
    assert.ok(initial.model.every(Number.isFinite));
    assert.ok(Math.abs(initial.model[0] - initial.truth[0]) < 0.01);
    assert.ok(Math.abs(initial.model[1] - initial.truth[1]) < 0.01);
    assert.equal(initial.prediction, null);
    await action("start");
    await action("drive", { axes: [1, 0, 1] });
    await waitForFrame((frame) => frame.truth[0] > initial.truth[0] + .15 && frame.metrics.spin_rad_s === defaults.manual_rad_s);
    const stopped = await waitForFrame((frame) => frame.metrics.speed_m_s === 0 && frame.metrics.spin_rad_s === 0);
    assert.ok(stopped.frames.at(-1).time < 1.5);
    const continuous = await waitForFrame(frame => frame.time >= 4);
    assert.ok(continuous.frames.filter(frame => frame.time >= 3 && frame.time < 4).every(frame => frame.armor_num > 0));
    const firstPrior = continuous.frames[1].prediction;
    assert.deepEqual([firstPrior.x_m, firstPrior.y_m, firstPrior.z_m], initial.model.slice(0, 3));
    assert.notDeepEqual([firstPrior.x_m, firstPrior.y_m, firstPrior.z_m], continuous.frames[1].model.slice(0, 3));
    assert.deepEqual([firstPrior.vx_m_s, firstPrior.vy_m_s, firstPrior.spin_rad_s], [0, 0, 0]);
    assert.ok(continuous.frames.some(frame => frame.updated));
    await action("pause");
    const paused = await session();
    await delay(180);
    assert.deepEqual((await session()).frames, paused.frames);
    const delta = await (await api(`session?epoch=${paused.epoch}&since=${paused.frames.at(-2).id}`)).json();
    assert.equal(delta.frames.length, 1);

    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    try {
      const preferencesKey = 'potential.observation.view.v1';
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, storageState: {
        cookies: [], origins: [{origin: new URL(base).origin, localStorage: [
          {name: preferencesKey, value: JSON.stringify({window: '15', labels: false})},
        ]}],
      } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(base);
      await page.waitForFunction(() => !document.querySelector('#source').disabled);
      assert.equal(await page.inputValue('#source'), 'live');
      assert.equal(await page.inputValue('#view-window'), String((await (await api('profile/live')).json()).saved.window_s));
      assert.equal(await page.locator('#show-labels').count(), 0);
      assert.equal(await page.locator('#observer-noise, .model-parameters').count(), 0);
      await page.evaluate(() => {
        const context = document.querySelector('#camera').getContext('2d');
        const fillText = context.fillText.bind(context);
        window.drawnPlateLabels = new Set();
        context.fillText = (text, ...args) => {
          if (/^A\d+$/.test(text)) window.drawnPlateLabels.add(text);
          return fillText(text, ...args);
        };
      });
      await page.selectOption('#source', 'sim');
      assert.equal(await page.inputValue('#view-window'), '15');
      await page.getByText("仿真已暂停").waitFor();
      assert.equal(await page.textContent('#model-state'), '装甲角点 · C++ EKF');
      const expectedLabels = paused.frames.at(-1).detections.map(({id}) => `A${id + 1}`).sort();
      assert.ok(expectedLabels.length);
      assert.deepEqual(await page.evaluate(() => [...window.drawnPlateLabels].sort()), expectedLabels);
      assert.equal(await page.isVisible('#simulator'), false);
      const showSim = () => page.click('#tab-sim');
      const showOverview = () => page.click('#tab-aim');
      assert.equal(await page.locator('#aim form').count(), 0);
      await showSim();
      await page.click("#reset");
      await showOverview();
      await page.waitForFunction(() => document.getElementById("time").value === "0.00 / 0.00 s");
      assert.notEqual((await session()).epoch, start.epoch);
      assert.deepEqual((await session()).frames[0], initial);
      await showSim(); await page.click("#start");
      await page.getByText("运行中", {exact: true}).waitFor();
      assert.equal(await page.locator('.sim-bar').getAttribute('data-running'), 'true');
      assert.equal(await page.locator('#start').getAttribute('aria-pressed'), 'true');
      await page.mouse.move(20, 20);
      assert.equal(await page.locator('#start').evaluate(button => getComputedStyle(button).backgroundColor), 'rgb(182, 75, 62)');
      await page.keyboard.down("KeyW");
      await page.keyboard.down("KeyQ");
      await page.locator("#motion").filter({ hasText: /2\.00 m\/s · 3\.00 rad\/s/ }).waitFor();
      await page.keyboard.up("KeyQ");
      await page.keyboard.up("KeyW");
      await page.locator("#motion").filter({ hasText: /0\.00 m\/s · 0\.0/ }).waitFor();
      await page.locator("#pad").scrollIntoViewIfNeeded();
      const pad = await page.locator("#pad").boundingBox();
      await page.mouse.move(pad.x + pad.width / 2, pad.y + pad.height / 4);
      await page.mouse.down();
      await page.locator("#motion").filter({ hasText: /1\.4\d m\/s · 0\.0/ }).waitFor();
      await page.mouse.up();
      await page.locator("#motion").filter({ hasText: /0\.00 m\/s · 0\.0/ }).waitFor();
      const speed = page.locator('[name="manual_m_s"]');
      const applyGroup = async id => {
        await page.click(`#${id} [type="submit"]`);
        await page.locator(`#${id} output[role="status"]`).filter({hasText: '已应用到当前会话'}).waitFor();
      };
      assert.equal(await page.locator('#manual input[name], #manual button[type="submit"], #auto button[type="submit"]').count(), 2);
      const waitSetting = (name, value) => page.waitForFunction(async ([key, target]) =>
        (await (await fetch('/api/observation/settings')).json()).current[key] === target, [name, value]);
      await page.fill('[name="manual_rad_s"]', '4');
      await waitSetting('manual_rad_s', 4);
      await page.locator('#pad').click();
      await page.keyboard.down('KeyQ'); await page.locator('#motion').filter({hasText: '4.00 rad/s'}).waitFor(); await page.keyboard.up('KeyQ');
      await speed.press('ArrowUp'); assert.equal(await speed.inputValue(), '2.1');
      await speed.press('ArrowDown'); assert.equal(await speed.inputValue(), '2');
      await speed.hover(); await page.mouse.wheel(0, -100);
      await page.waitForFunction(() => document.querySelector('[name="manual_m_s"]').value === '2.1');
      assert.equal(await speed.getAttribute('max'), null);
      await speed.fill('0.75');
      await waitSetting('manual_m_s', .75);
      await page.locator('#pad').click();
      await page.keyboard.down('KeyW');
      await page.locator('#motion').filter({ hasText: /0\.75 m\/s/ }).waitFor();
      await page.keyboard.up('KeyW');
      await speed.fill('1.25');
      await page.click('[data-mode="auto"]');
      await page.locator('[data-mode="auto"][aria-pressed="true"]').waitFor();
      assert.equal(await page.isVisible('#manual'), false);
      await page.locator("#motion").filter({ hasText: /3\.00 rad\/s/ }).waitFor();
      await page.locator("#translate").uncheck();
      await page.locator("#motion").filter({ hasText: /0\.00 m\/s · 3\.00/ }).waitFor();
      await page.locator("#translate").check();
      await page.locator("#rotate").uncheck();
      await waitForFrame((frame) => frame.metrics.speed_m_s > .1 && frame.metrics.spin_rad_s === 0);
      await page.locator('[name="travel_m_s"]').fill('0.8');
      await page.locator('[name="travel_m"]').fill('0.25');
      await waitSetting('travel_m', .25);
      assert.equal((await session()).settings.manual_m_s, 1.25);
      await page.locator('[name="travel_m"]').click();
      await page.locator('[name="travel_m"]').fill('9');
      await page.locator('[name="travel_m"]').press('Tab');
      await page.waitForFunction(() => document.querySelector('[name="travel_m"]').value === '0.25');
      await page.locator('#motion').filter({hasText: /0\.80 m\/s/}).waitFor();
      await showOverview();
      const beginId = (await session()).frames.at(-1).id;
      await waitForFrame(frame => frame.id >= beginId + 340);
      const movement = (await session()).frames.filter(frame => frame.id > beginId);
      const steps = movement.slice(1).map((frame, index) => frame.truth[1] - movement[index].truth[1]);
      assert.ok(steps.some(step => step > 0) && steps.some(step => step < 0));
      assert.ok(movement.every(frame => frame.truth[0] === movement[0].truth[0]));
      await page.locator("#timeline").fill("0");
      await page.getByText("回看中 · 仿真仍在运行").waitFor();
      const before = (await session()).frames.at(-1).id;
      await delay(200);
      assert.ok((await session()).frames.at(-1).id > before);
      assert.match(await page.locator("#time").textContent(), /^0\.00 \/ /);
      await page.click('#metric [data-key="y_m"]');
      assert.equal(await page.locator('#metric-value span').count(), 2);
      assert.match(await page.textContent('#metric-value'), /左向位置 —/);
      await showOverview();
      await page.locator('#timeline').press('ArrowRight');
      const image = async id => createHash('sha256').update(await page.locator(id).evaluate(element => element.toDataURL())).digest('hex');
      const cameraBefore = await image("#camera");
      assert.match(await page.locator('#metric-value').textContent(), /-?\d+\.\d+ m/);
      await showSim(); await page.click('#start');
      await page.getByText('已暂停', {exact: true}).waitFor();
      const arenaBefore = await image("#arena");
      await page.click('#orbit-focus');
      assert.notEqual(await image('#arena'), arenaBefore);
      await page.click('#orbit-reset');
      assert.equal(await page.locator('#orbit-left, #orbit-right').count(), 0);
      const arena = await page.locator('#arena').boundingBox();
      await page.mouse.move(arena.x + 100, arena.y + 70);
      await page.mouse.down(); await page.mouse.move(arena.x + 125, arena.y + 70); await page.mouse.up();
      assert.notEqual(await image("#arena"), arenaBefore);
      assert.equal(await image("#camera"), cameraBefore, '旋转场地视角后，相机的回看画面保持不变');
      await page.click("#orbit-reset");
      assert.equal(await image("#arena"), arenaBefore, '场地视角复位后恢复相同的暂停画面');
      await page.click('#start'); await showOverview();
      await page.click("#return-live");
      await page.getByText(`实时仿真 · ${defaults.source_hz} Hz`).waitFor();
      await page.locator("#chart").click({ position: { x: 10, y: 50 } }); await showOverview();
      await page.getByText("回看中 · 仿真仍在运行").waitFor();
      assert.match(await page.locator("#time").textContent(), /^0\.00 \/ /);
      await page.click("#return-live");

      await showSim();
      await page.click('#camera-settings summary');
      assert.equal(await page.locator('[name="dropout_start_s"], [name="dropout_s"], [name="heading_noise_rad"]').count(), 0);
      await page.locator('[name="corner_noise_px"]').fill('2.5');
      const rate = page.locator('[name="source_hz"]');
      assert.equal(await rate.getAttribute('max'), null);
      await rate.fill('240');
      await page.locator('#installation summary').click();
      assert.equal(await page.locator('[name="mount_state"]').count(), 0);
      const length = page.locator('[name="body_length_m"]');
      assert.equal(await length.getAttribute('max'), '0.8');
      await length.fill('0.72');
      const layout = await image('#mount-plan');
      await page.locator('[name="offset_x_m"]').fill('0.045');
      assert.notEqual(await image('#mount-plan'), layout);
      const beforeHeight = await image('#mount-plan');
      await page.locator('[name="edge_y_m"]').fill('0.39');
      assert.notEqual(await image('#mount-plan'), beforeHeight);
      await page.click('#mount [type="submit"]');
      await page.locator('#mount output').filter({hasText: 'S124'}).waitFor();
      await page.locator('[name="edge_y_m"]').fill('0.30');
      await applyGroup('mount');
      assert.equal((await session()).settings.corner_noise_px, 0);
      await applyGroup('settings');
      await page.selectOption('#team-color', 'blue');
      await waitForFrame(frame => frame.team_color === 'blue');
      await showOverview();
      await page.locator('#model-color').filter({hasText: '蓝方'}).waitFor();
      const changed = (await session()).frames;
      const newer = changed.filter(frame => frame.team_color === 'blue');
      assert.ok(changed.some(frame => frame.team_color === 'red') && newer[0].source_hz === 240);
      const shape = newer[0].truth.slice(4);
      const expectedShape = [.26, -.02, .07, .045, 0, .72, .58, .23];
      assert.equal(shape.length, expectedShape.length);
      shape.forEach((value, index) => assert.ok(Math.abs(value - expectedShape[index]) < 1e-9));
      await page.locator('#timeline').evaluate((input, time) => {
        input.value = String(time);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, changed.filter(frame => frame.team_color === 'red').at(-1).time);
      await page.locator('#model-color').filter({hasText: '红方'}).waitFor();
      assert.match(await page.locator('#telemetry').textContent(), /240 Hz/);
      await page.locator('#timeline').press('ArrowRight');
      await page.locator('#model-color').filter({hasText: '蓝方'}).waitFor();
      assert.match(await page.locator('#telemetry').textContent(), /240 Hz/);
      await page.click('#return-live');
      await page.selectOption('#view-window', '5');
      await page.reload();
      await page.waitForFunction(() => !document.querySelector('#source').disabled);
      await page.getByText("实时仿真 · 240 Hz").waitFor();
      assert.equal(await page.locator('[name="corner_noise_px"]').inputValue(), '2.5');
      const current = (await session()).settings;
      assert.equal(current.corner_noise_px, 2.5); assert.equal(Object.hasOwn(current, 'dropout_start_s'), false);
      assert.equal(current.team_color, 'blue'); assert.equal(current.offset_x_m, .045);
      assert.equal(Object.hasOwn(current, 'mount_state'), false); assert.equal(current.body_length_m, .72);
      assert.deepEqual((await (await api('settings')).json()).defaults, defaults);
      assert.equal(await page.inputValue('#view-window'), '5');
      assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), preferencesKey), {window: '5'});
      const blue = (await session()).frames.filter(frame => frame.team_color === 'blue');
      assert.ok(blue.slice(1).some((frame, index) => Math.abs(frame.time - blue[index].time - 1/240) < 1e-8));
      assert.equal(await page.locator('[name="travel_m_s"]').inputValue(), "0.8");
      if (process.env.SIM_SCREENSHOT) await page.screenshot({ path: process.env.SIM_SCREENSHOT, fullPage: true });
      await showSim();
      if (process.env.SIM_PANEL_SCREENSHOT) await page.screenshot({ path: process.env.SIM_PANEL_SCREENSHOT });
      assert.equal(await page.isVisible('#simulator'), true);
      assert.equal(await page.isVisible('#arena'), true);
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.SIM_MOBILE_SCREENSHOT) await page.screenshot({ path: process.env.SIM_MOBILE_SCREENSHOT });
      await showOverview();
      await page.locator("#source").selectOption("live");
      await page.locator('#camera-empty').waitFor({state: 'visible'});
      await page.locator("#status").filter({ hasText: /正在等待 UDP 遥测|超过 1 s 未收到遥测/ }).waitFor();
      await page.locator('#backend-title + details summary').click();
      sendTelemetry({ armor_num: 2, armor_x: 5, armor_y: 1, armor_z: .5, spin_rpm: 12, state: "tracking", select_mode: 'spin', cmd_shoot: true });
      await page.getByText("正在接收 UDP 遥测").waitFor();
      assert.match(await page.locator("#telemetry").textContent(), /5\.00 \/ 1\.00 \/ 0\.50 m · 估计转速 1\.26 rad\/s/);
      const plain = (await (await api('telemetry')).json()).frames.at(-1);
      assert.equal(plain.cmd_shoot, undefined); assert.equal(plain.prediction, null);
      assert.equal(await page.textContent('#selection-mode'), '旋转');
      assert.equal(await page.locator('#model-color').textContent(), '未上报');
      await page.getByText('遥测未提供所选预测值').waitFor();
      await page.click('#metric [data-key="spin_rad_s"]');
      assert.match(await page.locator('#metric-value').textContent(), /转速 —/);
      sendTelemetry({armor_num: 2, is_detect: true, cmd_yaw_deg: 10, cmd_pitch_deg: -3, imu_yaw: 7,
        prediction: {y_m: -0.375, vx_m_s: -3, vy_m_s: 4, spin_rad_s: -1.2}, x: 1, y: 0, z: .3, a: 90, r: .25, l: .04, h: .03});
      await page.locator('#metric-value').filter({hasText: /-1\.200 rad\/s/}).waitFor();
      assert.equal(await page.textContent('#selection-mode'), '未上报');
      const readings = await page.textContent('#rig-readings');
      for (const value of ['偏航设定 10.00°', '偏航反馈 7.00°', '俯仰设定 -3.00°', '俯仰反馈 无数据']) assert.ok(readings.includes(value));
      await showOverview();
      assert.equal(await page.locator('#heading').textContent(), '1.571');
      await page.click('#metric [data-key="planar_m_s"]');
      assert.match(await page.locator('#metric-value').textContent(), /5\.000 m\/s/);
      await page.click('#metric [data-key="y_m"]');
      await page.locator('#metric-value').filter({hasText: /-0\.375 m/}).waitFor();
      assert.equal(await page.isVisible('#diagnostics'), true);
      await page.locator('#timeline').fill(String(plain.time));
      assert.match(await page.locator('#metric-value').textContent(), /转速 —/);
      assert.equal(await page.textContent('#selection-mode'), '旋转');
      await page.click('#return-live'); await showOverview();
      await page.locator("#status").filter({ hasText: "超过 1 s 未收到遥测" }).waitFor();
      assert.equal(await page.locator('#center').textContent(), '—');
      if (process.env.TEST_TEMP_PROFILE === '1') {
        await page.locator('#live-profile summary').click();
        await page.fill('#plotter-host', '999.0.0.1'); await page.click('#live-save');
        await page.locator('#live-save-status').filter({hasText: 'IPv4'}).waitFor();
        await page.fill('#plotter-host', '127.0.0.1'); await page.fill('#plotter-port', '19883'); await page.click('#live-save');
        await page.getByText('已保存观测配置').waitFor();
        await page.reload(); await page.locator('#live-profile summary').click();
        assert.equal(await page.inputValue('#plotter-host'), '127.0.0.1');
        assert.equal(await page.inputValue('#plotter-port'), '19883');
      }
      assert.deepEqual(errors, []);
      console.log('通过装甲角点 EKF、会话参数、双源回看、桌面/手机布局和 UDP 断流检查');
    } finally {
      await browser.close();
    }
  } finally {
    await action("pause");
    await action("settings", { values });
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
