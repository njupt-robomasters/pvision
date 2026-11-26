import { drawArena, drawCamera, drawModel } from './scene.js';
import { channels, channelValue, historyPlot, nearestSample } from './chart.js';
import { cameraKeys, createDrive, vehicleKeys } from './drive.js';
import { rigChannels } from './rig_chart.js';
import { movablePanel } from './panel.js';
import { setupAimProfile } from './aim_profile.js';
import { setupSystem } from './system.js';
import { setupDiagnostics } from './diagnostics.js';
import { setupConfigBar } from './config_bar.js';
import { setEmpty } from './empty.js';
import { setupFrontendProfile } from './frontend_profile.js';
import { setupCalibration } from './calibration.js';
import { setupLink, displayLink } from './link.js';
import { setupGimbalTest } from './gimbal_test.js';
import { setupDelayTest } from './delay_test.js';
import { fireChannels } from './fire_chart.js';
import { readSettings, setupSettings, setSettings } from './settings.js';
import { createStream } from './stream.js';
import { request, post, tabs, useRealtime } from './workbench.js';

const get = (id) => document.getElementById(id);
// 前端异常直接显示在页面上，避免页面静默停摆没人发现
addEventListener('error', event => setCameraState(`前端错误：${event.message}`, 'off'));
addEventListener('unhandledrejection', event => setCameraState(`前端错误：${event.reason?.message ?? event.reason}`, 'off'));
const form = get('settings');
// 仿真参数走页头参数栏：应用改当前会话、保存写回文件、重新加载读回文件
// 仿真设置页只管应用：改动记进仿真实例内存，保存与重新加载走页头整份文件
const simPending = () => [...form.querySelectorAll('[name]')].filter(input => {
  const value = input.type === 'checkbox' ? input.checked : Number(input.value);
  return value !== sim.settings[input.name];
}).length;
const simulatorPanel = {
  dirty: () => simPending() > 0,
  pending: simPending,
  apply: () => change('patch-settings', {values: readSettings(form)}, get('config-status')),
};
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
let liveImage = null;
// 自瞄服务一直在跑，这里只描述车端数据与相机画面的状态
const liveStatus = { connecting: '正在连接车端', waiting: '已连接，等待数据', stale: '数据中断', live: '实车数据中', offline: '车端未连接' };
// 实时链路：仿真 / 实车遥测由服务端推送，实时命令走同一连接
const stream = createStream({
  sim: data => applySnapshot(sim, data),
  live: data => applySnapshot(live, data),
  image: applyImage,
  reconnect: () => {
    for (const store of [sim, live]) { store.frames = []; store.newest = null; }
    selected = null;
  },
  status: state => { if (state === 'offline') live.status = 'offline'; },
  error: (name, message) => { if (name === 'live') live.status = 'offline'; },
});
useRealtime(stream);
// 历史只在网页端积累：回看时停止记录、时间轴固定；打开网页与回到实时都从当前时刻重新记录
const HISTORY_SECONDS = 60;   // 250 Hz 下约 40 MB
let selected = null, ready = false, busy = false, pointer, polling, lastCommand = '0,0,0', lastDrive = 0;
// 曲线两种状态：实时跟随最新帧；暂停后窗口钉在 pausedAt，可自由缩放
let paused = false, pausedAt = null;
let gimbalTest = null;   // 云台响应测试面板，模块底部创建
let delayTest = null;    // IMU 与视觉延迟，同一页的第二张卡
let consoleExpanded = false;
let lastChromePage = null;
const SCATTER_FADE_S = 6;

// 页面即数据源入口：仿真页固定仿真；其余页由页头「实车 / 仿真」切换决定
const PAGES = ['aim', 'frontend', 'link', 'camera-cal', 'simulator', 'calibration', 'system'];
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
    selected = null; paused = false; pausedAt = null; clearHover(); resetPlots(); updatePanels(); display();
    // 换数据源才需要重读参数栏；切页签不重读，避免每次点页签都刷一次
    configBar.refresh();
  };
}
const active = () => stores[source()];
// 实车链路是否在推数据：云台测试、延迟标定、标定抓拍都要它，没连上只能看
const liveReady = () => live.status === 'live';
const simTabVisible = () => !get('simulator').hidden;
const consoleOpen = () => ready && consoleExpanded && !document.hidden;
const canDrive = () => consoleOpen() && sim.running && sim.mode === 'manual' && !busy;
const canRig = () => consoleOpen() && !sim.rig_follow && !busy;

const aimProfile = setupAimProfile(get('aim-profile'), 'real', 'aim');
const systemPanel = setupSystem(get('system'));
const frontendProfile = setupFrontendProfile(get('frontend-profile'));
const calibrationPage = setupCalibration({ready: liveReady});
const linkPanel = setupLink(get('link'));
// 诊断导出：自瞄后端页保存，系统设置页下载与清理
const diagnosticsPanel = setupDiagnostics({
  // 导出时长与曲线窗口一致：看的是哪一段，存的就是哪一段
  seconds: () => Number(currentWindow()), save: () => get('diag-save'), status: () => get('diag-status'),
  download: () => get('diag-download'),
  files: () => get('diag-files'), refresh: () => get('diag-refresh'),
  // 页面上下文：让之后读包的人（或 AI）知道当时在看什么
  context: () => ({
    page: activePage(), source: source(), window_s: Number(currentWindow()),
    paused, review_time_s: paused ? Number((pausedAt ?? 0).toFixed(3)) : null,
    channels: [...document.querySelectorAll('.picker button[aria-pressed="true"]')].map(button => button.textContent),
  }),
});

// 页头参数文件栏：实车与仿真各用自己目录下的文件，页面内按钮与页头按钮走同一套动作
const configBar = setupConfigBar({
  source: () => source() === 'sim' ? 'sim' : 'real',
  handlers: { aim: aimProfile, frontend: frontendProfile, link: linkPanel, simulator: simulatorPanel, 'camera-cal': calibrationPage },
  onChanged: async () => {
    updatePanels();
    const active = { aim: aimProfile, frontend: frontendProfile, link: linkPanel }[activePage()];
    await active?.reload?.();
    display();
  },
});

// 任何表单输入后重算页头按钮：没有新改动时「应用到内存」「保存到文件」置灰
document.addEventListener('input', () => configBar.sync());
document.addEventListener('change', () => configBar.sync());

const turns = [...document.querySelectorAll('[data-turn]')];
const drive = createDrive(get('pad'), vehicleKeys, canDrive, turns);
const cameraStick = createDrive(get('rig-pad'), cameraKeys, canRig);
const palette = ['#1766a1', '#13755b', '#985113', '#8240a0', '#ae4051', '#586099', '#53651b'];
// 三张图共用一个时间窗：缩放、拖动与回放光标同步
const plotView = {t0: null, t1: null};
function syncPlots() { [prediction, rigPlot, firePlot].forEach(plot => plot.sync?.()); }
// 图表滚轮：任何状态都以指针为中心缩放；缩回整窗时若在实时状态就吸附回最新帧
const chartLiveFull = () => { if (!paused) { resumeLive(); display(); } };
const prediction = historyPlot({canvas: get('chart'), picker: get('metric'), readings: get('metric-value'), clock: get('metric-time'), empty: get('chart-empty'), visibleFrames, seek, view: plotView, sync: syncPlots, onControl: () => true, onLiveFull: chartLiveFull, single: true,
  maxSpan: () => Number(currentWindow()),
  specs: Object.entries(channels).map(([key, spec], index) => ({...spec, key, color: palette[index], initial: key === 'spin_rad_s', read: frame => channelValue(frame, key)}))});
const rigPlot = historyPlot({canvas: get('rig-chart'), picker: get('rig-traces'), readings: get('rig-readings'), clock: get('rig-time'), empty: get('rig-chart-empty'), specs: rigChannels, visibleFrames, seek, view: plotView, sync: syncPlots, onControl: () => true, onLiveFull: chartLiveFull, single: true});
const firePlot = historyPlot({canvas: get('fire-chart'), picker: get('fire-traces'), readings: get('fire-readings'), clock: get('fire-time'), empty: get('fire-empty'), visibleFrames, seek, specs: fireChannels, view: plotView, sync: syncPlots, onControl: () => true, onLiveFull: chartLiveFull});
const clearHover = () => [prediction, rigPlot, firePlot].forEach(plot => plot.clearHover());
const resetPlots = () => [prediction, rigPlot, firePlot].forEach(plot => plot.reset?.());
const panel = get('quick-console');
const place = movablePanel(panel, get('move-sim'));

// 快捷控制台常驻浮窗：实车/仿真切换与仿真控制台只服务「自瞄后端」页，其他页面收起
function layoutConsole() {
  if (panel.parentElement !== document.body) document.body.append(panel);
  panel.classList.add('floating');
  const aimPage = activePage() === 'aim';
  panel.hidden = !ready || !consoleExpanded || !aimPage;
  get('open-console').hidden = !ready || !aimPage;
  get('open-console').setAttribute('aria-expanded', String(consoleExpanded));
  get('dock-sim').textContent = '收起';
  if (consoleExpanded && aimPage) place();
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
  // 实车 / 仿真切换常驻：参数文件与数据源在每一页都能切换
  aimProfile.show(page === 'aim' && ready);
  frontendProfile.show(page === 'frontend' && ready ? (sourceChoice === 'sim' ? 'sim' : 'live') : null);
  linkPanel.show(page === 'link' && ready, sourceChoice === 'sim' ? 'sim' : 'real');
  calibrationPage.show(page === 'camera-cal' ? (sourceChoice === 'sim' ? 'sim' : 'live') : null);
  systemPanel.show(page === 'system');
  configBar.setPage(page);
  // 仿真只在自瞄后端与仿真设置两页有数据，其余页选仿真时给出说明并停用页面里的按钮
  const notice = get('page-notice');
  if (notice) {
    const supported = page === 'aim' || page === 'simulator' || sourceChoice === 'live';
    notice.hidden = supported;
    notice.textContent = supported ? '' : '仿真暂不支持本页：本页只用实车数据，切回页头的「实车」后可用。';
  }
}

const TAB_KEY = 'potential.tab.v1';
const selectTab = tabs(get('workspace-tabs'), id => {
  get('page-title').textContent = get(id)?.textContent ?? id;
  try { localStorage.setItem(TAB_KEY, id); } catch {}
  selected = null; clearControls(); clearHover(); updatePanels(); layoutConsole(); display();
});
// 刷新后回到上次停留的页签；第一次打开落在自瞄前端
let rememberedTab = 'tab-front';
try { rememberedTab = localStorage.getItem(TAB_KEY) || rememberedTab; } catch {}
// URL 里的页签优先于上次停留的页签
const hashTarget = location.hash.slice(1);
const hashTab = hashTarget && get('workspace-tabs').querySelector(`[aria-controls="${hashTarget}"]`);
if (hashTab) rememberedTab = hashTab.id;
function clearControls() { drive.clear(); cameraStick.clear(); }

const viewKey = 'potential.pvision.view.v2';
const windowKeys = {sim: 'window', live: 'liveWindow'};
const viewPreferences = {};
try {
  const saved = JSON.parse(localStorage.getItem(viewKey));
  for (const key of Object.values(windowKeys)) {
    if (['10', '30', '60', '120'].includes(saved?.[key])) viewPreferences[key] = saved[key];
  }
} catch {}
const currentWindow = () => viewPreferences[windowKeys[source()]] ?? '30';
// 视野窗口按数据源分别记住，服务端按它裁剪推送的帧
for (const [name, key] of Object.entries(windowKeys)) stream.window(name, Number(viewPreferences[key] ?? '30'));
function visibleFrames() {
  const frames = active().frames;
  if (!frames.length) return frames;
  const span = Number(currentWindow());
  // 暂停后窗口右端钉在暂停时刻，回看时跟着光标走，右侧留一成余量
  const cursor = selected === null ? null : frames.find(frame => frame.id >= selected);
  const end = paused && pausedAt != null ? Math.min(pausedAt, frames.at(-1).time)
    : cursor ? Math.min(cursor.time + span * 0.1, frames.at(-1).time) : frames.at(-1).time;
  const start = end - span;
  const from = frames.findIndex(frame => frame.time >= start - 1e-8);
  const to = frames.findIndex(frame => frame.time > end + 1e-8);
  return frames.slice(Math.max(from, 0), to < 0 ? frames.length : to);
}
get('view-window').onchange = () => {
  viewPreferences[windowKeys[source()]] = get('view-window').value;
  try { localStorage.setItem(viewKey, JSON.stringify(viewPreferences)); } catch {}
  stream.window(source(), Number(get('view-window').value));
  clearHover();
  display();
};

// 遥测由服务端推送：按 epoch 判断换了一轮数据，其余帧追加到网页缓冲
function applySnapshot(store, info) {
  const { frames: incoming, ...rest } = info;
  const reset = store.epoch !== rest.epoch;
  Object.assign(store, rest);
  if (reset) {
    // 换了一轮数据：丢掉旧缓冲，从服务端最新一帧往后记
    store.frames = [];
    if (active() === store) { selected = null; paused = false; pausedAt = null; }
  }
  // 换了一轮只留服务端这一帧：相机预览与 3D 场地立刻有画面，缓冲从这一帧往后记
  const fresh = reset ? incoming.slice(-1) : incoming;
  // 最新帧单独存一份：回看不记录时，相机预览与状态栏仍要显示实时画面
  store.newest = fresh.at(-1) ?? store.newest ?? null;
  // 暂停期间照常记录：恢复实时后曲线连续，不留空洞
  store.frames.push(...fresh);
  const cutoff = (store.frames.at(-1)?.time ?? 0) - HISTORY_SECONDS;
  const first = store.frames.findIndex(frame => frame.time >= cutoff);
  if (first > 0) store.frames.splice(0, first);
}

function pauseHere() {
  if (paused) return;
  const frames = active().frames;
  paused = true;
  pausedAt = frames.at(-1)?.time ?? null;
  selected = frames.at(-1)?.id ?? null;
}
function resumeLive() {
  paused = false; pausedAt = null; selected = null;
  clearHover(); resetPlots();
}
function sample() {
  const store = active();
  if (selected !== null) return store.frames.find((frame) => frame.id >= selected);
  if (store === live && live.status !== 'live') return null;
  return store.newest ?? store.frames.at(-1) ?? null;
}

function displayArena() {
  if (!simTabVisible()) return;
  const frame = sim.newest ?? sim.frames.at(-1);
  if (frame) drawArena(get('arena'), frame, view, frame.camera, sim.arena);
}

function showControls() {
  if (!ready || !consoleExpanded) return;
  displayArena();
  const frame = sim.newest ?? sim.frames.at(-1);
  if (frame) {
    if (simTabVisible()) paintCamera('sim-camera', frame);
    const {width, height} = frame.camera;
    get('sim-camera-details').textContent = `${width} × ${height} · ${frame.source_hz ?? '—'} fps`;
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
  setCameraState(message, 'off');
  (get('rig-chart-empty').querySelector('b') ?? get('rig-chart-empty')).textContent = message;
  get('rig-chart-empty').hidden = false;
  get('config-status').textContent = message;
}

function paintCamera(id, frame) {
  const canvas = get(id);
  if (!canvas || painted.get(canvas) === frame) return;
  drawCamera(canvas, frame.camera, frame, sim.arena);
  painted.set(canvas, frame);
}

// 延迟标定的预览：用已经收到的这一帧，不额外订阅也不重复传输
function drawDelayPreview() {
  const canvas = get('delay-camera');
  if (!canvas) return;
  const bitmap = liveImage?.bitmap;
  const ctx = canvas.getContext('2d');
  if (bitmap) {
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width; canvas.height = bitmap.height;
    }
    ctx.drawImage(bitmap, 0, 0);
  } else {
    canvas.width = 640; canvas.height = 360;
    ctx.fillStyle = '#101418';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  setEmpty(get('delay-camera-empty'), live.status === 'live' ? 'ok' : live.status === 'offline' ? 'error' : 'warn');
  get('delay-camera-empty').hidden = Boolean(bitmap);
  delayTest.overlay(live.newest ?? null);
}

// 链路带宽：页头常显，顺便当连接指示——0 B/s 且未连接说明后端没通
function paintWireRate() {  const badge = get('wire-rate');
  if (!badge) return;
  const {rate, connected} = stream.stats();
  const text = connected
    ? `链路 ${rate >= 1024 * 1024 ? `${(rate / 1024 / 1024).toFixed(1)} MB/s` : `${Math.round(rate / 1024)} KB/s`}`
    : '链路 未连接';
  if (badge.textContent !== text) badge.textContent = text;
  badge.dataset.state = connected ? 'active' : 'off';
  paintImageRate(connected);
}

// 往返与画面分开显示：往返是链路真实双向延迟，画面是浏览器实际收到的帧率
function paintImageRate(connected) {
  const {fps, rtt, recent} = stream.imageStats();
  const rttBadge = get('rtt-rate');
  if (rttBadge) {
    const showRtt = connected && source() === 'live' && rtt != null;
    rttBadge.hidden = !showRtt;
    if (showRtt) {
      const text = `往返 ${Math.round(rtt * 1000)} ms`;
      if (rttBadge.textContent !== text) rttBadge.textContent = text;
      rttBadge.dataset.state = 'active';
    }
  }
  const badge = get('image-rate');
  if (!badge) return;
  const show = connected && source() === 'live' && recent;
  badge.hidden = !show;
  if (!show) return;
  const text = `画面 ${fps.toFixed(0)} fps`;
  if (badge.textContent !== text) badge.textContent = text;
  // 只分绿红：画面掉到 10 fps 以下才算异常，其他情况一律绿色
  const level = fps < 10 ? 'off' : 'active';
  if (badge.dataset.state !== level) badge.dataset.state = level;
}

const trackerStates = {lost: '丢失', detecting: '确认中', tracking: '跟踪', temp_lost: '暂失', switching: '切换'};

// 开火诊断只画仿真与实车都有的量：判定量来自 aim，命中结果只在仿真散布图里看
function displayFire(frames, frame, reviewing) {
  firePlot.draw({frames, selected: frame, reviewing, emptyText: '等待数据'});
  const shooting = frames.filter(item => item.aim?.shoot).length;
  // 只给窗口内开火占比：帧数对判断没有帮助
  get('fire-summary').textContent = frames.length ? `开火 ${(shooting / frames.length * 100).toFixed(0)}%` : '等待样本';
  const aim = frame?.aim;
  get('fire-current').textContent = aim ? `${trackerStates[aim.state] ?? aim.state} · ${selectionModes[aim.select_mode] ?? '—'}${aim.yaw_error_deg != null ? ` · 偏航误差 ${aim.yaw_error_deg.toFixed(2)}° / 容差 ${aim.tolerance_deg}°` : ''}${aim.shoot ? ' · 开火' : ''}` : '火控未输出';
}

// ---- 实车画面：按时间戳与遥测对齐 ----
// 预测的整车：四块装甲板投影框 + 外轮廓，虚线区别于实测框，标距离与转速
// EKF 预测的整车：四块装甲板按投影位置薄描边，中间不连线，避免画面杂乱
function drawPredicted(ctx, quads, scale) {
  const points = [];
  ctx.save();
  ctx.strokeStyle = 'rgba(96,128,120,.9)';
  ctx.fillStyle = 'rgba(96,128,120,.10)';
  ctx.lineWidth = 1.4;
  for (const quad of quads) {
    if (!Array.isArray(quad) || quad.length < 3) continue;
    if (quad.some(([x, y]) => Math.abs(x) > 6000 || Math.abs(y) > 6000)) continue;
    ctx.beginPath();
    quad.forEach(([x, y], index) => {
      const px = x * scale, py = y * scale;
      points.push([px, py]);
      if (index) ctx.lineTo(px, py); else ctx.moveTo(px, py);
    });
    ctx.closePath(); ctx.fill(); ctx.stroke();
  }
  // 四板中心一个实心点，标出整车位置，不画连线
  if (points.length >= 4) {
    const cx = points.reduce((sum, point) => sum + point[0], 0) / points.length;
    const cy = points.reduce((sum, point) => sum + point[1], 0) / points.length;
    ctx.beginPath(); ctx.arc(cx, cy, 3, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(96,128,120,.85)'; ctx.fill();
  }
  ctx.restore();
}

// 前端页只标一块装甲板：取 PnP 距离最近的那块，距离没解出来时退回置信度最高
function primaryArmor(frame) {
  const list = frame?.armors ?? [];
  if (!list.length) return null;
  return list.reduce((best, armor) => {
    const da = Number.isFinite(armor.distance) ? armor.distance : Infinity;
    const db = Number.isFinite(best.distance) ? best.distance : Infinity;
    if (da !== db) return da < db ? armor : best;
    return (armor.confidence ?? 0) > (best.confidence ?? 0) ? armor : best;
  });
}

// 装甲板颜色：红 / 蓝按队色，未亮（extinguish）用灰色，紫色单独一色
function armorColor(armor) {
  return {red: '#ff6b6b', blue: '#4fc3f7', extinguish: '#9aa4a0', purple: '#b07be0'}[armor?.color] ?? '#4fc3f7';
}

function drawLiveCanvas(canvas, frame, withBoxes, drawPlaceholder = true, single = false) {
  const ctx = canvas.getContext('2d');
  const bitmap = liveImage?.bitmap;
  if (bitmap) {
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width; canvas.height = bitmap.height;
    }
    ctx.drawImage(bitmap, 0, 0);
  } else {
    ctx.fillStyle = '#101418'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    return;
  }
  if (!withBoxes) return;
  const scale = liveImage.scale || 1;
  ctx.lineWidth = 2; ctx.font = '13px sans-serif';
  // 后端只标参与自瞄的装甲板：未亮的（extinguish）只在前端识别画面里看颜色
  const armors = single ? [primaryArmor(frame)].filter(Boolean)
    : (frame?.armors ?? []).filter(armor => armor.color !== 'extinguish');
  for (const armor of armors) {
    const points = armor.points ?? [];
    if (points.length < 4) continue;
    // 传统方法纠正前的网络角点：灰虚线画在下面，对比矫正后角点偏了多少
    const raw = armor.points_raw ?? [];
    if (raw.length >= 4) {
      ctx.save();
      ctx.setLineDash([3, 3]); ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(160,160,160,.9)';
      ctx.beginPath();
      raw.forEach(([x, y], index) => {
        const px = x * scale, py = y * scale;
        if (index === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      });
      ctx.closePath(); ctx.stroke(); ctx.restore();
    }
    ctx.strokeStyle = armorColor(armor);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath();
    points.forEach(([x, y], index) => {
      const px = x * scale, py = y * scale;
      if (index === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.closePath(); ctx.stroke();
    // 后端只画框；编号、置信度、PnP 距离只在识别画面里标，用于诊断
    if (single) {
      const [x, y] = points[0];
      const parts = [armor.name ?? ''];
      if (Number.isFinite(armor.confidence)) parts.push(armor.confidence.toFixed(2));
      if (Number.isFinite(armor.distance)) parts.push(`${armor.distance.toFixed(2)} m`);
      ctx.fillText(parts.join(' ').trim(), x * scale, y * scale - 6);
    }
  }
  if (!single && frame?.predicted_armors?.length) drawPredicted(ctx, frame.predicted_armors, scale, frame);
}

// 实车画面随遥测一起推送：二进制帧带图像帧时刻，用来和数据对齐
let imageSequence = 0;

// ROI：识别画面直接画裁剪结果，检测框同步平移到裁剪坐标系
function drawRoiCanvas(canvas, frame, single = false) {
  const roi = frontendProfile.roi?.();
  const bitmap = liveImage?.bitmap;
  if (!roi?.enabled || !bitmap) return;
  const scale = liveImage.scale || 1;
  const x = roi.x * scale, y = roi.y * scale;
  const width = (roi.width < 0 ? bitmap.width / scale - roi.x : roi.width) * scale;
  const height = (roi.height < 0 ? bitmap.height / scale - roi.y : roi.height) * scale;
  if (width < 8 || height < 8) return;
  if (canvas.width !== Math.round(width) || canvas.height !== Math.round(height)) {
    canvas.width = Math.round(width); canvas.height = Math.round(height);
  }
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, x, y, width, height, 0, 0, canvas.width, canvas.height);
  // 后端只标参与自瞄的装甲板：未亮的（extinguish）只在前端识别画面里看颜色
  const armors = single ? [primaryArmor(frame)].filter(Boolean)
    : (frame?.armors ?? []).filter(armor => armor.color !== 'extinguish');
  if (!armors.length) return;
  ctx.lineWidth = 2; ctx.font = '13px sans-serif';
  for (const armor of armors) {
    const points = armor.points ?? [];
    if (points.length < 4) continue;
    ctx.strokeStyle = armorColor(armor);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath();
    points.forEach(([px, py], index) => {
      const sx = px * scale - x, sy = py * scale - y;
      if (index === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    });
    ctx.closePath(); ctx.stroke();
    // 前端页标名称、置信度与 PnP 距离：这三个数看图看不出来
    const [fx, fy] = points[0];
    const parts = [armor.name ?? ''];
    if (Number.isFinite(armor.confidence)) parts.push(armor.confidence.toFixed(2));
    if (Number.isFinite(armor.distance)) parts.push(`${armor.distance.toFixed(2)} m`);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fillText(parts.join(' ').trim(), fx * scale - x, fy * scale - y - 6);
  }
}

async function applyImage(blob, header) {
  const sequence = ++imageSequence;
  const bitmap = await createImageBitmap(blob).catch(() => null);
  if (!bitmap || sequence !== imageSequence) return;  // 后到的旧帧不覆盖新帧
  liveImage = { bitmap, time: Number.isFinite(header.time) ? header.time : null, scale: header.scale || 1 };
  // 画面一到就重绘，不等 160 ms 的数据刷新，否则预览帧率被页面刷新周期卡住
  if (activePage() === 'aim' && source() === 'live') displayLive();
}

// 取与画面最接近的遥测帧：图像有延迟时数据也跟着对齐到同一时刻
function frameAtImageTime(frames) {
  if (!frames.length) return null;
  if (liveImage?.time == null) return frames.at(-1);
  const t = liveImage.time - (live.start ?? 0);
  return nearestSample(frames, t) ?? frames.at(-1);
}

// 画面左上角的状态条：帧率、推理耗时、分辨率、设备都写在这里，不再单独占一张数据卡
function hudText(frame) {
  const parts = [];
  if (Number.isFinite(frame?.fps) && frame.fps > 0) parts.push(`${frame.fps.toFixed(0)} fps`);
  if (Number.isFinite(frame?.infer_ms)) parts.push(`推理 ${frame.infer_ms.toFixed(1)} ms`);
  if (Number.isFinite(frame?.loop_ms)) parts.push(`环路 ${frame.loop_ms.toFixed(1)} ms`);
  const size = frame?.image_size;
  if (Array.isArray(size)) parts.push(`${size[0]}×${size[1]}`);
  else if (liveImage?.bitmap) parts.push(`${liveImage.bitmap.width}×${liveImage.bitmap.height}`);
  if (frame?.device) parts.push(frame.device);
  const roi = frontendProfile.roi?.();
  if (roi?.enabled) parts.push(`ROI ${roi.width < 0 ? '到右缘' : roi.width}×${roi.height < 0 ? '到下缘' : roi.height}`);
  return parts.join(' · ');
}
function paintHud(id, text) {
  const hud = get(id);
  if (!hud) return;
  hud.hidden = !text;
  if (hud.textContent !== text) hud.textContent = text;
}
function setCameraState(text, state) {
  const badge = get('camera-state');
  if (!badge) return;
  if (badge.textContent !== text) badge.textContent = text;
  badge.dataset.state = state ?? '';
}

function displayLive() {
  const frames = visibleFrames();
  const frame = sample();
  const imageFrame = frameAtImageTime(frames);
  const hasImage = Boolean(liveImage?.bitmap);
  const roi = frontendProfile.roi?.();
  drawLiveCanvas(get('camera'), imageFrame ?? frame, true);
  // 勾选 ROI 后，识别画面直接显示送进网络的那块区域；前端页只标一块，后端页看整车
  if (roi?.enabled && hasImage) drawRoiCanvas(get('front-camera'), imageFrame ?? frame, true);
  else drawLiveCanvas(get('front-camera'), imageFrame ?? frame, true, true, true);
  for (const id of ['camera-empty', 'front-camera-empty']) {
    const empty = get(id);
    setEmpty(empty, live.status === 'offline' ? 'error' : live.status === 'live' ? 'ok' : 'warn',
      live.status === 'offline' ? '车端未连接' : '等待画面',
      live.status === 'offline' ? '检查车端 pvision 是否在跑、网线是否插好' : '');
    empty.hidden = hasImage;
  }

  const reviewing = selected !== null;
  // 数据正常时只显示数字，链路异常时才占用徽标
  const showState = reviewing || live.status !== 'live';
  const badge = get('camera-state');
  if (badge) badge.hidden = !showState;
  if (showState) {
    const linkText = {stale: '数据中断', waiting: '等待数据', connecting: '连接中', offline: '车端断开'}[live.status] ?? '实时';
    setCameraState(`${reviewing ? '回看 · ' : ''}${linkText}`, live.status === 'offline' ? 'off' : '');
  }
  const hud = hudText(imageFrame ?? frame);
  paintHud('camera-hud', hud);
  paintHud('front-hud', hud);
  // 前端页徽标只放 PnP 距离，块数画面里看得见，推理时间 HUD 里已经有了
  const nearest = (imageFrame?.armors ?? []).reduce(
    (min, armor) => (Number.isFinite(armor.distance) ? Math.min(min, armor.distance) : min), Infinity);
  get('front-detections').textContent = Number.isFinite(nearest) ? `最近 ${nearest.toFixed(2)} m` : '无观测';
  get('curve-source').hidden = true;
}

function display() {
  showControls();
  updateScatter();
  paintWireRate();
  const page = activePage();
  // 页头「实车 / 仿真」只与自瞄后端页有关，切到别的页签时一起收起
  const sourceSwitch = document.querySelector('.source-switch');
  if (sourceSwitch) sourceSwitch.hidden = page !== 'aim';
  if (page !== lastChromePage) {
    lastChromePage = page;
    layoutConsole();
  }
  const isSim = page === 'simulator';
  const frames = visibleFrames(), frame = sample();
  const reviewing = paused;
  const plotState = {frames, selected: frame, reviewing};
  // 云台响应测试与当前页签无关：切到别的页面仍继续记录；两个测试只吃实车数据
  const testFrame = live.newest ?? live.frames.at(-1) ?? null;
  gimbalTest.sample(testFrame);
  delayTest.sample(testFrame);
  gimbalTest.refresh(liveReady());
  delayTest.refresh(liveReady());
  if (page === 'calibration') { gimbalTest.show(); delayTest.show(); drawDelayPreview(); }

  if (page === 'aim') {
    get('view-window').value = currentWindow();
    if (selected !== null && frames.length) selected = Math.max(selected, frames[0].id);
    prediction.draw({...plotState, emptyText: '等待数据'});
    rigPlot.draw({...plotState, emptyText: '等待数据'});
    if (frames.length) displayFire(frames, frame, reviewing);
    if (source() === 'sim') {
      if (frame) paintCamera('camera', frame);
      setEmpty(get('camera-empty'), sim.running ? 'ok' : 'warn', '等待画面', sim.running ? '' : '仿真已暂停，点「开始」继续');
      get('camera-empty').hidden = Boolean(frame);
      const simStatus = sim.error || (reviewing ? `回看中 · 仿真${sim.running ? '仍在运行' : '已暂停'}` : sim.running ? `实时仿真 · ${sim.fps} Hz` : '仿真已暂停');
      setCameraState(simStatus, sim.running ? 'active' : 'off');
      const {width, height} = frame?.camera ?? {};
      const hud = [Number.isFinite(frame?.source_hz) ? `${frame.source_hz} Hz` : null,
        width && height ? `${width}×${height}` : null, reviewing ? '历史帧' : '合成观测'].filter(Boolean).join(' · ');
      paintHud('camera-hud', hud);
      get('curve-source').hidden = false;
      get('curve-source').textContent = `仿真 · ${frame?.rig.mode === 'follow' ? '跟随' : '手动'}设定 / 虚拟姿态`;
    } else {
      displayLive();
    }
    // 测试期间云台指令来自测试信号，覆盖自瞄输出，曲线以测试为准
    if (gimbalTest.active()) {
      get('curve-source').hidden = false;
      get('curve-source').textContent = '云台测试 · 测试指令覆盖自瞄输出';
    }
    const model = frame?.model;
    drawModel(get('model'), model, frame?.team_color);
    // 徽标只显示有判断价值的状态：跟踪中 / 确认中 / 丢失 / 无遥测，颜色分绿黄红
    const tracker = frame?.aim?.state;
    const label = {lost: '丢失', detecting: '确认中', tracking: '跟踪中', temp_lost: '暂失', switching: '切换中'}[tracker]
      ?? (model ? '有目标' : '无目标');
    const level = !frame ? 'off' : tracker === 'tracking' ? 'active' : tracker === 'lost' ? 'off' : 'warn';
    // 跟踪正常时不占徽标，只在确认中 / 丢失 / 无遥测时提示
    const stateBadge = get('model-state');
    if (stateBadge) {
      stateBadge.hidden = level === 'active';
      stateBadge.textContent = frame ? label : '无遥测';
      stateBadge.dataset.state = level;
    }
    // 对方颜色与装甲板编号：一眼确认跟踪的是哪块板
    const team = {red: '红方', blue: '蓝方'}[frame?.team_color] ?? '—';
    get('model-color').textContent = frame ? team : '—';
    get('model-armor').textContent = frame?.aim?.target ? `#${frame.aim.target}` : '—';
    // 中心距离：车体系里目标中心到相机的直线距离，比 XYZ 三个数好判断远近距离
    get('center').textContent = model ? `${Math.hypot(model[0], model[1], model[2]).toFixed(2)} m` : '—';
    get('radius').textContent = model ? `${model[4].toFixed(2)} / ${(model[4] + model[5]).toFixed(2)} m` : '—';
    // 进度条按整段网页缓冲铺开，回看期间右端不动
    const buffer = active().frames, bufferEnd = buffer.at(-1)?.time ?? 0;
    get('timeline').min = buffer[0]?.time ?? 0; get('timeline').max = bufferEnd; get('timeline').value = frame?.time ?? bufferEnd;
    const base = buffer[0]?.time ?? 0;
    get('timeline').setAttribute('aria-valuetext', `${(Number(get('timeline').value) - base).toFixed(3)} s`);
    get('time').textContent = frame ? `${(frame.time - base).toFixed(2)} / ${(bufferEnd - base).toFixed(2)} s` : '—';
    get('timeline').disabled = busy || frames.length < 2;
    const playPause = get('play-pause');
    playPause.disabled = busy || !active().frames.length;
    playPause.textContent = paused ? '继续' : '暂停';
    playPause.setAttribute('aria-pressed', String(paused));
    playPause.title = paused ? '继续跟随最新帧' : '暂停：窗口钉在当前时刻，滚轮可缩放';
  } else if (page === 'link') {
    // 下位机通信：IMU 姿态取当前数据源的帧（仿真取虚拟云台，实车取下位机上报）
    const store = sourceChoice === 'sim' ? sim : live;
    displayLink(store.newest ?? store.frames.at(-1) ?? null, sourceChoice === 'sim' ? 'sim' : 'real');
  } else if (page === 'frontend') {
    displayLive();
    // 前端页只关心识别本身的耗时与设备
    const liveFrame = live.newest ?? live.frames.at(-1);
    const armorText = liveFrame?.armor_num != null ? `${liveFrame.armor_num} 块装甲板` : '无观测';
    const inferText = Number.isFinite(liveFrame?.infer_ms) ? `推理 ${liveFrame.infer_ms.toFixed(1)} ms` : '推理 —';
    get('front-detections').textContent = `${armorText} · ${inferText} · ${liveFrame?.device ?? '—'}`;
  } else if (page === 'camera-cal') {
    // 相机标定页：标定卡与实时画面都在这里绘制，方便对准棋盘格
    const hasImage = Boolean(liveImage?.bitmap);
    drawLiveCanvas(get('cal-live'), hasImage ? frameAtImageTime(visibleFrames()) : null, false, false);
    setEmpty(get('cal-live-empty'), live.status === 'live' ? 'ok' : 'error',
      live.status === 'live' ? '等待画面' : '车端未连接');
    get('cal-live-empty').hidden = hasImage;
  } else if (page === 'simulator') {
    const status = sim.error || (reviewing ? `回看中 · 仿真${sim.running ? '仍在运行' : '已暂停'}` : sim.running ? `实时仿真 · ${sim.fps} Hz` : '仿真已暂停');
    get('sim-unavailable').hidden = true;
    displayArena();
    setEmpty(get('sim-camera-empty'), sim.running ? 'ok' : 'warn', '等待画面', sim.running ? '' : '仿真已暂停，点「开始」继续');
    get('sim-camera-empty').hidden = Boolean(frame);
    if (frame) {
      paintCamera('sim-camera', frame);
      const {width, height} = frame.camera;
      get('sim-camera-details').textContent = `${width} × ${height} · ${frame.source_hz ?? '—'} fps`;
    }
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
  drawScatter(get('scatter-canvas'), impacts, (sim.newest ?? sim.frames.at(-1))?.time ?? 0);
  const done = totals ? totals.hits + totals.misses : 0;
  const rate = done ? ` · ${Math.round(100 * totals.hits / done)}%` : '';
  const output = get('scatter-totals');
  const text = totals ? `${totals.fired} 发 · 命中 ${totals.hits} · 脱靶 ${totals.misses}${rate}` : '—';
  if (output && output.textContent !== text) output.textContent = text;
}

async function poll() {
  try {
    if (busy) return;
    // 实车画面只在看实车时订阅，车端无人订阅时停止编码
    stream.watch({image: source() === 'live'});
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
  for (const id of ['start', 'reset', 'team-color', 'translate', 'rotate']) get(id).disabled = locked;
  for (const button of [...modeButtons, ...configForms.flatMap(group => [...group.querySelectorAll('[type=submit]')])]) button.disabled = locked;
  for (const group of quickGroups) for (const input of group.querySelectorAll('input[name]')) input.disabled = locked;
  updateRigInputs();
  get('view-window').disabled = value;
  updatePanels();
  gimbalTest?.refresh();
  delayTest?.refresh();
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
    await post('sim/session', { action, ...options });
    // 等下一次推送把新状态带回来，界面与状态文本才反映这次操作
    await stream.next('sim');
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
// 暂停=窗口钉在最后一帧、可自由缩放；再次点击继续跟随最新帧
get('play-pause').onclick = () => {
  if (paused) resumeLive(); else pauseHere();
  display();
};
get('approve-fire').onclick = async () => {
  await change('approve-fire', {enabled: !sim.fire_approved});
  get('approve-fire').setAttribute('aria-pressed', String(Boolean(sim.fire_approved)));
};

// ---- 云台测试：叠加阶跃/正弦并记录响应曲线；与延迟标定都只走实车 ----
gimbalTest = setupGimbalTest({ready: liveReady});
delayTest = setupDelayTest();
get('gt-clear').onclick = () => gimbalTest.reset();

// 拖动即回看：直接进入暂停态，按钮变成「继续」；滚轮再一滚回到实时
function seek(id) {
  if (busy) return;
  pauseHere();
  selected = id; clearHover(); display();
}
// 进度条覆盖整段网页缓冲，回看期间不随新帧移动
get('timeline').oninput = (event) => {
  const frames = active().frames;
  if (frames.length) seek(nearestSample(frames, event.target.valueAsNumber).id);
};
get('timeline').onkeydown = (event) => {
  const directions = {ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1};
  if (!Object.hasOwn(directions, event.key)) return;
  event.preventDefault();
  const frames = active().frames;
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
  // 仿真参数没有卡内状态位，提示统一走页头参数栏
  const status = get('config-status');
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

async function prepareSim() {
  const settings = await request('sim/settings');
  setupSettings(settings);
  setSettings(form, settings.current);
  await stream.next('sim');
  ready = true;
}

try {
  await prepareSim();
  setBusy(false);
  // ?console=1 直接展开快捷控制台（自测与截图用）
  if (new URLSearchParams(location.search).get('console') === '1') { consoleExpanded = true; layoutConsole(); }
  if (get(rememberedTab)?.getAttribute('role') === 'tab') selectTab(rememberedTab);
  updatePanels(); configBar.refresh(); display(); refresh();
} catch (error) {
  // 仿真服务不可用时实车页面照常工作：只禁用仿真相关面板，继续轮询实车链路
  ready = true;
  get('sim-layout').hidden = true;
  get('sim-unavailable').hidden = false;
  get('sim-unavailable').textContent = `仿真不可用：${error.message}`;
  // 仿真不可用时同样要落到 rememberedTab：只连车端时标定、系统等页面还得能进
  if (get(rememberedTab)?.getAttribute('role') === 'tab') selectTab(rememberedTab);
  updatePanels(); configBar.refresh(); layoutConsole(); display(); refresh();
}
