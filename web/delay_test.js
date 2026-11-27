import { post } from './workbench.js';
import { setEmpty } from './empty.js';

// 视觉延迟：云台测试摆动期间，车端逐帧算画面角增量（相位相关），
// 网页把画面角速度与 IMU 偏航角速度做互相关，找图像相对 IMU 的滞后。
// 与云台测试同起同停：不点「开始」不采样、不拟合，只显示画面与说明。

const WINDOW_S = 20;      // 常驻曲线保留最近 20 s
const PAD = {left: 46, right: 12, top: 26, bottom: 24};
const FIT_EVERY_MS = 1500;  // 测试期间拟合周期，数值跟手
const FIT_SECONDS = 6;      // 拟合窗口

export function setupDelayTest() {
  const get = id => document.getElementById(id);
  const write = get('delay-write');
  const results = get('delay-results');
  const canvas = get('delay-chart');
  const empty = get('delay-chart-empty');
  const flowLabel = get('delay-flow');

  let online = false, running = false, result = null, timer = null;
  let series = [];          // {t, flow, imu}
  let previous = null;      // 上一帧的 (t, yaw)，用来求 IMU 偏航角速度

  const set = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };

  // 延迟标定只走实车：车端逐帧算 flow_rad，网页负责拟合与写盘
  function refresh(connected = online) {
    online = connected;
    if (write) write.disabled = !result;
    if (empty) {
      setEmpty(empty, online ? 'ok' : 'error', online ? '等待采样' : '车端未连接',
        running ? '' : '点「开始」后显示画面角速度与 IMU 偏航角速度');
      empty.hidden = series.length >= 2;
    }
  }

  function paint() {
    if (!results) return;
    if (!result) { results.hidden = true; return; }
    const rows = [
      ['图像滞后', `${(result.delay_s * 1000).toFixed(1)} ms`],
      ['相关系数', result.correlation.toFixed(3)],
      ['样本', `${result.samples} 对 · ${result.seconds.toFixed(1)} s`],
    ];
    results.replaceChildren(...rows.map(([name, value]) => {
      const div = document.createElement('div');
      const dt = document.createElement('dt'); dt.textContent = name;
      const dd = document.createElement('dd'); dd.textContent = value;
      div.append(dt, dd);
      return div;
    }));
    results.hidden = false;
    refresh();
  }

  // ---- 曲线与画面标注 ----
  // 车端的 flow_rad 是相邻两张图之间的角度增量，除以帧间隔就是画面角速度
  function yawOf(frame) {
    const q = frame?.rig?.imu?.q_wxyz;
    if (!q) return null;
    const [w, x, y, z] = q;
    return Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
  }

  function sample(frame) {
    if (!running || !frame || frame.time == null) return;
    const yaw = yawOf(frame);
    let imu = null;
    if (yaw != null && previous && frame.time > previous.t) {
      imu = Math.atan2(Math.sin(yaw - previous.yaw), Math.cos(yaw - previous.yaw)) / (frame.time - previous.t);
    }
    if (yaw != null) previous = {t: frame.time, yaw};
    const last = series.at(-1);
    if (last && frame.time <= last.t) return;
    const flowDelta = frame.flow_rad?.[0];
    let flow = null;
    if (Number.isFinite(flowDelta) && last) flow = flowDelta / Math.max(1e-3, frame.time - last.t);
    series.push({t: frame.time, flow, imu});
    while (series.length > 4 && series.at(-1).t - series[0].t > WINDOW_S) series.shift();
    paintFlow(frame);
    draw();
  }

  // 画面上标出这一帧的画面角速度：箭头长度表示大小，方向表示左右
  function paintFlow(frame) {
    if (!flowLabel) return;
    const delta = frame?.flow_rad?.[0];
    if (!Number.isFinite(delta)) { flowLabel.hidden = true; return; }
    const last = series.at(-1);
    flowLabel.hidden = false;
    const parts = [`画面 ${last?.flow == null ? '—' : last.flow.toFixed(2)} rad/s`,
                   `IMU ${last?.imu == null ? '—' : last.imu.toFixed(2)} rad/s`];
    set(flowLabel, parts.join(' · '));
  }

  // 在预览画布上叠加箭头：调用方负责先把画面画上去
  function overlay(frame) {
    const el = get('delay-camera');
    const delta = frame?.flow_rad?.[0];
    if (!el || !Number.isFinite(delta)) return;
    const ctx = el.getContext('2d');
    const width = el.width, height = el.height;
    const rate = series.at(-1)?.flow ?? delta;
    const length = Math.max(-1, Math.min(1, rate / 2)) * width * 0.3;
    const cx = width / 2, cy = height * 0.82;
    ctx.save();
    ctx.strokeStyle = '#c7f785'; ctx.fillStyle = '#c7f785'; ctx.lineWidth = Math.max(3, width / 240);
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + length, cy); ctx.stroke();
    const direction = length >= 0 ? 1 : -1;
    ctx.beginPath();
    ctx.moveTo(cx + length, cy);
    ctx.lineTo(cx + length - direction * Math.max(10, width / 60), cy - Math.max(6, width / 140));
    ctx.lineTo(cx + length - direction * Math.max(10, width / 60), cy + Math.max(6, width / 140));
    ctx.closePath(); ctx.fill();
    ctx.restore();
  }

  function draw() {
    if (!canvas) return;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = devicePixelRatio;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const usable = series.filter(point => point.flow != null || point.imu != null);
    if (empty) empty.hidden = usable.length >= 2;
    if (usable.length < 2) return;
    const start = series[0].t, end = series.at(-1).t;
    const span = Math.max(1, end - start);
    const values = usable.flatMap(point => [point.flow, point.imu]).filter(Number.isFinite);
    const peak = Math.max(0.2, ...values.map(Math.abs));
    const left = PAD.left, right = width - PAD.right, top = PAD.top, bottom = height - PAD.bottom;
    const x = t => left + (right - left) * (t - start) / span;
    const y = v => (top + bottom) / 2 - (bottom - top) / 2 * v / peak;

    ctx.strokeStyle = '#e2ebe6'; ctx.lineWidth = 1;
    ctx.fillStyle = '#537365'; ctx.font = '11px Consolas, monospace'; ctx.textAlign = 'right';
    for (const value of [peak, peak / 2, 0, -peak / 2, -peak]) {
      const py = y(value);
      ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(right, py); ctx.stroke();
      ctx.fillText(`${value.toFixed(2)}`, left - 6, py + 4);
    }
    ctx.textAlign = 'right'; ctx.fillText(`${span.toFixed(0)} s`, right, height - 6);

    const line = (read, color) => {
      ctx.beginPath();
      let previous = false;
      for (const point of series) {
        const value = read(point);
        if (!Number.isFinite(value)) { previous = false; continue; }
        const px = x(point.t), py = y(value);
        if (previous) ctx.lineTo(px, py); else { ctx.moveTo(px, py); previous = true; }
      }
      ctx.strokeStyle = color; ctx.lineWidth = 1.7; ctx.stroke();
    };
    line(point => point.flow, '#985113');
    line(point => point.imu, '#1766a1');

    ctx.textAlign = 'left'; ctx.font = '11px Consolas, monospace';
    ctx.fillStyle = '#985113'; ctx.fillText('— 画面角速度', left + 4, top - 10);
    ctx.fillStyle = '#1766a1'; ctx.fillText('— IMU 偏航角速度', left + 100, top - 10);
  }

  async function fit(final = false) {
    try {
      result = await post('live/delay-fit', {seconds: FIT_SECONDS, limit: 0.2});
      paint();
    } catch (error) {
      if (final) set(results ? document.querySelector('#delay-results') : null, '');
    }
  }

  // 云台测试点开始：打开车端光流并每 1.5 s 拟合一次
  async function begin() {
    running = true; result = null; series = []; previous = null;
    paint(); draw();
    try { await post('live/delay-flow', {on: true}); } catch {}
    clearInterval(timer);
    timer = setInterval(() => fit(false), FIT_EVERY_MS);
  }

  // 云台测试点停止：关掉光流，做最后一次拟合
  async function finish() {
    if (!running) return;
    running = false;
    clearInterval(timer); timer = null;
    try { await post('live/delay-flow', {on: false}); } catch {}
    await fit(true);
    draw(); refresh();
  }

  async function writeConfig() {
    if (!result) return;
    try {
      const data = await post('live/delay-write', {value: result.delay_s});
      set(document.querySelector('#gt-verdict'), data.applied
        ? `已写入 ${data.path} 的 image_delay_s = ${data.value}，车端已按新值重建自瞄`
        : `已写入 ${data.path} 的 image_delay_s = ${data.value}，车端未连接，重载配置后生效`);
    } catch (error) {
      set(document.querySelector('#gt-verdict'), `写入失败：${error.message}`);
    }
  }

  if (write) write.onclick = writeConfig;
  window.addEventListener('resize', draw);
  refresh();

  return {
    sample,
    overlay,
    begin,
    finish,
    refresh,
    show() { draw(); },
    reset() {
      result = null; running = false; clearInterval(timer); timer = null;
      series = []; previous = null;
      paint(); draw(); refresh();
    },
  };
}
