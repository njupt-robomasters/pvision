import {chartSample, drawSeries, nearestSample} from './observation_chart.js';
import {picker} from './workbench.js';

const get = id => document.getElementById(id);
const specs = [
  ['aim_rad', '自瞄期望', '#9e5226'], ['reference_rad', '手动指令', '#8357a2'],
  ['pose_rad', '实际姿态', '#147460'], ['error_rad', '跟踪误差', '#b44155'],
  ['imu_angles_rad', 'IMU 观测', '#4c68aa'],
];
const degrees = angle => angle * 180 / Math.PI;

function imuAngles(rig) {
  if (!rig?.imu) return rig?.imu_angles_rad;
  const [scalar, roll, pitch, yaw] = rig.imu.q_wxyz;
  return [Math.atan2(2 * (scalar * yaw + roll * pitch), 1 - 2 * (pitch ** 2 + yaw ** 2)),
    Math.asin(Math.min(1, Math.max(-1, 2 * (scalar * pitch - yaw * roll))))];
}

export function rigChart(visibleFrames, sample, seek, latest) {
  const canvas = get('rig-chart');
  const slider = get('rig-timeline');
  const toggles = new Map();
  let axis = 0, state;
  picker(get('rig-axis'), [['yaw', 'Yaw · 偏航'], ['pitch', 'Pitch · 俯仰']], 'yaw', value => {
    axis = Number(value === 'pitch'); draw(state);
  });
  for (const [key, label, color] of specs) {
    const button = document.createElement('button');
    button.textContent = label;
    button.style.setProperty('--trace', color);
    button.setAttribute('aria-pressed', 'true');
    button.onclick = () => { button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true')); draw(state); };
    toggles.set(key, button);
    get('rig-traces').append(button);
  }

  function value(frame, key) {
    const rig = frame?.rig;
    if (key === 'reference_rad' && rig?.mode !== 'manual') return;
    const values = key === 'imu_angles_rad' ? imuAngles(rig) : rig?.[key];
    if (Number.isFinite(values?.[axis])) return degrees(values[axis]);
  }

  function draw(next) {
    if (!next) return;
    state = next;
    const {isSim, store, reviewing} = state;
    const frames = visibleFrames(), frame = sample();
    for (const [key, button] of toggles) button.hidden = !isSim && key !== 'imu_angles_rad';
    const series = specs.filter(([key]) => !toggles.get(key).hidden && toggles.get(key).getAttribute('aria-pressed') === 'true')
      .map(([key, label, color]) => ({color, label, dash: key === 'imu_angles_rad' ? [4, 4] : [], read: item => value(item, key)}));
    get('rig-chart-empty').hidden = drawSeries(canvas, frames, frame, series);
    get('rig-chart-empty').textContent = !series.length ? '请选择曲线分量' : isSim ? '等待仿真样本' : '等待 UDP 姿态';
    get('curve-source').textContent = isSim ? `仿真 · ${store.rig_follow ? '跟随自瞄' : '手动'} · ${store.running ? '运行中' : '暂停'}` : '实车 UDP · 只读';
    get('rig-readings').replaceChildren(...series.map(({label, read, color}) => {
      const item = document.createElement('span'), measured = read(frame);
      item.style.color = color;
      item.textContent = `${label} ${Number.isFinite(measured) ? measured.toFixed(2) + '°' : '—'}`;
      return item;
    }));
    get('rig-sample-mode').textContent = frame ? `${frame.time.toFixed(3)} s · ${isSim ? (frame.rig.mode === 'follow' ? '跟随自瞄' : '手动') : 'UDP 接收时间'}${reviewing ? ' · 回看' : ''}` : '—';
    const imu = frame?.rig?.imu;
    get('imu-sample').textContent = imu ? `IMU ${imu.timestamp_s.toFixed(4)} s · q (w, x, y, z) ${imu.q_wxyz.map(value => value.toFixed(5)).join(' / ')}` : '';
    slider.min = frames[0]?.time ?? 0;
    slider.max = frames.at(-1)?.time ?? 0;
    slider.value = frame?.time ?? slider.max;
    slider.disabled = frames.length < 2;
    get('rig-latest').disabled = !reviewing;
  }

  slider.oninput = () => { const frames = visibleFrames(); if (frames.length) seek(nearestSample(frames, slider.valueAsNumber).id); };
  canvas.onclick = event => { const frames = visibleFrames(); if (frames.length) seek(chartSample(canvas, event.clientX, frames).id); };
  get('rig-latest').onclick = latest;
  return draw;
}
