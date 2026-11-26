import { drawArena, drawCamera, drawModel } from './observation_scene.js';
import { channels, channelValue, historyPlot, nearestSample } from './observation_chart.js';
import { cameraKeys, createDrive, vehicleKeys } from './observation_drive.js';
import { rigChannels } from './observation_rig_chart.js';
import { movablePanel } from './observation_panel.js';
import { setupAimProfile } from './observation_aim_profile.js';
import { setupSystem } from './observation_system.js';
import { setupConfigBar } from './observation_config_bar.js';
import { setupFrontendProfile } from './observation_frontend_profile.js';
import { setupCalibration } from './observation_calibration.js';
import { setupLink, displayLink } from './observation_link.js';
import { fireChannels } from './observation_fire_chart.js';
import { readSettings, setupSettings, setSettings } from './observation_settings.js';
import { request, post, tabs } from './workbench.js';

const get = (id) => document.getElementById(id);
// 前端异常直接显示在页面上，避免页面静默停摆没人发现
addEventListener('error', event => { const el = get('status'); if (el) el.textContent = `前端错误：${event.message}`; });
addEventListener('unhandledrejection', event => { const el = get('status'); if (el) el.textContent = `前端错误：${event.reason?.message ?? event.reason}`; });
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
let lastRig = '0,0', rigSent = 0;
let liveImage = null, liveImageFetching = false;
const liveStatus = { connecting: '正在连接自瞄服务', waiting: '已连接，等待数据', stale: '超过 1 s 未收到', live: '实车数据中', offline: '自瞄服务未启动' };
// 回看时冻结窗口右端：时间轴不再随新帧滚动，回到实时后跳到最新窗口
let frozenEnd = null;
let selected = null, ready = false, busy = false, defaults, environmentDefaults, pointer, polling, lastCommand = '0,0,0', lastDrive = 0;
let consoleExpanded = false;
const SCATTER_FADE_S = 6;

// 页面即数据源入口：仿真页固定仿真；其余页由页头「实车 / 仿真」切换决定
const PAGES = ['aim', 'frontend', 'link', 'simulator', 'calibration', 'system'];
function activePage() {
  for (const id of PAGES) if (!get(id).hidden) return id;
  return 'aim';
}
let sourceChoice = 'live';
const source = () => activePage() === 'simulator' ? 'sim' : sourceChoice;
for (const button of document.querySelectorAll('[data-source]')) {
  button.onclick = () => {
    if (sourceChoice === button.dataset.source) return;
    sourceChoice = button.dataset.source;
    for (const other of document.querySelectorAll('[data-source]'))
      other.setAttribute('aria-pressed', String(other === button));
    selected = null; frozenEnd = null; clearHover(); updatePanels(); display();
  };
}
const active = () => stores[source()];
const simTabVisible = () => !get('simulator').hidden;
const consoleOpen = () => ready && consoleExpanded && !document.hidden;
const canDrive = () => consoleOpen() && sim.running && sim.mode === 'manual' && !busy;
const canRig = () => consoleOpen() && !sim.rig_follow && !busy;

const aimProfile = setupAimProfile(get('aim-profile'), 'car', 'aim');
const systemPanel = setupSystem(get('system'));
const frontendProfile = setupFrontendProfile(get('frontend-profile'));
const showCalibration = setupCalibration();
const linkPanel = setupLink(get('link'));

// 页头参数文件栏：实车与仿真各用自己目录下的文件，页面内按钮与页头按钮走同一套动作
const configBar = setupConfigBar({
  source: () => source() === 'sim' ? 'sim' : 'car',
  handlers: { aim: aimProfile, frontend: frontendProfile, system: systemPanel },
  onChanged: async () => {
    updatePanels();
    const active = { aim: aimProfile, frontend: frontendProfile, system: systemPanel }[activePage()];
    await active?.reload?.();
    display();
  },
});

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

// 快捷控制台常驻浮窗：所有页面都能展开/收起，不再停靠到仿真页
function layoutConsole() {
  if (panel.parentElement !== document.body) document.body.append(panel);
  panel.classList.add('floating');
  panel.hidden = !ready || !consoleExpanded;
  get('open-console').hidden = !ready;
  get('open-console').setAttribute('aria-expanded', String(consoleExpanded));
  get('dock-sim').textContent = '收起';
  if (consoleExpanded) place();
}
function toggleConsole() {
  consoleExpanded = !consoleExpanded;
  clearControls(); layoutConsole(); display();
  (consoleExpanded ? get('dock-sim') : get('open-console')).focus({preventScroll: true});
}
get('open-console').onclick = get('dock-sim').onclick = toggleConsole;
addEventListener('keydown', event => {
  if (event.key === 'Escape' && consoleExpanded) toggleConsole();
});

function updatePanels() {
  const page = activePage();
  // 实车 / 仿真只属于自瞄后端：其余页按页面固定数据源
  // 实车 / 仿真切换常驻：参数文件与数据源在每一页都能切换
  aimProfile.show(page === 'aim' && ready);
  frontendProfile.show(page === 'frontend' && ready ? (sourceChoice === 'sim' ? 'sim' : 'live') : null);
  linkPanel.show(page === 'link' && ready, sourceChoice === 'sim' ? 'sim' : 'car');
  showCalibration(page === 'frontend' ? (sourceChoice === 'sim' ? 'sim' : 'live') : null);
  systemPanel.show(page === 'system');
  configBar.setPage(page);
  configBar.refresh();
}

const selectTab = tabs(get('workspace-tabs'), id => {
  get('page-title').textContent = get(id)?.textContent ?? id;
  try { history.replaceState(null, '', `#${get(id)?.id ?? id}`); } catch {}
  selected = null; frozenEnd = null; clearControls(); clearHover(); updatePanels(); layoutConsole(); display();
});
function clearControls() { drive.clear(); cameraStick.clear(); }

const viewKey = 'potential.observation.view.v2';
const windowKeys = {sim: 'window', live: 'liveWindow'};
const viewPreferences = {};
try {
  const saved = JSON.parse(localStorage.getItem(viewKey));
  for (const key of Object.values(windowKeys)) {
    if (['10', '30', '60'].includes(saved?.[key])) viewPreferences[key] = saved[key];
  }
} catch {}
const currentWindow = () => viewPreferences[windowKeys[source()]] ?? '30';
function visibleFrames() {
  const frames = active().frames;
  if (!frames.length) return frames;
  const end = frozenEnd ?? frames.at(-1).time;
  const start = end - Number(currentWindow());
  const from = frames.findIndex(frame => frame.time >= start - 1e-8);
  const to = frozenEnd === null ? frames.length : frames.findIndex(frame => frame.time > frozenEnd + 1e-8);
  return frames.slice(Math.max(from, 0), to < 0 ? frames.length : to);
}
get('view-window').onchange = () => {
  viewPreferences[windowKeys[source()]] = get('view-window').value;
  try { localStorage.setItem(viewKey, JSON.stringify(viewPreferences)); } catch {}
  clearHover();
  display();
};

async function sync(store) {
  const prefix = store === sim ? 'sim/session' : 'live/telemetry';
  const span = Number(currentWindow());
  const next = await request(`${prefix}?epoch=${store.epoch ?? -1}&since=${store.frames.at(-1)?.id ?? -1}&window=${span}`);
  const { frames: incoming, ...info } = next;
  if (store.epoch !== info.epoch) {
    store.frames = [];
    if (active() === store) { selected = null; frozenEnd = null; }
  }
  Object.assign(store, info);
  store.frames.push(...incoming);
  // 只留当前窗口；回看时额外保留冻结窗口，避免拖动过程中历史帧被挤掉（上限两倍窗口）
  const latest = store.frames.at(-1)?.time ?? 0;
  const anchor = active() === store && frozenEnd !== null ? Math.min(frozenEnd, latest) : latest;
  const cutoff = Math.max(anchor - span, latest - span * 2);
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
  if (!simTabVisible()) return;
  const frame = sim.frames.at(-1);
  if (frame) drawArena(get('arena'), frame, view, frame.camera, sim.arena);
}

function showControls() {
  if (!ready || !consoleExpanded) return;
  displayArena();
  const frame = sim.frames.at(-1);
  if (frame) {
    if (simTabVisible()) paintCamera('sim-camera', frame);
    const {width, height, hfov_deg} = frame.camera;
    get('sim-camera-details').textContent = `${width} × ${height} px · 水平 ${hfov_deg}°`;
    angleInputs.forEach((input, index) => { input.placeholder = degrees(frame.rig.pose_rad[index]).toFixed(2); });
  }
  get('rig-follow').setAttribute('aria-pressed', String(Boolean(sim.rig_follow)));
  get('rig-follow').disabled = !consoleOpen();
  get('approve-fire').setAttribute('aria-pressed', String(Boolean(sim.fire_approved)));
  get('approve-fire').disabled = !consoleOpen();
  get('clear-shots').disabled = !consoleOpen();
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
  if (!canvas || painted.get(canvas) === frame) return;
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

function displayFire(frames, frame, reviewing) {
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
    const base = frames[0]?.time ?? 0;
    button.type = 'button'; button.textContent = `${(item.time - base).toFixed(2)} s · ${text}`;
    button.onclick = () => seek(item.id);
    return button;
  }));
}

// ---- 实车画面：按时间戳与遥测对齐 ----
function drawLiveCanvas(canvas, frame, withBoxes, drawPlaceholder = true) {
  const ctx = canvas.getContext('2d');
  const bitmap = liveImage?.bitmap;
  if (bitmap) {
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width; canvas.height = bitmap.height;
    }
    ctx.drawImage(bitmap, 0, 0);
  } else {
    ctx.fillStyle = '#101418'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!drawPlaceholder) return;
    ctx.fillStyle = '#8b949e'; ctx.font = '14px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('未连接相机，等待画面', canvas.width / 2, canvas.height / 2);
    ctx.textAlign = 'left';
    return;
  }
  if (!withBoxes || !frame?.armors?.length) return;
  const scale = liveImage.scale || 1;
  ctx.lineWidth = 2; ctx.font = '13px sans-serif';
  for (const armor of frame.armors) {
    const points = armor.points ?? [];
    if (points.length < 4) continue;
    ctx.strokeStyle = armor.color === 'red' ? '#ff6b6b' : '#4fc3f7';
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath();
    points.forEach(([x, y], index) => {
      const px = x * scale, py = y * scale;
      if (index === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.closePath(); ctx.stroke();
    const [x, y] = points[0];
    ctx.fillText(`${armor.name ?? ''} ${(armor.confidence ?? 0).toFixed(2)}`, x * scale, y * scale - 6);
  }
}

async function fetchLiveImage() {
  if (liveImageFetching) return;
  liveImageFetching = true;
  try {
    const response = await fetch('api/live/image', {cache: 'no-store'});
    if (response.ok) {
      // 与遥测同源的时间戳：图像帧时刻，用来和数据对齐
      const frameTime = Number(response.headers.get('X-Frame-Time'));
      const bitmap = await createImageBitmap(await response.blob());
      const scale = Number(response.headers.get('X-Frame-Scale')) || 1;
      liveImage = {bitmap, time: Number.isFinite(frameTime) ? frameTime : null, scale};
    }
  } catch {}
  liveImageFetching = false;
}

// 取与画面最接近的遥测帧：图像有延迟时数据也跟着对齐到同一时刻
function frameAtImageTime(frames) {
  if (!frames.length) return null;
  if (liveImage?.time == null) return frames.at(-1);
  const t = liveImage.time - (live.start ?? 0);
  return nearestSample(frames, t) ?? frames.at(-1);
}

function displayLive() {
  const frames = visibleFrames();
  const frame = sample();
  const imageFrame = frameAtImageTime(frames);
  drawLiveCanvas(get('camera'), imageFrame ?? frame, false);
  drawLiveCanvas(get('front-camera'), imageFrame ?? frame, true);
  get('front-camera-empty').hidden = Boolean(liveImage?.bitmap);
  get('front-detections').textContent = imageFrame?.armor_num != null ? `${imageFrame.armor_num} 块装甲板` : '无观测';

  const reviewing = selected !== null;
  const status = `${reviewing ? '回看中 · ' : ''}${liveStatus[live.status] ?? '正在连接自瞄服务'}`;
  if (get('status').textContent !== status) get('status').textContent = status;
  get('signal').classList.toggle('active', live.status === 'live');
  get('telemetry').textContent = [frame?.device, frame?.fps != null && `${frame.fps.toFixed(0)} fps`,
    frame?.infer_ms != null && `推理 ${frame.infer_ms.toFixed(1)} ms`, frame?.loop_ms != null && `环路 ${frame.loop_ms.toFixed(1)} ms`]
    .filter(Boolean).join(' · ') || '等待实车数据';
  get('detections').textContent = imageFrame?.armor_num != null ? `${imageFrame.armor_num} 块装甲板` : '无观测';
  get('camera-empty').hidden = true;
  get('curve-source').textContent = '实车 · 有效指令 / IMU 反馈';
}

function display() {
  showControls();
  updateScatter();
  const page = activePage();
  const isSim = page === 'simulator';
  const frames = visibleFrames(), frame = sample();
  const reviewing = selected !== null;
  const plotState = {frames, selected: frame, reviewing};

  if (page === 'aim') {
    get('view-window').value = currentWindow();
    if (selected !== null && frames.length) selected = Math.max(selected, frames[0].id);
    prediction.draw({...plotState, emptyText: '等待观测器输出预测'});
    rigPlot.draw({...plotState, emptyText: '所选角度暂无上报值'});
    if (source() === 'sim') {
      if (frame) paintCamera('camera', frame);
      get('camera-empty').hidden = true;
      const simStatus = sim.error || (reviewing ? `回看中 · 仿真${sim.running ? '仍在运行' : '已暂停'}` : sim.running ? `实时仿真 · ${sim.fps} Hz` : '仿真已暂停');
      get('status').textContent = simStatus;
      get('signal').classList.toggle('active', Boolean(sim.running));
      get('telemetry').textContent = `平地场景 / ${frame?.source_hz ?? '—'} Hz · ${reviewing ? '历史帧' : '合成观测'}`;
      get('detections').textContent = frame?.armor_num != null ? `${frame.armor_num} 块装甲板` : '无观测';
      get('curve-source').textContent = `仿真 · ${frame?.rig.mode === 'follow' ? '跟随' : '手动'}设定 / 虚拟姿态`;
    } else {
      displayLive();
    }
    // 数据状态：己方 / 敌方颜色与上报弹速（实车取上报值，仿真取仿真设置值）
    const enemyColor = frame?.team_color;
    const ownColor = frame?.is_red != null
      ? (frame.is_red ? 'red' : 'blue')
      : {red: 'blue', blue: 'red'}[enemyColor] ?? null;
    const colorName = color => ({red: '红方', blue: '蓝方'})[color] ?? '未上报';
    get('team-self').textContent = colorName(ownColor);
    get('team-enemy').textContent = colorName(enemyColor);
    const reported = source() === 'sim' ? frame?.bullet_speed : frame?.bullet_speed_reported;
    get('bullet-speed').textContent = Number.isFinite(reported) ? `${reported.toFixed(1)} m/s` : '未上报';
    // 推理耗时：前端只显示前端耗时，后端显示前端 + 后端环路；仿真进程不做网络推理
    const simSource = source() === 'sim';
    const infer = simSource ? null : frame?.infer_ms;
    const loop = simSource ? null : frame?.loop_ms;
    get('infer-front').textContent = Number.isFinite(infer) ? infer.toFixed(1) : simSource ? '仿真无' : '未上报';
    get('infer-total').textContent = Number.isFinite(loop) ? loop.toFixed(1) : simSource ? '仿真无' : '未上报';
    get('infer-device').textContent = simSource ? '—' : (frame?.device ?? '未上报');
    const model = frame?.model;
    drawModel(get('model'), model, frame?.team_color);
    get('model-color').textContent = { red: '红方', blue: '蓝方' }[frame?.team_color] ?? '未上报';
    get('model-state').textContent = model ? '遥测估计' : '缺少状态';
    get('center').textContent = model ? model.slice(0, 3).map((value) => value.toFixed(2)).join(' / ') : '—';
    get('heading').textContent = model ? model[3].toFixed(3) : '—';
    get('radius').textContent = model ? `${model[4].toFixed(2)} / ${(model[4] + model[5]).toFixed(2)}` : '—';
    get('timeline').min = frames[0]?.time ?? 0; get('timeline').max = frames.at(-1)?.time ?? 0; get('timeline').value = frame?.time ?? get('timeline').max;
    const base = frames[0]?.time ?? 0;
    get('timeline').setAttribute('aria-valuetext', `${(Number(get('timeline').value) - base).toFixed(3)} s`);
    get('time').textContent = frame ? `${(frame.time - base).toFixed(2)} / ${(frames.at(-1).time - base).toFixed(2)} s` : '—';
    get('timeline').disabled = busy || frames.length < 2; get('return-live').disabled = busy || !reviewing;
  } else if (page === 'link') {
    // 下位机通信：IMU 姿态取当前数据源的帧（仿真取虚拟云台，实车取下位机上报）
    const store = sourceChoice === 'sim' ? sim : live;
    displayLink(store.frames.at(-1) ?? null, sourceChoice === 'sim' ? 'sim' : 'car');
  } else if (page === 'frontend') {
    displayLive();
    // 前端页只关心识别本身的耗时与设备
    const liveFrame = live.frames.at(-1);
    const armorText = liveFrame?.armor_num != null ? `${liveFrame.armor_num} 块装甲板` : '无观测';
    const inferText = Number.isFinite(liveFrame?.infer_ms) ? `推理 ${liveFrame.infer_ms.toFixed(1)} ms` : '推理 —';
    get('front-detections').textContent = `${armorText} · ${inferText} · ${liveFrame?.device ?? '—'}`;
    // 标定卡在同一个页面内，实时画面也在这里绘制
    drawLiveCanvas(get('cal-live'), liveImage?.time != null ? frameAtImageTime(visibleFrames()) : null, false, false);
    get('cal-live-empty').hidden = Boolean(liveImage?.bitmap);
  } else if (page === 'simulator') {
    const status = sim.error || (reviewing ? `回看中 · 仿真${sim.running ? '仍在运行' : '已暂停'}` : sim.running ? `实时仿真 · ${sim.fps} Hz` : '仿真已暂停');
    get('sim-unavailable').hidden = true;
    displayArena();
    if (frame) {
      paintCamera('sim-camera', frame);
      const {width, height, hfov_deg} = frame.camera;
      get('sim-camera-details').textContent = `${width} × ${height} px · 水平 ${hfov_deg}°`;
    }
    if (frames.length) displayFire(frames, frame, reviewing);
  }
}

function updateRigInputs() {
  for (const input of angleInputs) input.disabled = !canRig();
  get('rig-pad').setAttribute('aria-disabled', String(!canRig()));
}

// 弹着散布：视野 ±0.22 m，板面 0.14 × 0.125 m；命中绿、脱靶红，按仿真时间淡出
function drawScatter(canvas, impacts, now) {
  if (!canvas || !canvas.clientWidth) return;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  const ratio = devicePixelRatio;
  if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) {
    canvas.width = Math.round(W * ratio); canvas.height = Math.round(H * ratio);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.fillStyle = '#f4f7f5'; ctx.fillRect(0, 0, W, H);
  const view = 0.22, rW = 0.07, rH = 0.0625, pad = 8;
  const scale = Math.min((W - 2 * pad) / (2 * view), (H - 2 * pad) / (2 * view));
  const cx = W / 2, cy = H / 2;
  const toX = x => cx + x * scale, toY = y => cy - y * scale;
  ctx.fillStyle = '#e6ece8';
  ctx.fillRect(toX(-rW), toY(rH), 2 * rW * scale, 2 * rH * scale);
  ctx.strokeStyle = '#9db8ab'; ctx.lineWidth = 1;
  ctx.strokeRect(toX(-rW), toY(rH), 2 * rW * scale, 2 * rH * scale);
  ctx.strokeStyle = '#c3d4cb';
  ctx.beginPath(); ctx.moveTo(cx, toY(rH)); ctx.lineTo(cx, toY(-rH)); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(toX(-rW), cy); ctx.lineTo(toX(rW), cy); ctx.stroke();
  for (const [, lateral, vertical, t, hit] of impacts) {
    const alpha = 1 - (now - t) / SCATTER_FADE_S;
    if (alpha <= 0.03) continue;
    ctx.globalAlpha = Math.min(1, alpha);
    ctx.beginPath(); ctx.arc(toX(lateral), toY(vertical), 3.2, 0, Math.PI * 2);
    ctx.fillStyle = hit ? '#2c9b62' : '#d64545'; ctx.fill();
    ctx.strokeStyle = hit ? '#1b6b43' : '#8c2626'; ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function updateScatter() {
  if (!consoleExpanded) return;
  const totals = sim.shots?.totals, impacts = sim.shots?.impacts ?? [];
  drawScatter(get('scatter-canvas'), impacts, sim.frames.at(-1)?.time ?? 0);
  const done = totals ? totals.hits + totals.misses : 0;
  const rate = done ? ` · ${Math.round(100 * totals.hits / done)}%` : '';
  const output = get('scatter-totals');
  const text = totals ? `${totals.fired} 发 · 命中 ${totals.hits} · 脱靶 ${totals.misses}${rate}` : '—';
  if (output && output.textContent !== text) output.textContent = text;
}

async function poll() {
  try {
    if (busy) return;
    const now = performance.now();
    if (consoleOpen()) {
      const axes = canDrive() ? drive.axes() : [0, 0, 0];
      const key = axes.join(',');
      if (key !== lastCommand || (key !== '0,0,0' && now - lastDrive >= 100)) {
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
    else reads.push(sync(sim));
    if (consoleOpen() && source() !== 'sim') reads.push(sync(sim));
    await Promise.all(reads);
    if (!busy) display();
  } catch (error) { clearControls(); showConnectionError(`连接异常：${error.message}`); }
}
async function refresh() {
  polling = poll(); await polling;
  setTimeout(refresh, consoleOpen() || simTabVisible() ? 40 : 160);
}

function setBusy(value) {
  busy = value;
  const locked = value || !ready;
  for (const id of ['start', 'reset', 'team-color', 'translate', 'rotate', 'defaults']) get(id).disabled = locked;
  for (const button of [...modeButtons, ...configForms.map(group => group.querySelector('[type=submit]'))]) button.disabled = locked;
  for (const group of quickGroups) for (const input of group.querySelectorAll('input[name]')) input.disabled = locked;
  updateRigInputs();
  get('view-window').disabled = value;
  updatePanels();
  updateGtButtons();
  get('sim-layout').hidden = !ready;
  get('sim-unavailable').hidden = true;
  layoutConsole();
}
async function change(action, options = {}, status = get('rig-status')) {
  if (busy || !ready) return;
  clearControls(); setBusy(true);
  let failure;
  try {
    await Promise.all([flushQuick(), angleWrite, polling]);
    await post('sim/session', { action, ...options }); await sync(sim);
  } catch (error) { failure = error; }
  finally { setBusy(false); display(); if (failure) status.textContent = `操作失败：${failure.message}`; }
  return !failure;
}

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
get('rig-follow').onclick = async () => {
  if (await change('rig-mode', {enabled: !sim.rig_follow})) {
    get('rig-status').textContent = sim.rig_follow ? '跟随自瞄已启用' : '已恢复手动控制';
  }
};
get('start').onclick = () => change(sim.running ? 'pause' : 'start');
get('reset').onclick = () => change('reset');
get('clear-shots').onclick = () => change('clear-shots');
get('return-live').onclick = () => { selected = null; frozenEnd = null; clearHover(); display(); };
get('approve-fire').onclick = async () => {
  await change('approve-fire', {enabled: !sim.fire_approved});
  get('approve-fire').setAttribute('aria-pressed', String(Boolean(sim.fire_approved)));
};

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
    await post('live/cmd', { cmd: 'gimbal_test', ...params });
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
  try { await post('live/cmd', { cmd: 'gimbal_test', mode: 'off' }); } catch {}
}
if (gtStart) gtStart.onclick = startGimbalTest;
if (gtStop) gtStop.onclick = stopGimbalTest;

function seek(id) {
  if (busy) return;
  if (selected === null) frozenEnd = active().frames.at(-1)?.time ?? null;
  selected = id; clearHover(); display();
}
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
for (const id of ['arena', 'model', 'chart', 'rig-chart', 'fire-chart', 'front-camera', 'camera']) observer.observe(get(id));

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
    if (!consoleOpen() || busy || !target.name) return;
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
get('save-settings').onclick = async () => {
  const status = get('settings-status');
  try {
    const data = await post('sim/settings', {action: 'save'});
    status.textContent = `已保存到 ${data.path ?? 'configs/sim_settings.yaml'}`;
  } catch (error) {
    status.textContent = `保存失败：${error.message}`;
  }
};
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

async function prepareSim() {
  const settings = await request('sim/settings');
  defaults = settings.defaults;
  environmentDefaults = Object.fromEntries(Object.entries(defaults).filter(([key]) => !settings.rig_fields?.includes(key)));
  get('sim-origin').textContent = '默认值来自 configs/sim_settings.yaml';
  setupSettings(settings);
  setSettings(form, settings.current);
  get('settings-status').textContent = '';
  await sync(sim);
  ready = true;
}

try {
  await prepareSim();
  setBusy(false);
  // ?console=1 直接展开快捷控制台（自测与截图用）
  if (new URLSearchParams(location.search).get('console') === '1') { consoleExpanded = true; layoutConsole(); }
  // 深链接：#aim / #frontend / #simulator / #calibration / #system 直接打开对应页
  const target = document.querySelector(`[role=tab][aria-controls="${location.hash.slice(1)}"]`);
  if (target) { selectTab(target.id); scrollTo(0, 0); }
  updatePanels(); display(); refresh();
} catch (error) {
  // 仿真服务不可用时实车页面照常工作：只禁用仿真相关面板，继续轮询实车链路
  ready = true;
  get('sim-layout').hidden = true;
  get('sim-unavailable').hidden = false;
  get('sim-unavailable').textContent = `仿真不可用：${error.message}`;
  updatePanels(); layoutConsole(); display(); refresh();
}
