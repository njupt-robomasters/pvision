import { post } from './workbench.js';
import { setEmpty } from './empty.js';

// 云台响应测试：叠加阶跃或正弦，记录指令角与实际角，测完自动给出指标
// 数据来自遥测帧 rig.setpoint_rad（测试指令）与 rig.pose_rad（云台实际角）

const DEG = 180 / Math.PI;
const LIVE_SECONDS = 60;   // 常驻曲线保留最近 60 s，够看整段阶跃与扫频

export function setupGimbalTest({ready, onRun = () => {}}) {
  const get = id => document.getElementById(id);
  const form = get('gimbal-test-form');
  const start = get('gt-start');
  const stop = get('gt-stop');
  const status = get('gt-status');
  const canvas = get('gt-chart');
  const empty = get('gt-empty');

  let online = false, running = false, params = null, samples = [], results = null, metrics = null;

  // 云台测试只走实车：车端 DebugLink 的 gimbal_test 指令
  const send = params => post('live/cmd', {cmd: 'gimbal_test', ...params});

  const set = (id, text) => { const el = get(id); if (el && el.textContent !== text) el.textContent = text; };

  // 按钮与徽标随连接状态和测试状态一起刷新：没连上就只能看，不能开始
  function refresh(connected = online) {
    online = connected;
    if (start) {
      start.disabled = !online || running;
      start.dataset.running = String(running);
    }
    if (stop) stop.disabled = !running;
  }

  // 连接断开时立刻收尾，避免按时长算出一段没有样本的假结果
  function interrupt() {
    if (!running) return;
    running = false;
    onRun(false);
    set('gt-status', '连接已断开，测试停止');
    refresh();
  }

  function readParams() {
    if (!form) return null;
    const f = form.elements;
    return {
      mode: f.mode.value, axis: f.axis.value,
      amplitude_deg: parseFloat(f.amplitude_deg.value),
      frequency_hz: parseFloat(f.frequency_hz.value),
    };
  }

  async function begin() {
    if (!online || running) return;
    const next = readParams();
    if (!next || !Number.isFinite(next.amplitude_deg) || !Number.isFinite(next.frequency_hz)) return;
    params = next; samples = []; results = null; metrics = null; view = null; hover = null; running = true;
    refresh();
    const modeName = params.mode === 'square' ? '方波' : '正弦';
    set('gt-status', `${params.axis === 'yaw' ? '偏航' : '俯仰'} · ${modeName} ±${params.amplitude_deg}° ${params.frequency_hz} Hz，点「停止」出结果`);
    paintResults(); draw();
    try {
      await send({...params});
      onRun(true);
    } catch (error) {
      running = false; refresh();
      set('gt-status', `启动失败：${error.message}`);
    }
  }

  async function finish() {
    if (!running) return;
    running = false; refresh();
    onRun(false);
    compute();
    set('gt-status', results ? '已停止，结果见下方指标' : '已停止，样本不足，无法给出结果');
    draw();
    try { await send({mode: 'off'}); } catch {}
  }

  // 每帧采样：指令角取遥测下发的设定值，实际角取云台姿态
  // 不测的时候也一直记，曲线常驻显示当前响应；开始测试时清空，只算这一次
  function sample(frame) {
    if (!frame) return;
    const index = (params?.axis ?? form?.elements.axis.value) === 'pitch' ? 1 : 0;
    const pose = frame.rig?.pose_rad?.[index];
    const command = frame.rig?.setpoint_rad?.[index];
    if (!Number.isFinite(pose) || !Number.isFinite(command)) return;
    const last = samples.at(-1);
    if (last && frame.time <= last.t) return;   // 同一帧不重复采样
    samples.push({t: frame.time, pose: pose * DEG, command: command * DEG});
    // 常驻曲线只留最近 LIVE_SECONDS，回看区间靠拖动查看
    const cutoff = frame.time - LIVE_SECONDS;
    while (samples.length > 2 && samples[0].t < cutoff) samples.shift();
    draw();
  }

  // 方波 / 正弦：互相关求纯延迟，二阶差分求最大角加速度，峰峰值比求幅值比
  function compute() {
    results = null; metrics = null;
    if (samples.length < 12) return;
    const axisName = params.axis === 'yaw' ? '偏航' : '俯仰';
    const modeName = params.mode === 'square' ? '方波' : '正弦';
    const elapsed = samples.at(-1).t - samples[0].t;
    const delay = correlationDelay(samples, 0.3);
    const accel = maxAcceleration(samples);
    const ratio = amplitudeRatio(samples);
    metrics = {delay, accel, ratio};
    results = [
      ['轴 / 波形', `${axisName} ${modeName} ±${params.amplitude_deg}° ${params.frequency_hz} Hz`],
      ['纯延迟', Number.isFinite(delay) ? `${(delay * 1000).toFixed(0)} ms` : '—'],
      ['最大角加速度', Number.isFinite(accel) ? `${accel.toFixed(0)} °/s²` : '—'],
      ['幅值比', Number.isFinite(ratio) ? ratio.toFixed(3) : '—'],
      ['采样', `${samples.length} 帧 · ${elapsed.toFixed(2)} s`],
    ];
    paintResults();
  }

  // 把指令序列向前挪 lag 秒后与实际角逐点比较，均方误差最小处就是纯延迟
  function correlationDelay(list, maxLag) {
    const step = 0.004;
    let best = null;
    for (let lag = 0; lag <= maxLag + 1e-9; lag += step) {
      let sum = 0, count = 0;
      for (const s of list) {
        const target = commandAt(list, s.t - lag);
        if (target == null) continue;
        sum += (s.command - target) ** 2;
        count++;
      }
      if (count < 8) continue;
      const error = sum / count;
      if (!best || error < best.error) best = {lag, error};
    }
    return best ? best.lag : NaN;
  }

  function commandAt(list, time) {
    if (!list.length || time < list[0].t || time > list.at(-1).t) return null;
    let lo = 0, hi = list.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (list[mid].t <= time) lo = mid; else hi = mid;
    }
    const a = list[lo], b = list[hi], span = b.t - a.t;
    return span <= 0 ? a.command : a.command + (b.command - a.command) * (time - a.t) / span;
  }

  // 不等距样本的二阶差分；传感器噪声用相邻三点平均压一下
  function maxAcceleration(list) {
    let peak = 0;
    for (let i = 1; i < list.length - 1; i++) {
      const dt0 = list[i].t - list[i - 1].t, dt1 = list[i + 1].t - list[i].t;
      if (dt0 <= 0 || dt1 <= 0) continue;
      const a = 2 * ((list[i + 1].pose - list[i].pose) / dt1 - (list[i].pose - list[i - 1].pose) / dt0) / (dt0 + dt1);
      peak = Math.max(peak, Math.abs(a));
    }
    return peak;
  }

  function amplitudeRatio(list) {
    const from = list[0].t, to = list.at(-1).t;
    const tail = list.filter(s => s.t >= from + (to - from) * 0.3);
    if (tail.length < 4) return NaN;
    const span = key => Math.max(...tail.map(s => s[key])) - Math.min(...tail.map(s => s[key]));
    const command = span('command'), pose = span('pose');
    return command > 1e-6 ? pose / command : NaN;
  }

  function paintResults() {
    const list = get('gt-results');
    if (!list) return;
    const rows = results ?? [];
    list.replaceChildren(...rows.map(([name, value]) => {
      const div = document.createElement('div');
      const dt = document.createElement('dt'); dt.textContent = name;
      const dd = document.createElement('dd'); dd.textContent = value;
      div.append(dt, dd);
      return div;
    }));
    list.hidden = rows.length === 0;
    paintVerdict();
  }

  function paintVerdict() {
    const output = get('gt-verdict');
    if (!output) return;
    if (!results || !metrics) {
      output.textContent = '点「开始」后云台在当前姿态上按波形摆动，点「停止」给出延迟与最大角加速度。';
      return;
    }
    const axisName = params.axis === 'yaw' ? '偏航' : '俯仰';
    const modeName = params.mode === 'square' ? '方波' : '正弦';
    const lag = Number.isFinite(metrics.delay) ? `${(metrics.delay * 1000).toFixed(0)} ms` : '未测出';
    const accel = Number.isFinite(metrics.accel) ? `${metrics.accel.toFixed(0)} °/s²` : '未测出';
    output.textContent = `${axisName}${modeName}：纯延迟 ${lag}，最大角加速度 ${accel}。`
      + '延迟明显大于自瞄外推里的延迟补偿时，先查下位机跟随与滤波。';
  }

  function fmt(value, digits) {
    return Number.isFinite(value) ? value.toFixed(digits) : '—';
  }

  // ---- 曲线：常驻全段，拖动平移、滚轮缩放、悬停读数、双击回全段 ----
  const PAD = {left: 46, right: 12, top: 26, bottom: 24};
  let view = null;   // 可见时间窗 {start, span}；null 表示全段
  let hover = null;  // 悬停时刻
  let drag = null;

  const fullRange = () => ({start: samples[0]?.t ?? 0, span: Math.max(0.5, (samples.at(-1)?.t ?? 0) - (samples[0]?.t ?? 0))});
  function window() {
    const full = fullRange();
    if (!view) return full;
    const span = Math.min(view.span, full.span);
    return {start: Math.max(full.start, Math.min(view.start, full.start + full.span - span)), span};
  }
  function position(clientX) {
    const rect = canvas.getBoundingClientRect();
    const r = window();
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left - PAD.left) / Math.max(1, rect.width - PAD.left - PAD.right)));
    return r.start + fraction * r.span;
  }
  function nearest(time) {
    return samples.reduce((best, s) => Math.abs(s.t - time) < Math.abs(best.t - time) ? s : best, samples[0]);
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
    if (empty) setEmpty(empty, online ? 'ok' : 'error', online ? '等待采样' : '车端未连接');
    if (samples.length < 2) { if (empty) empty.hidden = false; return; }
    if (empty) empty.hidden = true;

    const r = window();
    const left = PAD.left, right = width - PAD.right, top = PAD.top, bottom = height - PAD.bottom;
    const shown = samples.filter(s => s.t >= r.start - r.span * 0.01 && s.t <= r.start + r.span * 1.01);
    const values = (shown.length ? shown : samples).flatMap(s => [s.pose, s.command]);
    const low = Math.min(...values), high = Math.max(...values);
    const span = Math.max(0.5, high - low), base = low - span * 0.12;
    const x = (t) => left + (right - left) * (t - r.start) / r.span;
    const y = (v) => bottom - (bottom - top) * (v - base) / (span * 1.24);

    ctx.strokeStyle = '#e2ebe6'; ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const value = base + span * 1.24 * i / 4;
      const py = y(value);
      ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(right, py); ctx.stroke();
      ctx.fillStyle = '#537365'; ctx.font = '11px Consolas, monospace'; ctx.textAlign = 'right';
      ctx.fillText(`${value.toFixed(1)}°`, left - 6, py + 4);
    }
    // 横轴按测试起点算相对时间，放大后也读得懂
    const origin = samples[0].t;
    ctx.fillStyle = '#537365'; ctx.textAlign = 'left'; ctx.font = '11px Consolas, monospace';
    ctx.fillText(`${(r.start - origin).toFixed(1)} s`, left, height - 6);
    ctx.textAlign = 'right'; ctx.fillText(`${(r.start + r.span - origin).toFixed(1)} s`, right, height - 6);

    const line = (read, color, dash) => {
      ctx.beginPath();
      let previous = false;
      for (const s of shown) {
        const px = x(s.t), py = y(read(s));
        if (previous) ctx.lineTo(px, py); else { ctx.moveTo(px, py); previous = true; }
      }
      ctx.strokeStyle = color; ctx.lineWidth = dash ? 1.4 : 1.8;
      ctx.setLineDash(dash ? [5, 4] : []);
      ctx.stroke(); ctx.setLineDash([]);
    };
    line(s => s.command, '#8aa79a', true);
    line(s => s.pose, '#1766a1', false);

    // 图例：实线是云台实际角，虚线是下发的期望角
    ctx.textAlign = 'left'; ctx.font = '11.5px Consolas, monospace';
    let lx = left + 2;
    for (const [text, color, dashed] of [['实际', '#1766a1', false], ['期望', '#8aa79a', true]]) {
      ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.setLineDash(dashed ? [5, 4] : []);
      ctx.beginPath(); ctx.moveTo(lx, top - 10); ctx.lineTo(lx + 14, top - 10); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#537365'; ctx.fillText(text, lx + 18, top - 6);
      lx += 56;
    }
    // 右上角是曲线当前时刻，按测试起点计
    ctx.textAlign = 'right'; ctx.fillStyle = '#537365';
    ctx.fillText(`T+${(samples.at(-1).t - origin).toFixed(2)} s`, right, top - 6);

    // 悬停：竖线加读数，读出该时刻的指令角与实际角
    if (hover !== null && shown.length) {
      const sample = nearest(hover);
      const cursor = x(sample.t);
      ctx.strokeStyle = '#688077'; ctx.lineWidth = 1; ctx.setLineDash([3, 4]);
      ctx.beginPath(); ctx.moveTo(cursor, top - 4); ctx.lineTo(cursor, bottom); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#1766a1';
      ctx.textAlign = cursor > (left + right) / 2 ? 'right' : 'left';
      const dx = cursor > (left + right) / 2 ? -6 : 6;
      ctx.fillText(`${(sample.t - samples[0].t).toFixed(2)} s · 指令 ${sample.command.toFixed(2)}° · 实际 ${sample.pose.toFixed(2)}°`,
                   cursor + dx, top + 10);
    }
  }

  if (canvas) {
    canvas.addEventListener('wheel', (event) => {
      if (samples.length < 2) return;
      event.preventDefault();
      const r = window(), full = fullRange();
      const rect = canvas.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left - PAD.left) / Math.max(1, rect.width - PAD.left - PAD.right)));
      const anchor = r.start + fraction * r.span;
      const span = Math.max(0.2, Math.min(full.span, r.span * Math.exp(event.deltaY * 0.0015)));
      view = {start: anchor - fraction * span, span};
      draw();
    }, {passive: false});
    canvas.addEventListener('pointerdown', (event) => {
      if (samples.length < 2 || event.button !== 0) return;
      drag = {x: event.clientX, start: window().start};
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', (event) => {
      if (samples.length < 2) return;
      if (drag) {
        const rect = canvas.getBoundingClientRect();
        const span = window().span;
        view = {start: drag.start - (event.clientX - drag.x) / Math.max(1, rect.width - PAD.left - PAD.right) * span, span};
        hover = null;
      } else {
        hover = position(event.clientX);
      }
      draw();
    });
    canvas.addEventListener('pointerup', () => { drag = null; });
    canvas.addEventListener('pointercancel', () => { drag = null; });
    canvas.addEventListener('pointerleave', () => { drag = null; hover = null; draw(); });
    canvas.addEventListener('dblclick', () => { view = null; hover = null; draw(); });
  }

  if (form) form.onsubmit = event => { event.preventDefault(); begin(); };
  if (start) start.onclick = begin;
  if (stop) stop.onclick = finish;

  return {
    sample,
    // 每帧同步连接状态：断开时按钮禁用，正在跑的测试就地收尾
    refresh(connected) { if (!connected) interrupt(); refresh(connected); },
    active: () => running,
    show() { draw(); },
  };
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
}

// 对已知角频率做最小二乘：y ≈ a·sin(ωt) + b·cos(ωt) → 幅值与相位
function fitSinusoid(points, omega) {
  let ss = 0, sc = 0, cc = 0, ys = 0, yc = 0;
  for (const point of points) {
    const s = Math.sin(omega * point.t), c = Math.cos(omega * point.t);
    ss += s * s; sc += s * c; cc += c * c;
    ys += point.pose * s; yc += point.pose * c;
  }
  const det = ss * cc - sc * sc;
  if (Math.abs(det) < 1e-9) return null;
  const a = (ys * cc - yc * sc) / det;
  const b = (yc * ss - ys * sc) / det;
  return {amplitude: Math.hypot(a, b), phase: Math.atan2(b, a)};
}
