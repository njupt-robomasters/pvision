import { drawArena, drawCamera, drawModel } from './observation_scene.js';
import { channels, channelValue, historyPlot, nearestSample } from './observation_chart.js';
import { cameraKeys, createDrive, vehicleKeys } from './observation_drive.js';
import { rigChannels } from './observation_rig_chart.js';
import { movablePanel } from './observation_panel.js';
import { setupAimProfile } from './observation_aim_profile.js';
import { setupSystem } from './observation_system.js';
import { setupFrontendProfile } from './observation_frontend_profile.js';
import { setupCalibration } from './observation_calibration.js';
import { fireChannels } from './observation_fire_chart.js';
import { readSettings, setupSettings, setSettings } from './observation_settings.js';
import { request, post, selectSource, reflectSource, tabs } from './workbench.js';

const get = (id) => document.getElementById(id);
const form = get('settings');
const HOME = { azimuth: -.85, elevation: .48, zoom: 1, follow: true };
const view = { ...HOME };
const stores = { sim: { frames: [] }, live: { frames: [] } };
const sim = stores.sim, live = stores.live;
const painted = new WeakMap();
const modeButtons = [...document.querySelectorAll('[data-mode]')];
const configForms = [form];
const quickGroups = [get('manual'), get('auto'), get('rig-speed'), get('shooter-quick')];
const angleInputs = [get('rig-yaw'), get('rig-pitch')];
let angleWrite = Promise.resolve();
const selectionModes = {none: '无选板', straight: '直瞄', spin: '旋转', mpc: 'MPC 规划'};
const radians = degrees => degrees * Math.PI / 180;
const degrees = angle => angle * 180 / Math.PI;
let lastRig = '0,0', rigSent = 0, floating = false;
let liveImageBitmap = null, liveImageFetching = false, liveImageEpoch = -1;
const liveStatus = { connecting: '正在连接车端', waiting: '已连接，等待数据', stale: '超过 1 s 未收到', live: '实车数据中', offline: '车端未启动' };
let selected = null, ready = false, busy = false, defaults, environmentDefaults, pointer, polling, lastCommand = '0,0,0', lastDrive = 0;
const source = () => get('source').value;
const showAimProfile = setupAimProfile(get('aim-profile'));
const showSystem = setupSystem(get('system'));
const showFrontendProfile = setupFrontendProfile(get('frontend-profile'));
const showCalibration = setupCalibration(get('calibration'));
const active = () => stores[source()];
const panelOpen = () => !get('simulator').hidden;
const consoleOpen = () => source() === 'sim' && ready && (panelOpen() || floating) && !document.hidden;
const canDrive = () => consoleOpen() && sim.running && sim.mode === 'manual' && !busy;
const canRig = () => consoleOpen() && !sim.rig_follow && !busy;
const turns = [...document.querySelectorAll('[data-turn]')];
const drive = createDrive(get('pad'), vehicleKeys, canDrive, turns);
const cameraStick = createDrive(get('rig-pad'), cameraKeys, canRig);
const palette = ['#1766a1', '#13755b', '#985113', '#8240a0', '#ae4051', '#586099', '#53651b'];
const prediction = historyPlot({canvas: get('chart'), picker: get('metric'), readings: get('metric-value'), clock: get('metric-time'), empty: get('chart-empty'), visibleFrames, seek, scaleControls: [...get('diagnostics').querySelectorAll('[data-scale]')],
  specs: Object.entries(channels).map(([key, spec], index) => ({...spec, key, color: palette[index], initial: key === 'spin_rad_s', read: frame => channelValue(frame, key)}))});
const rigPlot = historyPlot({canvas: get('rig-chart'), picker: get('rig-traces'), readings: get('rig-readings'), clock: get('rig-time'), empty: get('rig-chart-empty'), specs: rigChannels, visibleFrames, seek});
const firePlot = historyPlot({canvas: get('fire-chart'), picker: get('fire-traces'), readings: get('fire-readings'), clock: get('fire-time'), empty: get('fire-empty'), visibleFrames, seek, specs: fireChannels});
const clearHover = () => [prediction, rigPlot, firePlot].forEach(plot => plot.clearHover());
const panel = get('quick-console');
const place = movablePanel(panel, get('move-sim'));
function layoutConsole() {
  const available = ready && source() === 'sim';
  const parent = floating ? document.body : get('console-dock');
  if (panel.parentElement !== parent) parent.append(panel);
  panel.classList.toggle('floating', floating);
  panel.hidden = !available || (!floating && !panelOpen());
  get('open-console').hidden = !available || panelOpen();
  get('open-console').setAttribute('aria-expanded', String(floating));
  get('dock-sim').textContent = floating ? (panelOpen() ? '停靠' : '收起') : '弹出';
  get('dock-sim').title = get('dock-sim').textContent + '快捷控制台';
  if (floating) place();
}
function toggleConsole() {
  floating = !floating; clearControls(); layoutConsole(); display();
  (floating || panelOpen() ? get('dock-sim') : get('open-console')).focus({preventScroll: true});
}
get('open-console').onclick = get('dock-sim').onclick = toggleConsole;
tabs(get('workspace-tabs'), id => {
  get('page-title').textContent = get(id)?.textContent ?? id;
  clearControls(); clearHover(); layoutConsole(); display();
  showSystem(id === 'tab-sys');
  showCalibration(id === 'tab-cal' ? source() : null);
});
addEventListener('keydown', event => {
  if (event.key === 'Escape' && floating) toggleConsole();
});
function clearControls() { drive.clear(); cameraStick.clear(); }
const viewKey = 'potential.observation.view.v1';
const windowKeys = {sim: 'window', live: 'liveWindow'};
const viewPreferences = {};
let legacyLiveWindow = '30';
try {
  const saved = JSON.parse(localStorage.getItem(viewKey));
  for (const key of Object.values(windowKeys)) {
    if (['10', '30', '60'].includes(saved?.[key])) viewPreferences[key] = saved[key];
  }
} catch {}
const currentWindow = () => viewPreferences[windowKeys[source()]] ?? (source() === 'live' ? legacyLiveWindow : '30');
function visibleFrames() {
  const frames = active().frames;
  const start = (frames.at(-1)?.time ?? 0) - Number(currentWindow());
  const index = frames.findIndex(frame => frame.time >= start - 1e-8);
  return index > 0 ? frames.slice(index) : frames;
}
get('view-window').onchange = () => {
  viewPreferences[windowKeys[source()]] = get('view-window').value;
  try { localStorage.setItem(viewKey, JSON.stringify(viewPreferences)); } catch {}
  clearHover();
  display();
};

async function sync(store) {
  const prefix = store === sim ? 'sim/session' : 'live/telemetry';
  const next = await request(`${prefix}?epoch=${store.epoch ?? -1}&since=${store.frames.at(-1)?.id ?? -1}`);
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
  if (!panelOpen()) return;
  const frame = sim.frames.at(-1);
  if (frame) drawArena(get('arena'), frame, view, frame.camera, sim.arena);
}

function showControls() {
  if (source() !== 'sim' || !ready) return;
  displayArena();
  const frame = sim.frames.at(-1);
  if (frame) {
    if (panelOpen()) paintCamera('sim-camera', frame);
    const {width, height, hfov_deg} = frame.camera;
    get('sim-camera-details').textContent = `${width} × ${height} px · 水平 ${hfov_deg}°`;
    angleInputs.forEach((input, index) => { input.placeholder = degrees(frame.rig.pose_rad[index]).toFixed(2); });
  }
  get('rig-follow').checked = Boolean(sim.rig_follow);
  updateRigInputs();
  get('motion').textContent = frame ? `${frame.metrics.speed_m_s.toFixed(2)} m/s · ${frame.metrics.spin_rad_s.toFixed(2)} rad/s` : '—';
  get('start').textContent = sim.running ? '暂停仿真' : '开始仿真';
  const simBar = document.querySelector('.sim-bar');
  simBar.dataset.running = String(sim.running);
  get('start').dataset.running = String(sim.running);
  get('start').setAttribute('aria-pressed', String(sim.running));
  get('run-label').textContent = sim.running ? '运行中' : '已暂停';
  for (const button of modeButtons) {
    const selectedMode = button.dataset.mode === sim.mode;
    button.setAttribute('aria-pressed', String(selectedMode)); get(button.dataset.mode).hidden = !selectedMode;
  }
  if (get('team-color').value !== sim.settings.team_color) {
    get('team-color').value = sim.settings.team_color; get('team-color').dispatchEvent(new Event('input'));
  }
  get('translate').checked = sim.translate; get('rotate').checked = sim.rotate;
  get('pad').setAttribute('aria-disabled', String(!canDrive()));
  for (const button of turns) button.disabled = !canDrive();
}

function showConnectionError(message) {
  get('status').textContent = message;
  get('rig-chart-empty').textContent = message;
  get('rig-chart-empty').hidden = false;
  get('settings-status').textContent = message;
}

function paintCamera(id, frame) {
  const canvas = get(id);
  if (painted.get(canvas) === frame) return;
  drawCamera(canvas, frame.camera, frame, sim.arena);
  painted.set(canvas, frame);
}

const trackerStates = {lost: '丢失', detecting: '确认中', tracking: '跟踪', temp_lost: '暂失', switching: '切换'};
let shownEvents = '';
function fireEvents(frames) {
  const events = [];
  for (let index = frames.length - 1; index > 0 && events.length < 8; --index) {
    const item = frames[index], before = frames[index - 1];
    const labels = [];
    if (item.state !== before.state) labels.push(trackerStates[item.state] ?? item.state ?? '无状态');
    if (item.select_mode !== before.select_mode && item.select_mode !== 'none') labels.push(selectionModes[item.select_mode]);
    if (item.aim?.shoot && !before.aim?.shoot) labels.push('开火');
    if (item.shots?.hits.length) labels.push(`命中 A${item.shots.hits.map(id => id + 1).join('/')}`);
    if (labels.length) events.unshift([item, labels.join(' · ')]);
  }
  return events;
}
function displayFire(frames, frame, reviewing, isSim) {
  get('fire-plot').hidden = get('fire-timeline').hidden = !isSim;
  if (!isSim) return;
  firePlot.draw({frames, selected: frame, reviewing, emptyText: '等待跟踪目标'});
  let fired = 0, hits = 0, misses = 0;
  for (const item of frames) { fired += item.shots?.fired ?? 0; hits += item.shots?.hits.length ?? 0; misses += item.shots?.misses.length ?? 0; }
  get('fire-summary').textContent = fired ? `窗口内 ${fired} 发 · 命中 ${hits} / ${hits + misses}${hits + misses ? ` · ${Math.round(100 * hits / (hits + misses))}%` : ''}` : '窗口内未开火';
  const aim = frame?.aim;
  get('fire-current').textContent = aim ? `${trackerStates[aim.state] ?? aim.state} · ${selectionModes[aim.select_mode] ?? '—'}${aim.yaw_error_deg != null ? ` · 偏航误差 ${aim.yaw_error_deg.toFixed(2)}° / 容差 ${aim.tolerance_deg}°` : ''}${aim.shoot ? ' · 开火' : ''}` : '火控未输出';
  const events = fireEvents(frames);
  const key = `${sim.epoch}:${events.map(([item]) => item.id).join(',')}`;
  if (key === shownEvents) return;
  shownEvents = key;
  get('fire-events').replaceChildren(...events.map(([item, text]) => {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = `${item.time.toFixed(2)} s · ${text}`;
    button.onclick = () => seek(item.id);
    return button;
  }));
}

function display() {
  showControls();
  updateShotsSummary();
  if (get('aim').hidden) return;
  const frames = visibleFrames(), isSim = source() === 'sim';
  get('view-window').value = currentWindow();
  if (selected !== null && frames.length) selected = Math.max(selected, frames[0].id);
  const frame = sample();
  const reviewing = selected !== null;
  const plotState = {frames, selected: frame, reviewing};
  prediction.draw({...plotState, emptyText: isSim ? '等待观测器输出预测' : '遥测未提供所选预测值'});
  rigPlot.draw({...plotState, emptyText: '所选角度暂无上报值'});
  displayFire(frames, frame, reviewing, isSim);
  get('curve-source').textContent = isSim ? `仿真 · ${frame?.rig.mode === 'follow' ? '跟随' : '手动'}设定 / 虚拟姿态` : '实车 · 有效指令 / IMU 反馈';
  const status = isSim ? sim.error || (reviewing ? `回看中 · 仿真${sim.running ? '仍在运行' : '已暂停'}` : sim.running ? `实时仿真 · ${sim.fps} Hz` : '仿真已暂停') : `${reviewing ? '回看中 · ' : ''}${liveStatus[live.status] ?? '正在连接车端'}`;
  if (get('status').textContent !== status) get('status').textContent = status;
  get('signal').classList.toggle('active', isSim ? sim.running : live.status === 'live');
  get('telemetry').textContent = isSim ? `平地场景 / ${frame?.source_hz ?? sim.fps ?? '—'} Hz · ${reviewing ? '历史帧' : '合成观测'}` : [frame?.state,
    frame?.armor_num != null && `${frame.armor_num} 块装甲板`,
    frame?.fps != null && `${frame.fps.toFixed(0)} fps`,
    frame?.infer_ms != null && `推理 ${frame.infer_ms.toFixed(1)} ms`].filter(Boolean).join(' · ') || '等待实车数据';
  get('detections').textContent = frame?.armor_num != null ? `${frame.armor_num} 块装甲板` : '无观测';
  get('selection-mode').textContent = selectionModes[frame?.select_mode] ?? '未上报';
  get('tracker-state').textContent = trackerStates[frame?.state] ?? frame?.state ?? '未上报';
  get('fire-flag').textContent = isSim ? (frame?.aim ? `${frame.aim.shoot ? '开火' : '不开火'}${frame.aim.control ? '' : ' · 无控制'}` : '—') : {true: '开火', false: '不开火'}[frame?.fire] ?? '未上报';
  get('camera').hidden = false; get('camera-empty').hidden = true;
  if (isSim && frame) paintCamera('camera', frame);
  if (!isSim) {
    const canvas = get('camera'), ctx = canvas.getContext('2d');
    if (liveImageBitmap) {
      if (canvas.width !== liveImageBitmap.width || canvas.height !== liveImageBitmap.height) {
        canvas.width = liveImageBitmap.width; canvas.height = liveImageBitmap.height;
      }
      ctx.drawImage(liveImageBitmap, 0, 0);
    } else {
      ctx.fillStyle = '#101418'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#8b949e'; ctx.font = '14px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('等待实车画面（连接后自动显示）', canvas.width / 2, canvas.height / 2);
      ctx.textAlign = 'left';
    }
  }
  const model = frame?.model;
  drawModel(get('model'), model, frame?.team_color);
  get('model-color').textContent = { red: '红方', blue: '蓝方' }[frame?.team_color] ?? '未上报';
  get('model-state').textContent = isSim ? (sim.aim_backend !== false ? '车端 Tracker EKF' : '火控未启动') : model ? '遥测估计' : '缺少状态';
  get('center').textContent = model ? model.slice(0, 3).map((value) => value.toFixed(2)).join(' / ') : '—';
  get('heading').textContent = model ? model[3].toFixed(3) : '—';
  get('radius').textContent = model ? `${model[4].toFixed(2)} / ${(model[4] + model[5]).toFixed(2)}` : '—';
  get('timeline').min = frames[0]?.time ?? 0; get('timeline').max = frames.at(-1)?.time ?? 0; get('timeline').value = frame?.time ?? get('timeline').max;
  get('timeline').setAttribute('aria-valuetext', `${Number(get('timeline').value).toFixed(3)} s`);
  get('time').textContent = frame ? `${frame.time.toFixed(2)} / ${frames.at(-1).time.toFixed(2)} s` : '—';
  get('timeline').disabled = busy || frames.length < 2; get('return-live').disabled = busy || !reviewing;
}

function updateRigInputs() {
  for (const input of angleInputs) input.disabled = !canRig();
  get('rig-pad').setAttribute('aria-disabled', String(!canRig()));
}

function drawShots(canvas, impacts, totals) {
  if (!canvas.clientWidth) return;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  const ratio = devicePixelRatio;
  if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) {
    canvas.width = Math.round(W * ratio); canvas.height = Math.round(H * ratio);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, W, H);
  // ���甲板尺寸（哨兵大板）约 135 × 55 mm → 显示范围 ±0.09 × ±0.04 m
  const rW = 0.09, rH = 0.04;
  const pad = 10;
  const toX = x => pad + (x + rW) / (2 * rW) * (W - 2 * pad);
  const toY = y => H - pad - (y + rH) / (2 * rH) * (H - 2 * pad);
  ctx.strokeStyle = '#3a5a4e'; ctx.lineWidth = 1;
  ctx.strokeRect(toX(-rW), toY(-rH), toX(rW) - toX(-rW), toY(rH) - toY(-rH));
  ctx.strokeStyle = '#3a5a4e44';
  ctx.beginPath(); ctx.moveTo(toX(0), toY(-rH)); ctx.lineTo(toX(0), toY(rH)); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(toX(-rW), toY(0)); ctx.lineTo(toX(rW), toY(0)); ctx.stroke();
  for (const [, lat, vert] of impacts) {
    ctx.beginPath(); ctx.arc(toX(lat), toY(vert), 3, 0, Math.PI * 2);
    ctx.fillStyle = '#50c878cc'; ctx.fill();
  }
  ctx.font = '10px Consolas, monospace'; ctx.fillStyle = '#537365'; ctx.textAlign = 'left';
  ctx.fillText('板面散点', pad + 2, 12);
}

function updateShotsSummary() {
  const box = get('shots-summary');
  if (!box) return;
  const totals = sim.shots?.totals, impacts = sim.shots?.impacts ?? [];
  const show = source() === 'sim' && (totals?.fired > 0 || impacts.length > 0);
  box.hidden = !show;
  if (!show) return;
  drawShots(get('shots-canvas'), impacts, totals);
  const rate = totals?.hits + totals?.misses > 0 ? ` · ${Math.round(100 * totals.hits / (totals.hits + totals.misses))}%` : '';
  get('shots-totals').textContent = `累计 ${totals.fired} 发 · 命中 ${totals.hits}${rate}`;
}

async function fetchLiveImage() {
  if (liveImageFetching || source() !== 'live') return;
  liveImageFetching = true;
  try {
    const response = await fetch('api/live/image');
    if (response.ok) {
      const blob = await response.blob();
      liveImageBitmap = await createImageBitmap(blob);
      liveImageEpoch = live.epoch ?? liveImageEpoch;
    }
  } catch {}
  liveImageFetching = false;
}

async function poll() {
  try {
    if (busy) return;
    const now = performance.now();
    if (ready && source() === 'sim') {
      const axes = canDrive() ? drive.axes() : [0, 0, 0];
      const key = axes.join(',');
      if (key !== lastCommand || (key !== '0,0,0' && performance.now() - lastDrive >= 100)) {
        await post('sim/session', { action: 'drive', axes }); lastCommand = key; lastDrive = performance.now();
      }
      const [up, left] = canRig() ? cameraStick.axes() : [0, 0];
      const magnitude = Math.max(1, Math.hypot(up, left));
      const rig = [left / magnitude, -up / magnitude];
      const keyRig = rig.join(',');
      if (keyRig !== lastRig || (keyRig !== '0,0' && now - rigSent >= 100)) {
        await post('sim/session', {action: 'rig-drive', axes: rig}); lastRig = keyRig; rigSent = now;
      }
    }
    const reads = [];
    if (source() === 'live') { reads.push(sync(live)); fetchLiveImage(); }
    if (ready && source() === 'sim') reads.push(sync(sim));
    await Promise.all(reads);
    if (!busy) display();
  } catch (error) { clearControls(); showConnectionError(`连接异常：${error.message}`); }
}
async function refresh() {
  polling = poll(); await polling;
  setTimeout(refresh, source() === 'sim' || panelOpen() ? 40 : 160);
}

function setBusy(value) {
  busy = value;
  const locked = value || !ready || source() !== 'sim';
  for (const id of ['start', 'reset', 'team-color', 'translate', 'rotate', 'defaults', 'rig-follow']) get(id).disabled = locked;
  for (const button of [...modeButtons, ...configForms.map(group => group.querySelector('[type=submit]'))]) button.disabled = locked;
  for (const group of quickGroups) for (const input of group.querySelectorAll('input[name]')) input.disabled = locked;
  updateRigInputs();
  get('source').disabled = value || [...get('source').options].every(option => option.disabled || option.selected);
  get('view-window').disabled = value;
  get('live-profile')?.remove?.();  // 旧 UDP 遥测面板已移除
  showAimProfile(source() === 'sim' && ready);
  showFrontendProfile(ready ? source() : null);
  updateGtButtons();
  get('sim-layout').hidden = source() !== 'sim' || !ready;
  layoutConsole();
  get('sim-source-note').hidden = source() === 'sim' || !ready;
  const approveFireBtn = get('approve-fire');
  if (approveFireBtn) { approveFireBtn.disabled = locked; approveFireBtn.setAttribute('aria-pressed', String(sim.fire_approved)); }
  const clearShotsBtn = get('clear-shots');
  if (clearShotsBtn) clearShotsBtn.disabled = locked;
}
async function change(action, options = {}, status = get('rig-status')) {
  if (busy || !ready || source() !== 'sim') return;
  clearControls(); setBusy(true);
  let failure;
  try {
    await Promise.all([flushQuick(), angleWrite, polling]);
    await post('sim/session', { action, ...options }); await sync(sim);
  } catch (error) { failure = error; }
  finally { setBusy(false); display(); if (failure) status.textContent = `操作失败：${failure.message}`; }
  return !failure;
}

get('source').onchange = async () => {
  clearControls(); selected = null;
  floating = false; clearHover();
  lastCommand = '0,0,0'; lastRig = '0,0';
  reflectSource(source()); setBusy(true);
  try { await Promise.all([flushQuick(), angleWrite, polling]); await sync(active()); }
  catch (error) { showConnectionError(`数据源连接失败：${error.message}`); setBusy(false); return; }
  setBusy(false); display();
  if (source() === 'live') loadLiveStatus();
};
for (const input of angleInputs) {
  input.onfocus = () => cameraStick.clear();
  input.onblur = () => {
    const value = input.valueAsNumber, valid = input.validity.valid;
    input.value = '';
    if (!canRig()) return;
    if (!valid) {
      get('rig-status').textContent = `角度须在 ${input.min}° 至 ${input.max}° 之间，已保留原位`;
      return;
    }
    if (!Number.isFinite(value)) return;
    angleWrite = angleWrite.then(() => post('sim/session', {action: 'rig', [input.dataset.axis]: radians(value)}))
      .then(() => { get('rig-status').textContent = ''; })
      .catch(error => { get('rig-status').textContent = `设角失败：${error.message}`; });
  };
  input.onpointerleave = event => { if (event.pointerType === 'mouse' && document.activeElement === input) input.blur(); };
  input.onkeydown = event => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === 'Escape') input.value = '';
    if (event.key === 'Escape' || input.reportValidity()) input.blur();
  };
}
get('rig-follow').onchange = async event => {
  if (await change('rig-mode', {enabled: event.target.checked})) {
    get('rig-status').textContent = sim.rig_follow ? '跟随自瞄已启用' : '已恢复手动控制';
  }
};
get('start').onclick = () => change(sim.running ? 'pause' : 'start'); get('reset').onclick = () => change('reset');
get('return-live').onclick = () => { selected = null; clearHover(); display(); };
const approveFireBtn = get('approve-fire');
if (approveFireBtn) approveFireBtn.onclick = async () => {
  const enabled = !sim.fire_approved;
  await change('approve-fire', {enabled});
  if (approveFireBtn) approveFireBtn.setAttribute('aria-pressed', String(sim.fire_approved));
};
const clearShotsBtn = get('clear-shots');
if (clearShotsBtn) clearShotsBtn.onclick = () => change('clear-shots');

// ---- 云台测试 ----
const gtForm = get('gimbal-test-form');
const gtStart = get('gt-start');
const gtStop = get('gt-stop');
const gtStatus = get('gt-status');
const gtBadge = get('gimbal-test-badge');
let gtRunning = false;

function updateGtButtons() {
  const avail = ready && !busy;
  if (gtStart) gtStart.disabled = !avail || gtRunning;
  if (gtStop) gtStop.disabled = !avail || !gtRunning;
}
function readGtForm() {
  if (!gtForm) return null;
  const f = gtForm.elements;
  return { mode: f.mode.value, axis: f.axis.value,
           amplitude_deg: parseFloat(f.amplitude_deg.value),
           frequency_hz: parseFloat(f.frequency_hz.value),
           duration_s: parseFloat(f.duration_s.value) };
}
async function startGimbalTest() {
  if (!ready || busy || gtRunning) return;
  const params = readGtForm();
  if (!params) return;
  gtRunning = true; updateGtButtons();
  if (gtStatus) gtStatus.textContent = `${params.axis === 'yaw' ? '偏航' : '俯仰'} ${params.mode === 'step' ? '阶跃' : '正弦'} ±${params.amplitude_deg}° @ ${params.frequency_hz} Hz，持续 ${params.duration_s} s`;
  if (gtBadge) gtBadge.textContent = '测试中';
  try {
    if (source() === 'sim') {
      await post('sim/session', { action: 'gimbal-test', ...params });
    } else {
      await post('live/cmd', { cmd: 'gimbal_test', ...params });
    }
    // 自动在持续时间后停止标记
    setTimeout(() => {
      if (gtRunning) { gtRunning = false; updateGtButtons(); if (gtBadge) gtBadge.textContent = '待机'; }
    }, (params.duration_s + 0.5) * 1000);
  } catch (error) {
    gtRunning = false; updateGtButtons();
    if (gtStatus) gtStatus.textContent = `启动失败：${error.message}`;
    if (gtBadge) gtBadge.textContent = '待机';
  }
}
async function stopGimbalTest() {
  gtRunning = false; updateGtButtons();
  if (gtBadge) gtBadge.textContent = '待机';
  if (gtStatus) gtStatus.textContent = '已停止';
  try {
    if (source() === 'sim') {
      await post('sim/session', { action: 'gimbal-test', mode: 'off' });
    } else {
      await post('live/cmd', { cmd: 'gimbal_test', mode: 'off' });
    }
  } catch {}
}
if (gtStart) gtStart.onclick = startGimbalTest;
if (gtStop) gtStop.onclick = stopGimbalTest;
get('return-live').onclick = () => { selected = null; clearHover(); display(); };
function seek(id) { if (!busy) { selected = id; clearHover(); display(); } }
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
const changeMode = mode => change('mode', {mode, translate: get('translate').checked, rotate: get('rotate').checked});
for (const button of modeButtons) button.onclick = () => { if (sim.mode !== button.dataset.mode) changeMode(button.dataset.mode); };
for (const id of ['translate', 'rotate']) get(id).onchange = () => changeMode(sim.mode);
get('team-color').onchange = () => change('patch-settings', {values: {team_color: get('team-color').value}});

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
get('orbit-focus').onclick = () => { view.follow = !view.follow; view.zoom = 1; get('orbit-focus').setAttribute('aria-pressed', String(view.follow)); displayArena(); };
get('orbit-reset').onclick = () => { Object.assign(view, HOME); get('orbit-focus').setAttribute('aria-pressed', 'true'); displayArena(); };
const observer = new ResizeObserver(display);
for (const id of ['arena', 'model', 'chart', 'rig-chart', 'fire-chart']) observer.observe(get(id));

let quickTimer, quickWrite = Promise.resolve(), pendingQuick = {};
const validQuick = new Map();
function flushQuick() {
  clearTimeout(quickTimer);
  const values = pendingQuick;
  pendingQuick = {};
  if (Object.keys(values).length) {
    quickWrite = quickWrite.then(() => post('sim/session', {action: 'patch-settings', values})).catch(error => {
      get('rig-status').textContent = `参数未生效：${error.message}`;
    });
  }
  return quickWrite;
}
for (const group of quickGroups) {
  group.oninput = ({target}) => {
    if (source() !== 'sim' || busy || !target.name) return;
    if (!target.validity.valid) return;
    pendingQuick[target.name] = target.valueAsNumber;
    validQuick.set(target.name, target.valueAsNumber);
    clearTimeout(quickTimer); quickTimer = setTimeout(flushQuick, 100);
  };
  group.addEventListener('focusout', event => {
    const input = event.target;
    if (input.name && !input.validity.valid) {
      input.value = validQuick.get(input.name) ?? sim.settings[input.name];
    }
    flushQuick();
  });
}
for (const group of configForms) {
  const status = group.querySelector('output[role=status]');
  group.oninput = event => { if (event.target.name) status.textContent = '参数待应用'; };
  group.onsubmit = async event => {
    event.preventDefault();
    const invalid = group.querySelector('[name]:invalid');
    if (invalid) {
      const details = invalid.closest('details'); if (details) details.open = true;
      invalid.reportValidity(); return;
    }
    if (await change('patch-settings', {values: readSettings(group)}, status)) status.textContent = '已应用到当前会话';
  };
}
form.addEventListener('input', () => {
  const {camera_width_px: width, camera_height_px: height, camera_hfov_deg: hfov} = form.elements;
  if (width && [width, height, hfov].every(input => input.validity.valid)) {
    get('camera-vfov').textContent = `对应垂直视场角 ${degrees(2 * Math.atan(height.valueAsNumber / width.valueAsNumber * Math.tan(radians(hfov.valueAsNumber) / 2))).toFixed(1)}°`;
  }
});
get('defaults').onclick = async () => {
  if (await change('patch-settings', {values: environmentDefaults}, get('settings-status'))) {
    for (const group of configForms) {
      setSettings(group, sim.settings); group.querySelector('output[role=status]').textContent = '';
    }
    for (const group of quickGroups) setSettings(group, sim.settings);
    validQuick.clear();
    get('settings-status').textContent = '已恢复默认值';
  }
};
async function loadLiveStatus() {
  // 实车数据源切换时更新 UI 状态（遥测通过 sync(live) 轮询获取）
}
async function prepareSim() {
  const settings = await request('sim/settings');
  defaults = settings.defaults;
  environmentDefaults = Object.fromEntries(Object.entries(defaults).filter(([key]) => !settings.rig_fields?.includes(key)));
  get('sim-origin').textContent = `默认值来自 configs/sim_settings.yaml`;
  setupSettings(settings);
  setSettings(form, settings.current);
  get('settings-status').textContent = '';
  await sync(sim);
  ready = true;
}
try {
  const sources = await request('sources');
  selectSource(get('source'), sources);
  get('sim-layout').hidden = !sources.sim;
  get('sim-unavailable').hidden = sources.sim;
  if (sources.sim) await prepareSim();
  setBusy(false); display(); refresh();
} catch (error) { showConnectionError(`无法启动：${error.message}`); }
