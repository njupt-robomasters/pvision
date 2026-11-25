import {chartSample, drawSeries, nearestSample} from './observation_chart.js';
import {picker, reflectSource, request, selectSource} from './workbench.js';

const get = id => document.getElementById(id);
const source = get('source');
const specs = [ ['reference_rad', '测试指令', '#9e5226'], ['pose_rad', '仿真姿态', '#147460'], ['imu_angles_rad', 'IMU 观测', '#4c68aa'] ];
let axis = 0, epoch = -1, frames = [], selected = null, version = 0, status = '正在连接';
const visible = new Set(specs.map(([key]) => key));

function imuAngles(rig) {
  if (!rig?.imu) return rig?.imu_angles_rad;
  const [scalar, roll, pitch, yaw] = rig.imu.q_wxyz;
  return [Math.atan2(2 * (scalar * yaw + roll * pitch), 1 - 2 * (pitch ** 2 + yaw ** 2)),
    Math.asin(Math.min(1, Math.max(-1, 2 * (scalar * pitch - yaw * roll))))];
}

function draw() {
  const live = source.value === 'live';
  const latest = frames.at(-1);
  const frame = frames.length && selected !== null ? nearestSample(frames, selected) : live && status !== '正在接收' ? null : latest;
  const active = specs.filter(([key]) => (key === 'imu_angles_rad' || !live) && visible.has(key));
  const series = active.map(([key, label, color]) => ({color, label, read: item => item?.rig?.[key]?.[axis]}));
  get('chart-empty').hidden = drawSeries(get('chart'), frames, frame, series);
  get('chart-empty').textContent = !active.length ? '请选择曲线' : live ? '等待遥测提供所选姿态' : '等待仿真样本';
  get('status').textContent = `${live ? '实车只读' : '仿真'} · ${status}${selected !== null ? ' · 回看' : ''}`;
  get('readings').replaceChildren(...series.map(({label, read, color}) => {
    const item = document.createElement('span'), value = read(frame);
    item.style.color = color; item.textContent = `${label}　${Number.isFinite(value) ? value.toFixed(4) + ' rad' : '—'}`; return item;
  }));
  const slider = get('timeline'); slider.disabled = frames.length < 2;
  slider.min = frames[0]?.time ?? 0; slider.max = latest?.time ?? 0; slider.value = frame?.time ?? slider.max;
  get('latest').disabled = selected === null;
  const imu = frame?.rig?.imu;
  get('imu').textContent = imu ? `IMU ${imu.timestamp_s.toFixed(4)} s　·　q (w, x, y, z)　${imu.q_wxyz.map(value => value.toFixed(5)).join(' / ')}` : live && frame ? 'UDP 帧按接收时间排列；当前帧无带时间戳的四元数' : '—';
}

function modeChanged() {
  version++; epoch = -1; frames = []; selected = null; status = '正在连接';
  reflectSource(source.value);
  get('legend').replaceChildren();
  for (const [key, label, color] of specs) {
    if (source.value === 'live' && key !== 'imu_angles_rad') continue;
    const button = document.createElement('button'); button.textContent = label; button.style.setProperty('--trace', color);
    button.setAttribute('aria-pressed', visible.has(key));
    button.onclick = () => { if (visible.has(key)) visible.delete(key); else visible.add(key); button.setAttribute('aria-pressed', visible.has(key)); draw(); };
    get('legend').append(button);
  }
  get('hint').textContent = source.value === 'live' ? '只读显示源端上报的 IMU 姿态。仿真姿态和手动测试指令仅在仿真模式显示。' : '在观测台浮窗设置 yaw / pitch，开始仿真后可在这里对照三条曲线。离开页面不影响正在运行的会话。';
  draw();
}

async function poll() {
  const current = version, sim = source.value === 'sim';
  try {
    const data = await request(`${sim ? 'session' : 'telemetry'}?epoch=${epoch}&since=${frames.at(-1)?.id ?? -1}`);
    if (current !== version) return;
    if (data.epoch !== epoch) { epoch = data.epoch; frames = []; selected = null; }
    for (const item of data.frames) {
      if (item.rig) item.rig.imu_angles_rad = imuAngles(item.rig);
      frames.push({id: item.id, time: item.time, rig: item.rig});
    }
    const cutoff = (frames.at(-1)?.time ?? 0) - 30;
    const first = frames.findIndex(frame => frame.time >= cutoff);
    frames.splice(0, Math.max(first, frames.length - (data.history_samples ?? 4096), 0));
    status = sim ? data.error || (data.running ? '运行中' : '已暂停') : ({live: '正在接收', stale: '已断流', waiting: '等待 UDP'}[data.status] ?? '未启用');
  } catch (error) { if (current === version) status = `连接失败：${error.message}`; }
  finally { if (current === version) draw(); setTimeout(poll, 100); }
}
picker(get('axis'), [['yaw', 'Yaw · 偏航'], ['pitch', 'Pitch · 俯仰']], 'yaw', value => { axis = Number(value === 'pitch'); draw(); });
get('timeline').oninput = event => { selected = event.target.valueAsNumber; draw(); };
get('chart').onclick = event => { if (frames.length) { selected = chartSample(get('chart'), event.clientX, frames).time; draw(); } };
get('latest').onclick = () => { selected = null; draw(); };
source.onchange = modeChanged;
new ResizeObserver(draw).observe(get('chart'));
try { selectSource(source, await request('sources')); modeChanged(); poll(); }
catch (error) { get('status').textContent = error.message; }
