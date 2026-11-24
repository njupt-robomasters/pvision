const assert = require("node:assert/strict");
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
  const { defaults, values } = await (await api("settings")).json();
  try {
    assert.equal((await post("session", { action: "drive", axes: [2, 0, 0] })).status, 400);
    assert.equal((await post("settings", { ...defaults, noise_m: true })).status, 400);
    await action("pause");
    await action("settings", { values: defaults });
    await action("mode", { mode: "manual", translate: true, rotate: true });
    await action("reset");
    const start = await session();
    const initial = start.frames[0];
    assert.ok(initial.detections.length && initial.model.every(Number.isFinite));
    assert.equal(initial.prediction, null);
    await action("start");
    await action("drive", { axes: [1, 0, 1] });
    await waitForFrame((frame) => frame.truth[0] > initial.truth[0] + .15 && frame.metrics.spin_rad_s === defaults.manual_rad_s);
    const stopped = await waitForFrame((frame) => frame.metrics.speed_m_s === 0 && frame.metrics.spin_rad_s === 0);
    assert.ok(stopped.frames.at(-1).time < 1.5);
    const dropped = await waitForFrame((frame) => frame.time >= 3);
    const firstPrior = dropped.frames[1].prediction;
    assert.deepEqual([firstPrior.x_m, firstPrior.y_m, firstPrior.z_m], initial.model.slice(0, 3));
    assert.notDeepEqual([firstPrior.x_m, firstPrior.y_m, firstPrior.z_m], dropped.frames[1].model.slice(0, 3));
    assert.deepEqual([firstPrior.vx_m_s, firstPrior.vy_m_s, firstPrior.spin_rad_s], [0, 0, 0]);
    assert.ok(dropped.frames[75].prediction.spin_rad_s !== undefined);
    assert.equal(dropped.frames[75].updated, false);
    assert.ok(dropped.frames[75].model.every(Number.isFinite));
    await waitForFrame((frame) => frame.time >= 4 && frame.updated);
    await action("pause");
    const paused = await session();
    await delay(180);
    assert.deepEqual((await session()).frames, paused.frames);
    const delta = await (await api(`session?epoch=${paused.epoch}&since=${paused.frames.at(-2).id}`)).json();
    assert.equal(delta.frames.length, 1);

    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(base);
      await page.waitForFunction(() => !document.querySelector('#source').disabled);
      assert.equal(await page.inputValue('#source'), 'live');
      await page.selectOption('#source', 'sim');
      await page.getByText("仿真已暂停").waitFor();
      assert.equal(await page.isVisible('#simulator'), false);
      await page.click('#open-sim');
      const panel = page.locator('#simulator');
      const home = await panel.boundingBox();
      const handle = await page.locator('#move-sim').boundingBox();
      await page.mouse.move(handle.x + 20, handle.y + 12);
      await page.mouse.down(); await page.mouse.move(handle.x - 320, handle.y - 50); await page.mouse.up();
      const moved = await panel.boundingBox();
      assert.ok(moved.x < home.x - 300 && moved.y < home.y - 55);
      await page.locator('#move-sim').press('ArrowLeft');
      const persisted = await panel.boundingBox();
      assert.equal(persisted.x, moved.x - 24);
      await page.reload(); await page.click('#open-sim');
      assert.equal((await panel.boundingBox()).x, persisted.x);
      await page.click('#reset-panel');
      assert.equal((await panel.boundingBox()).x, home.x);
      await page.selectOption('#source', 'sim');
      assert.equal(await page.getByRole("link", { name: "场地回放" }).count(), 0);
      await page.click("#reset");
      await page.waitForFunction(() => document.getElementById("time").value === "0.00 / 0.00 s");
      assert.notEqual((await session()).epoch, start.epoch);
      assert.deepEqual((await session()).frames[0], initial);
      await page.click("#start");
      await page.getByText("实时仿真 · 25 Hz").waitFor();
      await page.keyboard.down("KeyW");
      await page.keyboard.down("KeyQ");
      await page.locator("#motion").filter({ hasText: /1\.80 m\/s · 2\.09 rad\/s/ }).waitFor();
      await page.keyboard.up("KeyQ");
      await page.keyboard.up("KeyW");
      await page.locator("#motion").filter({ hasText: /0\.00 m\/s · 0\.0/ }).waitFor();
      await page.locator("#pad").scrollIntoViewIfNeeded();
      const pad = await page.locator("#pad").boundingBox();
      await page.mouse.move(pad.x + pad.width / 2, pad.y + pad.height / 4);
      await page.mouse.down();
      await page.locator("#motion").filter({ hasText: /1\.2\d m\/s · 0\.0/ }).waitFor();
      await page.mouse.up();
      await page.locator("#motion").filter({ hasText: /0\.00 m\/s · 0\.0/ }).waitFor();
      await page.locator('[name="manual_m_s"]').fill('0.75');
      await page.click('#apply');
      await page.getByText('已应用 · 未保存', {exact: true}).waitFor();
      await page.keyboard.down('KeyW');
      await page.locator('#motion').filter({ hasText: /0\.75 m\/s/ }).waitFor();
      await page.keyboard.up('KeyW');
      await page.locator("#mode").selectOption("auto");
      await page.locator("#motion").filter({ hasText: /1\.31 rad\/s/ }).waitFor();
      await page.locator("#translate").uncheck();
      await page.locator("#motion").filter({ hasText: /0\.00 m\/s · 1\.31/ }).waitFor();
      await page.locator("#translate").check();
      await page.locator("#rotate").uncheck();
      await waitForFrame((frame) => frame.metrics.speed_m_s > .1 && frame.metrics.spin_rad_s === 0);
      await page.locator('[name="travel_m_s"]').fill('0.8');
      await page.locator('[name="travel_m"]').fill('0.25');
      await page.click('#apply');
      await page.locator('#motion').filter({hasText: /0\.80 m\/s/}).waitFor();
      await page.click('#close-sim');
      const beginId = (await session()).frames.at(-1).id;
      await waitForFrame(frame => frame.id >= beginId + 40);
      const movement = (await session()).frames.filter(frame => frame.id > beginId);
      const steps = movement.slice(1).map((frame, index) => frame.truth[1] - movement[index].truth[1]);
      assert.ok(steps.some(step => step > .02) && steps.some(step => step < -.02));
      assert.ok(movement.every(frame => frame.truth[0] === movement[0].truth[0]));
      await page.locator("#timeline").fill("0");
      await page.getByText("回看中 · 仿真仍在运行").waitFor();
      const before = (await session()).frames.at(-1).id;
      await delay(200);
      assert.ok((await session()).frames.at(-1).id > before);
      assert.match(await page.locator("#time").textContent(), /^0\.00 \/ /);
      await page.locator("#metric").selectOption("y_m");
      assert.equal(await page.locator("#metric-value").textContent(), '当前时刻无预测值');
      await page.locator('#timeline').fill('1');
      assert.match(await page.locator('#metric-value').textContent(), / m · 0.04 s/);
      await page.click('#open-sim');
      const image = (id) => page.locator(id).evaluate((element) => element.toDataURL());
      const arenaBefore = await image("#arena");
      const cameraBefore = await image("#camera");
      await page.click('#orbit-focus');
      assert.notEqual(await image('#arena'), arenaBefore);
      await page.click('#orbit-reset');
      await page.getByRole("button", { name: "视角右转" }).click();
      assert.notEqual(await image("#arena"), arenaBefore);
      assert.equal(await image("#camera"), cameraBefore);
      await page.click("#orbit-reset");
      assert.equal(await image("#arena"), arenaBefore);
      await page.click('#close-sim');
      await page.click("#return-live");
      await page.getByText("实时仿真 · 25 Hz").waitFor();
      await page.locator("#chart").click({ position: { x: 10, y: 50 } });
      await page.getByText("回看中 · 仿真仍在运行").waitFor();
      assert.match(await page.locator("#time").textContent(), /^0\.00 \/ /);
      await page.click("#return-live");

      await page.click('#open-sim');
      await page.locator("#controls summary").click();
      await page.locator('[name="heading_noise_rad"]').fill('0.12');
      await page.locator('[name="dropout_start_s"]').fill('0.8');
      await page.locator('[name="dropout_s"]').fill("0");
      await page.click("#save");
      await page.getByText("已保存", { exact: true }).waitFor();
      await page.reload();
      await page.waitForFunction(() => !document.querySelector('#source').disabled);
      await page.selectOption('#source', 'sim');
      await page.getByText("实时仿真 · 25 Hz").waitFor();
      assert.equal(await page.locator('[name="dropout_s"]').inputValue(), "0");
      const saved = await (await api('settings')).json();
      assert.equal(saved.values.heading_noise_rad, 0.12); assert.equal(saved.values.dropout_start_s, 0.8);
      assert.equal(await page.locator('[name="travel_m_s"]').inputValue(), "0.8");
      if (process.env.SIM_SCREENSHOT) await page.screenshot({ path: process.env.SIM_SCREENSHOT, fullPage: true });
      await page.click('#open-sim');
      if (process.env.SIM_PANEL_SCREENSHOT) await page.screenshot({ path: process.env.SIM_PANEL_SCREENSHOT });
      await page.selectOption('#source', 'live');
      assert.equal(await page.isVisible('#simulator'), true);
      assert.equal(await page.isVisible('#camera-empty'), true);
      assert.equal(await page.isVisible('#arena'), true);
      await page.locator('#move-sim').press('ArrowLeft');
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const mobile = await panel.boundingBox();
      assert.ok(mobile.x >= 0 && mobile.x + mobile.width <= 390 && mobile.y + mobile.height <= 844);
      const touch = await page.context().newCDPSession(page);
      const grip = await page.locator('#move-sim').boundingBox();
      const point = { x: grip.x + 40, y: grip.y + 12 };
      await touch.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
      await touch.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: point.x, y: point.y + 65}]});
      await touch.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      assert.ok((await panel.boundingBox()).y > mobile.y + 40);
      if (process.env.SIM_MOBILE_SCREENSHOT) await page.screenshot({ path: process.env.SIM_MOBILE_SCREENSHOT });
      await page.click('#close-sim');
      await page.locator("#source").selectOption("live");
      await page.locator("#status").filter({ hasText: /正在等待 UDP 遥测|超过 1 s 未收到遥测/ }).waitFor();
      sendTelemetry({ armor_num: 2, armor_x: 5, armor_y: 1, armor_z: .5, spin_rpm: 12, state: "tracking", cmd_shoot: true });
      await page.getByText("正在接收 UDP 遥测").waitFor();
      assert.match(await page.locator("#telemetry").textContent(), /5\.00 \/ 1\.00 \/ 0\.50 m · 估计转速 1\.26 rad\/s/);
      const plain = (await (await api('telemetry')).json()).frames.at(-1);
      assert.equal(plain.cmd_shoot, undefined); assert.equal(plain.prediction, null);
      await page.getByText('遥测未提供该分量的预测值').waitFor();
      await page.selectOption('#metric', 'spin_rad_s');
      assert.equal(await page.locator('#metric-value').textContent(), '当前时刻无预测值');
      sendTelemetry({armor_num: 2, prediction: {y_m: -0.375, vx_m_s: -3, vy_m_s: 4, spin_rad_s: -1.2}, x: 1, y: 0, z: .3, a: 90, r: .25, l: .04, h: .03});
      await page.locator('#metric-value').filter({hasText: /-1\.200 rad\/s/}).waitFor();
      assert.equal(await page.locator('#heading').textContent(), '1.571');
      await page.selectOption('#metric', 'planar_m_s');
      assert.match(await page.locator('#metric-value').textContent(), /5\.000 m\/s/);
      await page.selectOption('#metric', 'y_m');
      await page.locator('#metric-value').filter({hasText: /-0\.375 m/}).waitFor();
      assert.equal(await page.isVisible('#diagnostics'), true);
      await page.locator('#timeline').fill(String(plain.id));
      assert.equal(await page.locator('#metric-value').textContent(), '当前时刻无预测值');
      await page.click('#return-live');
      await page.locator("#status").filter({ hasText: "超过 1 s 未收到遥测" }).waitFor();
      assert.equal(await page.locator('#center').textContent(), '—');
      assert.deepEqual(errors, []);
      console.log('通过鼠标/触屏拖动、键盘归位与位置重载、SI 预测与估计分离、配置保存、双源回看及 UDP 断流检查');
    } finally {
      await browser.close();
    }
  } finally {
    await action("pause");
    await action("settings", { values });
    await post("settings", values);
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
