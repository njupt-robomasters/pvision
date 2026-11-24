import { drawArena, drawCamera, drawModel } from './observation_scene.js';
import { channels, channelValue, chartSample, drawChart, nearestSample } from './observation_chart.js';
import { movablePanel } from './observation_panel.js';
import { createDrive } from './observation_drive.js';
import { readSettings, setupSettings } from './observation_settings.js';

const get = (id) => document.getElementById(id);
const form = get('settings');
const HOME = { azimuth: -.85, elevation: .48, zoom: 1, follow: true };
const view = { ...HOME };
const stores = { sim: { frames: [] }, live: { frames: [] } };
const sim = stores.sim, live = stores.live;
const liveStatus = { disabled: '服务未启用 UDP 接收', waiting: '正在等待 UDP 遥测', stale: '超过 1 s 未收到遥测', live: '正在接收 UDP 遥测' };
let selected = null, ready = false, busy = false, defaults, pointer, polling, lastCommand = '0,0,0', lastDrive = 0;
const source = () => get('source').value;
const active = () => stores[source()];
const panelOpen = () => !get('simulator').hidden;
const canDrive = () => panelOpen() && !document.hidden && sim.running && sim.mode === 'manual' && !busy && (source() !== 'sim' || selected === null);
const turns = [...document.querySelectorAll('[data-turn]')];
const drive = createDrive(get('pad'), get('knob'), turns, canDrive);
const placePanel = movablePanel(get('simulator'), get('move-sim'), get('reset-panel'));
for (const [key, channel] of Object.entries(channels)) get('metric').add(new Option(`${channel.label} (${channel.unit})`, key));
const viewKey = 'potential.observation.view.v1';
try {
  const saved = JSON.parse(localStorage.getItem(viewKey));
  if (['5', '15', '30'].includes(saved?.window)) get('view-window').value = saved.window;
  if (typeof saved?.labels === 'boolean') get('show-labels').checked = saved.labels;
} catch {}
function visibleFrames() {
  const frames = active().frames;
  const start = (frames.at(-1)?.time ?? 0) - Number(get('view-window').value);
  const index = frames.findIndex(frame => frame.time >= start - 1e-8);
  return index > 0 ? frames.slice(index) : frames;
}
for (const id of ['show-labels', 'view-window']) get(id).onchange = () => {
  try { localStorage.setItem(viewKey, JSON.stringify({ window: get('view-window').value, labels: get('show-labels').checked })); } catch {}
  display();
};

async function request(path, options) {
  const response = await fetch(`/api/observation/${path}`, { ...options, signal: AbortSignal.timeout(3000) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
const post = (path, data) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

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
  if (store.frames.length > 4096) store.frames.splice(0, store.frames.length - 4096);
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
  get('window-caption').textContent = `最近 ${get('view-window').value} s`;
  const reviewing = selected !== null;
  const status = isSim ? sim.error || (reviewing ? `回看中 · 仿真${sim.running ? '仍在运行' : '已暂停'}` : sim.running ? `实时仿真 · ${sim.fps} Hz` : '仿真已暂停') : `${reviewing ? '回看中 · ' : ''}${liveStatus[live.status] ?? '正在连接遥测'}`;
  if (get('status').textContent !== status) get('status').textContent = status;
  get('signal').classList.toggle('active', isSim ? sim.running : live.status === 'live');
  get('telemetry').textContent = isSim ? `平地场景 / ${frame?.source_hz ?? sim.fps ?? '—'} Hz · ${reviewing ? '历史帧' : '合成观测'}` : [frame?.state,
    frame?.armor && `装甲板 ${frame.armor.map((value) => value.toFixed(2)).join(' / ')} m`,
    frame?.spin_estimate_rad_s != null && `估计转速 ${frame.spin_estimate_rad_s.toFixed(2)} rad/s`].filter(Boolean).join(' · ') || 'UDP / 只读接收';
  get('detections').textContent = frame?.armor_num != null ? `${frame.armor_num} 块装甲板` : '无观测';
  get('camera').hidden = !isSim; get('camera-empty').hidden = isSim;
  if (isSim && frame) drawCamera(get('camera'), sim.camera, frame, sim.arena, get('show-labels').checked);
  const model = frame?.model;
  const observerSettings = isSim ? sim.observer : null;
  get('observer-noise').textContent = observerSettings ? `EKF 测量标准差：位置 ${observerSettings.position_sigma_m} m · 朝向 ${observerSettings.heading_sigma_rad} rad` : '当前数据源未上报 EKF 测量参数';
  drawModel(get('model'), model, frame?.team_color);
  get('model-color').textContent = { red: '红方', blue: '蓝方' }[frame?.team_color] ?? '未上报';
  get('model-state').textContent = model ? (isSim ? frame.updated ? '观测已更新' : '仅预测' : '遥测估计') : '缺少状态';
  get('center').textContent = model ? model.slice(0, 3).map((value) => value.toFixed(2)).join(' / ') : '—';
  get('heading').textContent = model ? model[3].toFixed(3) : '—';
  get('radius').textContent = model ? `${model[4].toFixed(2)} / ${(model[4] + model[5]).toFixed(2)}` : '—';
  const metric = get('metric').value;
  const { label, unit } = channels[metric];
  get('metric-unit').textContent = unit;
  get('chart').setAttribute('aria-label', `${label}预测历史曲线，单位 ${unit}`);
  get('chart-empty').hidden = drawChart(get('chart'), frames, frame, metric);
  get('chart-empty').textContent = !isSim && frames.length ? '遥测未提供该分量的预测值' : '等待预测样本';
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
    if (ready) {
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
  for (const id of ['start', 'reset', 'mode', 'translate', 'rotate', 'apply', 'save', 'defaults']) get(id).disabled = value || !ready;
  get('source').disabled = value || !ready;
  get('open-sim').disabled = !ready;
}
async function change(action, options = {}) {
  if (busy || !ready) return;
  drive.clear(); setBusy(true);
  let failure;
  try {
    await polling;
    await post('session', { action, ...options }); await sync(sim);
    if (action === 'start' && source() === 'sim') selected = null;
  } catch (error) { failure = error; }
  finally { setBusy(false); display(); if (failure) get('saved').textContent = `操作失败：${failure.message}`; }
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
get('source').onchange = () => { drive.clear(); selected = null; display(); };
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
get('metric').onchange = display;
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

async function apply(save) {
  if (busy) return;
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
    get('saved').textContent = '已应用 · 未保存';
    if (save) { await post('settings', values); get('saved').textContent = '已保存'; }
  } catch (error) { get('saved').textContent = `失败：${error.message}`; }
  finally { setBusy(false); }
}
form.onsubmit = (event) => { event.preventDefault(); apply(false); };
form.oninput = () => { get('saved').textContent = '参数待应用'; };
get('save').onclick = () => apply(true);
get('defaults').onclick = () => { for (const [name, value] of Object.entries(defaults)) form.elements[name].value = value; form.dispatchEvent(new Event('input')); get('saved').textContent = '默认值待应用'; };

try {
  const sources = await request('sources');
  get('source').value = sources.telemetry ? 'live' : 'sim';
  if (sources.simulation) {
    const settings = await request('settings'); defaults = settings.defaults;
    await sync(sim);
    setupSettings(form, settings, sim.settings);
    const savedMatches = Object.entries(settings.values).every(([name, value]) => value === sim.settings[name]);
    get('saved').textContent = savedMatches ? (settings.saved ? '已读取保存配置' : '默认配置') : '已应用 · 未保存';
    ready = true;
  } else { get('open-sim').hidden = true; }
  setBusy(false); display(); refresh();
} catch (error) { get('status').textContent = `无法启动：${error.message}`; }
