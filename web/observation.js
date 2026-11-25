import { drawArena, drawCamera, drawModel } from './observation_scene.js';
import { channels, channelValue, chartSample, drawChart, nearestSample } from './observation_chart.js';
import { movablePanel } from './observation_panel.js';
import { createDrive } from './observation_drive.js';
import { readSettings, setupSettings, setSettings } from './observation_settings.js';
import { request, post, picker, selectSource, reflectSource } from './workbench.js';

const get = (id) => document.getElementById(id);
const form = get('settings');
const HOME = { azimuth: -.85, elevation: .48, zoom: 1, follow: true };
const view = { ...HOME };
const stores = { sim: { frames: [] }, live: { frames: [] } };
const sim = stores.sim, live = stores.live;
let cameraFrame, cameraSize;
const liveStatus = { disabled: '服务未启用 UDP 接收', waiting: '正在等待 UDP 遥测', stale: '超过 1 s 未收到遥测', live: '正在接收 UDP 遥测' };
let selected = null, ready = false, busy = false, defaults, pointer, polling, lastCommand = '0,0,0', lastDrive = 0;
const source = () => get('source').value;
const active = () => stores[source()];
const panelOpen = () => !get('simulator').hidden;
const canDrive = () => source() === 'sim' && panelOpen() && !document.hidden && sim.running && sim.mode === 'manual' && !busy && selected === null;
const turns = [...document.querySelectorAll('[data-turn]')];
const drive = createDrive(get('pad'), get('knob'), turns, canDrive);
const placePanel = movablePanel(get('simulator'), get('move-sim'), get('reset-panel'));
let metric = 'x_m';
picker(get('metric'), Object.entries(channels).map(([key, channel]) => [key, `${channel.label} (${channel.unit})`]), metric, key => { metric = key; display(); });
const viewKey = 'potential.observation.view.v1';
try {
  const saved = JSON.parse(localStorage.getItem(viewKey));
  if (['5', '15', '30'].includes(saved?.window)) get('view-window').value = saved.window;
} catch {}
function visibleFrames() {
  const frames = active().frames;
  const start = (frames.at(-1)?.time ?? 0) - Number(get('view-window').value);
  const index = frames.findIndex(frame => frame.time >= start - 1e-8);
  return index > 0 ? frames.slice(index) : frames;
}
get('view-window').onchange = () => {
  try { localStorage.setItem(viewKey, JSON.stringify({ window: get('view-window').value })); } catch {}
  display();
};

async function sync(store) {
  const path = store === sim ? 'session' : 'telemetry';
  const next = await request(`${path}?epoch=${store.epoch ?? -1}&since=${store.frames.at(-1)?.id ?? -1}`);
  const { frames: incoming, ...info } = next;
  if (store.epoch !== info.epoch) {
    store.frames = [];
    if (active() === store) selected = null;
  }
  Object.assign(store, info);
  store.frames.push(...incoming);
  const cutoff = (store.frames.at(-1)?.time ?? 0) - (info.history_s ?? 30);
  const first = store.frames.findIndex((frame) => frame.time >= cutoff - 1e-8);
  if (first > 0) store.frames.splice(0, first);
  const capacity = info.history_samples ?? 4096;
  if (store.frames.length > capacity) store.frames.splice(0, store.frames.length - capacity);
  if (active() === store && selected !== null && store.frames.length) selected = Math.max(selected, store.frames[0].id);
}

function sample() {
  const store = active();
  if (selected !== null) return store.frames.find((frame) => frame.id >= selected);
  if (store === live && live.status !== 'live') return null;
  return store.frames.at(-1);
}

function displayArena() {
  if (!panelOpen() || !sim.frames.length) return;
  const frame = source() === 'sim' ? sample() : sim.frames.at(-1);
  if (frame) drawArena(get('arena'), frame, view, sim.camera, sim.arena);
}

function showControls() {
  if (!panelOpen()) return;
  displayArena();
  const frame = source() === 'sim' ? sample() : sim.frames.at(-1);
  get('motion').textContent = frame ? `${frame.metrics.speed_m_s.toFixed(2)} m/s · ${frame.metrics.spin_rad_s.toFixed(2)} rad/s` : '—';
  get('start').textContent = sim.running ? '暂停仿真' : '开始仿真';
  const simBar = document.querySelector('.sim-bar');
  simBar.dataset.running = String(sim.running);
  get('start').dataset.running = String(sim.running);
  get('start').setAttribute('aria-pressed', String(sim.running));
  get('run-label').textContent = sim.running ? '运行中' : '已暂停';
  get('manual').hidden = sim.mode !== 'manual'; get('automatic').hidden = sim.mode !== 'auto';
  get('mode').value = sim.mode ?? 'manual';
  get('translate').checked = sim.translate; get('rotate').checked = sim.rotate;
  for (const input of form.querySelectorAll('#speeds input')) {
    if (input.validity.valid) input.parentElement.hidden = (sim.mode === 'manual') !== input.name.startsWith('manual_');
  }
  get('pad').setAttribute('aria-disabled', String(!canDrive()));
  for (const button of turns) button.disabled = !canDrive();
}

function display() {
  const frames = visibleFrames(), isSim = source() === 'sim';
  if (selected !== null && frames.length) selected = Math.max(selected, frames[0].id);
  const frame = sample();
  const reviewing = selected !== null;
  const status = isSim ? sim.error || (reviewing ? `回看中 · 仿真${sim.running ? '仍在运行' : '已暂停'}` : sim.running ? `实时仿真 · ${sim.fps} Hz` : '仿真已暂停') : `${reviewing ? '回看中 · ' : ''}${liveStatus[live.status] ?? '正在连接遥测'}`;
  if (get('status').textContent !== status) get('status').textContent = status;
  get('signal').classList.toggle('active', isSim ? sim.running : live.status === 'live');
  get('telemetry').textContent = isSim ? `平地场景 / ${frame?.source_hz ?? sim.fps ?? '—'} Hz · ${reviewing ? '历史帧' : '合成观测'}` : [frame?.state,
    frame?.armor && `装甲板 ${frame.armor.map((value) => value.toFixed(2)).join(' / ')} m`,
    frame?.spin_estimate_rad_s != null && `估计转速 ${frame.spin_estimate_rad_s.toFixed(2)} rad/s`].filter(Boolean).join(' · ') || 'UDP / 只读接收';
  get('detections').textContent = frame?.armor_num != null ? `${frame.armor_num} 块装甲板` : '无观测';
  get('camera').hidden = !isSim; get('camera-empty').hidden = isSim;
  if (isSim && frame) {
    const canvas = get('camera');
    const size = `${canvas.clientWidth}:${canvas.clientHeight}:${devicePixelRatio}`;
    if (cameraFrame !== frame || cameraSize !== size) {
      drawCamera(canvas, sim.camera, frame, sim.arena);
      cameraFrame = frame; cameraSize = size;
    }
  }
  const model = frame?.model;
  drawModel(get('model'), model, frame?.team_color);
  get('model-color').textContent = { red: '红方', blue: '蓝方' }[frame?.team_color] ?? '未上报';
  get('model-state').textContent = isSim ? (sim.observer ? '装甲角点 · C++ EKF' : '观测器未启动') : model ? '遥测估计' : '缺少状态';
  get('center').textContent = model ? model.slice(0, 3).map((value) => value.toFixed(2)).join(' / ') : '—';
  get('heading').textContent = model ? model[3].toFixed(3) : '—';
  get('radius').textContent = model ? `${model[4].toFixed(2)} / ${(model[4] + model[5]).toFixed(2)}` : '—';
  const { label, unit } = channels[metric];
  get('metric-unit').textContent = unit;
  get('chart').setAttribute('aria-label', `${label}预测历史曲线，单位 ${unit}`);
  get('chart-empty').hidden = drawChart(get('chart'), frames, frame, metric);
  get('chart-empty').textContent = !isSim && frames.length ? '遥测未提供该分量的预测值' : '等待观测器输出预测';
  const value = channelValue(frame, metric);
  get('metric-value').textContent = Number.isFinite(value) ? `${value.toFixed(3)} ${unit} · ${frame.time.toFixed(2)} s` : '当前时刻无预测值';
  get('timeline').min = frames[0]?.time ?? 0; get('timeline').max = frames.at(-1)?.time ?? 0; get('timeline').value = frame?.time ?? get('timeline').max;
  get('timeline').setAttribute('aria-valuetext', `${Number(get('timeline').value).toFixed(3)} s`);
  get('time').textContent = frame ? `${frame.time.toFixed(2)} / ${frames.at(-1).time.toFixed(2)} s` : '—';
  get('timeline').disabled = busy || frames.length < 2; get('return-live').disabled = busy || !reviewing;
  showControls();
}

async function poll() {
  try {
    if (busy) return;
    if (ready && source() === 'sim') {
      const axes = canDrive() ? drive.axes() : [0, 0, 0];
      const key = axes.join(',');
      if (key !== lastCommand || (key !== '0,0,0' && performance.now() - lastDrive >= 100)) {
        await post('session', { action: 'drive', axes }); lastCommand = key; lastDrive = performance.now();
      }
    }
    const reads = [];
    if (source() === 'live') reads.push(sync(live));
    if (ready && (source() === 'sim' || panelOpen())) reads.push(sync(sim));
    await Promise.all(reads);
    if (!busy) display();
  } catch (error) { drive.clear(); get('status').textContent = `连接异常：${error.message}`; }
}
async function refresh() {
  polling = poll(); await polling;
  setTimeout(refresh, source() === 'sim' || panelOpen() ? 40 : 160);
}

function setBusy(value) {
  busy = value;
  for (const id of ['start', 'reset', 'mode', 'translate', 'rotate', 'apply', 'defaults', 'send-rig']) get(id).disabled = value || !ready || source() !== 'sim';
  get('source').disabled = value || [...get('source').options].every(option => option.disabled || option.selected);
  get('open-sim').disabled = value || !ready || source() !== 'sim';
}
async function change(action, options = {}) {
  if (busy || !ready || source() !== 'sim') return;
  drive.clear(); setBusy(true);
  let failure;
  try {
    await polling;
    await post('session', { action, ...options }); await sync(sim);
    if (action === 'start' && source() === 'sim') selected = null;
  } catch (error) { failure = error; }
  finally { setBusy(false); display(); if (failure) get(action === 'rig' ? 'rig-status' : 'settings-status').textContent = `操作失败：${failure.message}`; }
  return !failure;
}

function togglePanel(open) {
  drive.clear(); get('simulator').hidden = !open;
  if (open) placePanel();
  get('open-sim').setAttribute('aria-expanded', String(open));
  get('open-sim').textContent = open ? '收起仿真面板 ↓' : '打开仿真面板 ↗';
  get(open ? 'close-sim' : 'open-sim').focus({ preventScroll: true }); showControls();
}
get('open-sim').onclick = () => togglePanel(!panelOpen()); get('close-sim').onclick = () => togglePanel(false);
addEventListener('keydown', (event) => { if (event.key === 'Escape' && panelOpen()) togglePanel(false); });
get('source').onchange = async () => {
  drive.clear(); lastCommand = '0,0,0'; selected = null;
  if (source() === 'live') togglePanel(false);
  reflectSource(source()); setBusy(true);
  try { await polling; if (source() === 'sim') await prepareSim(); }
  catch (error) { get('status').textContent = `仿真连接失败：${error.message}`; setBusy(false); return; }
  setBusy(false); display();
};
get('rig-command').onsubmit = async event => {
  event.preventDefault();
  const inputs = event.currentTarget.elements;
  if (await change('rig', {yaw_rad: inputs.yaw.valueAsNumber * Math.PI / 180, pitch_rad: inputs.pitch.valueAsNumber * Math.PI / 180})) {
    get('rig-status').textContent = sim.running ? '设定值已送入虚拟云台' : '设定值已接收，开始仿真后推进';
  }
};
get('start').onclick = () => change(sim.running ? 'pause' : 'start'); get('reset').onclick = () => change('reset');
get('return-live').onclick = () => { selected = null; display(); };
function seek(id) { drive.clear(); selected = id; display(); }
get('timeline').oninput = (event) => {
  const frames = visibleFrames();
  if (frames.length) seek(nearestSample(frames, event.target.valueAsNumber).id);
};
get('timeline').onkeydown = (event) => {
  const directions = {ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1};
  if (!Object.hasOwn(directions, event.key)) return;
  event.preventDefault();
  const frames = visibleFrames();
  const current = selected ?? frames.at(-1)?.id;
  const index = frames.findIndex(frame => frame.id >= current);
  if (index >= 0) seek(frames[Math.max(0, Math.min(frames.length - 1, index + directions[event.key]))].id);
};
get('chart').onclick = (event) => { const frames = visibleFrames(); if (frames.length > 1 && !busy) seek(chartSample(event.currentTarget, event.clientX, frames).id); };
const changeMode = () => change('mode', { mode: get('mode').value, translate: get('translate').checked, rotate: get('rotate').checked });
for (const id of ['mode', 'translate', 'rotate']) get(id).onchange = changeMode;

const arena = get('arena');
arena.onpointerdown = (event) => { if (event.isPrimary && event.button === 0) { arena.setPointerCapture(event.pointerId); pointer = [event.clientX, event.clientY]; } };
arena.onpointermove = (event) => {
  if (!pointer || !arena.hasPointerCapture(event.pointerId)) return;
  view.azimuth += (event.clientX - pointer[0]) * .012;
  view.elevation = Math.max(.16, Math.min(1.38, view.elevation + (event.clientY - pointer[1]) * .01));
  pointer = [event.clientX, event.clientY]; displayArena();
};
arena.onpointerup = arena.onpointercancel = arena.onlostpointercapture = () => { pointer = null; };
arena.addEventListener('wheel', (event) => { event.preventDefault(); view.zoom = Math.max(.6, Math.min(2.4, view.zoom * Math.exp(-event.deltaY * .001))); displayArena(); }, { passive: false });
get('orbit-left').onclick = () => { view.azimuth -= .25; displayArena(); }; get('orbit-right').onclick = () => { view.azimuth += .25; displayArena(); };
get('orbit-focus').onclick = () => { view.follow = !view.follow; view.zoom = 1; get('orbit-focus').setAttribute('aria-pressed', String(view.follow)); displayArena(); };
get('orbit-reset').onclick = () => { Object.assign(view, HOME); get('orbit-focus').setAttribute('aria-pressed', 'true'); displayArena(); };
const observer = new ResizeObserver(display);
for (const id of ['camera', 'arena', 'model', 'chart']) observer.observe(get(id));

async function apply() {
  if (busy || source() !== 'sim') return;
  const invalid = form.querySelector('input:invalid');
  if (invalid) {
    invalid.parentElement.hidden = false;
    if (invalid.closest('details')) invalid.closest('details').open = true;
    invalid.reportValidity(); return;
  }
  const values = readSettings(form);
  setBusy(true);
  try {
    await polling; await post('session', { action: 'settings', values });
    get('settings-status').textContent = '已应用到当前会话';
  } catch (error) { get('settings-status').textContent = `失败：${error.message}`; }
  finally { setBusy(false); }
}
form.onsubmit = (event) => { event.preventDefault(); apply(); };
form.oninput = () => { get('settings-status').textContent = '参数待应用'; };
get('defaults').onclick = () => { setSettings(form, defaults); get('settings-status').textContent = '默认值待应用'; };

async function prepareSim() {
  const settings = await request('settings');
  if (!ready) {
    defaults = settings.defaults;
    setupSettings(form, settings, settings.current);
    ready = true;
  } else setSettings(form, settings.current);
  await sync(sim);
}
try {
  const sources = await request('sources');
  selectSource(get('source'), sources);
  if (source() === 'sim') await prepareSim();
  get('open-sim').hidden = !sources.simulation;
  setBusy(false); display(); refresh();
} catch (error) { get('status').textContent = `无法启动：${error.message}`; }
