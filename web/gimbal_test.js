import { post } from './workbench.js';
import { setEmpty } from './empty.js';

// 云台响应测试：叠加阶跃或正弦，记录指令角与实际角，测完自动给出指标
// 数据来自遥测帧 rig.setpoint_rad（测试指令）与 rig.pose_rad（云台实际角）

const DEG = 180 / Math.PI;
const LIVE_SECONDS = 60;   // 常驻曲线保留最近 60 s，够看整段阶跃与扫频

export function setupGimbalTest({ready}) {
  const get = id => document.getElementById(id);
  const form = get('gimbal-test-form');
  const start = get('gt-start');
  const status = get('gt-status');
  const badge = get('gimbal-test-badge');
  const canvas = get('gt-chart');
  const empty = get('gt-empty');

  let online = false, running = false, params = null, samples = [], timer = null, results = null, metrics = null;

  // 云台测试只走实车：车端 DebugLink 的 gimbal_test 指令
  const send = params => post('live/cmd', {cmd: 'gimbal_test', ...params});

  const set = (id, text) => { const el = get(id); if (el && el.textContent !== text) el.textContent = text; };

  // 按钮与徽标随连接状态和测试状态一起刷新：没连上就只能看，不能开始
  function refresh(connected = online) {
    online = connected;
    if (start) {
      const label = running ? '停止测试' : '开始测试';
      if (start.textContent !== label) start.textContent = label;
      start.disabled = !online && !running;
      start.dataset.running = String(running);
    }
    const clear = get('gt-clear');
    if (clear) clear.disabled = !online && !samples.length;
    if (!badge) return;
    const text = !online ? '未连接' : running ? '测试中' : results ? '已结束' : '待机';
    if (badge.textContent !== text) badge.textContent = text;
    badge.dataset.state = !online ? 'off' : running ? 'active' : '';
  }

  // 连接断开时立刻收尾，避免按时长算出一段没有样本的假结果
  function interrupt() {
    if (!running) return;
    clearTimeout(timer); timer = null;
    running = false;
    set('gt-status', '连接已断开，测试停止');
  }

  function readParams() {
    if (!form) return null;
    const f = form.elements;
    return {
      mode: f.mode.value, axis: f.axis.value,
      amplitude_deg: parseFloat(f.amplitude_deg.value),
      frequency_hz: parseFloat(f.frequency_hz.value),
      duration_s: parseFloat(f.duration_s.value),
    };
  }

  // 阶跃不需要频率；正弦给固定频率，扫频给起始频率（十倍频程）
  function syncFields() {
    const mode = form?.elements.mode.value ?? 'step';
    const field = document.getElementById('gt-frequency-field');
    if (field) field.hidden = mode === 'step';
    const limits = document.getElementById('gt-limits');
    if (limits) limits.hidden = mode !== 'step';
    const label = document.getElementById('gt-frequency-label');
    if (label) label.textContent = mode === 'sweep' ? '起始频率 (Hz)' : '频率 (Hz)';
    const duration = form?.elements.duration_s;
    if (duration && mode === 'sweep' && Number(duration.value) < 5) duration.value = '10';
  }

  async function begin() {
    if (!online || running) return;
    const next = readParams();
    if (!next || !Number.isFinite(next.amplitude_deg) || !Number.isFinite(next.duration_s)) return;
    params = next; samples = []; results = null; metrics = null; view = null; hover = null; running = true;
    refresh(); syncFields();
    const modeName = {step: '阶跃', sine: '正弦', sweep: '扫频'}[params.mode] ?? params.mode;
    set('gt-status', `${params.axis === 'yaw' ? '偏航' : '俯仰'} · ${modeName} ±${params.amplitude_deg}° · 持续 ${params.duration_s} s`);
    paintResults();
    try {
      await send({...params});
      clearTimeout(timer);
      timer = setTimeout(finish, (params.duration_s + 0.6) * 1000);
    } catch (error) {
      running = false; refresh();
      set('gt-status', `启动失败：${error.message}`);
    }
  }

  async function finish() {
    clearTimeout(timer); timer = null;
    if (running) {
      running = false; refresh();
      compute();
      set('gt-status', results ? '测试结束，结果见下方指标' : '测试结束，样本不足，无法给出结果');
      draw();
    }
    try { await send({mode: 'off'}); } catch {}
  }

  async function abort() {
    clearTimeout(timer); timer = null;
    running = false; refresh();
    set('gt-status', '已手动停止');
    try { await send({mode: 'off'}); } catch {}
    draw();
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

  // 阶跃：10%→90% 上升时间、超调、稳态误差；正弦：幅值比与相位差
  function compute() {
    results = null;
    if (samples.length < 8) return;
    const last = samples.at(-1), first = samples[0];
    const elapsed = last.t - first.t;
    const axisName = params.axis === 'yaw' ? '偏航' : '俯仰';
    if (params.mode === 'step') {
      const baseline = mean(samples.slice(0, Math.max(1, Math.round(samples.length * 0.1))).map(s => s.pose));
      const target = mean(samples.slice(-Math.max(1, Math.round(samples.length * 0.2))).map(s => s.pose));
      const step = target - baseline;
      if (Math.abs(step) < 0.05) return;
      const from = (level) => {
        const found = samples.find(s => Math.abs(s.pose - baseline) >= Math.abs(step) * level);
        return found ? found.t - first.t : null;
      };
      const t10 = from(0.1), t90 = from(0.9);
      const peak = samples.reduce((best, s) => Math.abs(s.pose - baseline) > Math.abs(best - baseline) ? s.pose : best, baseline);
      const rise = t10 === null || t90 === null ? NaN : t90 - t10;
      const overshoot = Math.max(0, (Math.abs(peak - baseline) - Math.abs(step)) / Math.abs(step) * 100);
      const settle = target - (baseline + (params.amplitude_deg || 0));
      // 指标行带第四项：合格线基准与数值，paintResults 据此标红；未测出（NaN）一律算超限
      metrics = {rise, overshoot, error: Math.abs(settle), step};
      results = [
        ['轴 / 模式', `${axisName} 阶跃 ${step >= 0 ? '+' : ''}${step.toFixed(2)}°`],
        ['延迟 (10%)', t10 === null ? '—' : `${t10.toFixed(3)} s`],
        ['上升时间 (10→90%)', Number.isFinite(rise) ? `${rise.toFixed(3)} s` : '—', 'rise', rise],
        ['超调', `${overshoot.toFixed(1)} %`, 'overshoot', overshoot],
        ['稳态误差', `${settle.toFixed(2)}°`, 'error', Math.abs(settle)],
      ];
    } else if (params.mode === 'sweep') {
      // 对数扫频：在若干频率上取两倍周期的窗口，拟合同频幅值与相位
      const f0 = params.frequency_hz, span = last.t - first.t;
      const rows = [['轴 / 模式', `${axisName} 扫频 ${f0} → ${(f0 * 10).toFixed(1)} Hz`]];
      const points = [];
      for (let i = 0; i < 5; i++) {
        const fraction = (i + 0.5) / 5;
        const frequency = f0 * Math.pow(10, fraction);
        const center = first.t + span * fraction;
        const half = 1 / frequency;
        const window = samples.filter(s => s.t >= center - half && s.t <= center + half);
        if (window.length < 8) continue;
        const y = fitSinusoid(window, 2 * Math.PI * frequency);
        const r = fitSinusoid(window.map(s => ({t: s.t, pose: s.command})), 2 * Math.PI * frequency);
        if (!y || !r || r.amplitude < 1e-3) continue;
        const gain = y.amplitude / r.amplitude;
        let phase = (y.phase - r.phase) * DEG;
        phase = ((phase + 540) % 360) - 180;
        rows.push([`${frequency.toFixed(2)} Hz`, `${gain.toFixed(3)} · ${phase.toFixed(0)}°`]);
        points.push({frequency, gain, phase});
      }
      results = rows.length > 1 ? rows : null;
      metrics = results ? {points} : null;
      if (results) results.push(['采样', `${samples.length} 帧 · ${elapsed.toFixed(2)} s`]);
      paintResults();
      return;
    } else {
      const omega = 2 * Math.PI * params.frequency_hz;
      // 取后半段避免起始瞬态：最小二乘拟合同频正余弦
      const tail = samples.slice(Math.floor(samples.length * 0.35));
      const y = fitSinusoid(tail, omega);
      const r = fitSinusoid(tail.map(s => ({t: s.t, pose: s.command})), omega);
      if (!y || !r || r.amplitude < 1e-3) return;
      const gain = y.amplitude / r.amplitude;
      let phase = (y.phase - r.phase) * DEG;
      phase = ((phase + 540) % 360) - 180;   // 归到 ±180°
      metrics = {gain, phase, delay: -phase / 360 / params.frequency_hz};
      results = [
        ['轴 / 模式', `${axisName} 正弦 ${params.frequency_hz} Hz`],
        ['指令幅值', `${r.amplitude.toFixed(2)}°`],
        ['响应幅值', `${y.amplitude.toFixed(2)}°`],
        ['幅值比', `${gain.toFixed(3)}（${(20 * Math.log10(gain)).toFixed(1)} dB）`],
        ['相位差', `${phase.toFixed(1)}°`],
        ['等效延迟', `${(-phase / 360 / params.frequency_hz).toFixed(4)} s`],
      ];
    }
    if (results) results.push(['采样', `${samples.length} 帧 · ${elapsed.toFixed(2)} s`]);
    paintResults();
  }

  // 合格线：只在阶跃模式判上升时间、超调、稳态误差
  function limits() {
    const f = form?.elements;
    return {
      rise: parseFloat(f?.limit_rise?.value ?? ''),
      overshoot: parseFloat(f?.limit_overshoot?.value ?? ''),
      error: parseFloat(f?.limit_error?.value ?? ''),
    };
  }

  function paintResults() {
    const list = get('gt-results');
    if (!list) return;
    const rows = results ?? [];
    const cap = limits();
    list.replaceChildren(...rows.map(([name, value, metric, number]) => {
      const div = document.createElement('div');
      const dt = document.createElement('dt'); dt.textContent = name;
      const dd = document.createElement('dd'); dd.textContent = value;
      if (metric && Number.isFinite(cap[metric]) && !(number <= cap[metric])) dd.dataset.state = 'failed';
      div.append(dt, dd);
      return div;
    }));
    list.hidden = rows.length === 0;
    if (hint) hint.hidden = rows.length > 0;
    paintVerdict();
  }

  // 结论与建议：阶跃对合格线，正弦给等效延迟，扫频给带宽
  function paintVerdict() {
    const output = get('gt-verdict');
    if (!output) return;
    if (!results || !metrics) {
      output.textContent = '跑一次测试后给出结论与建议；阶跃的合格线在参数里，改上限立即重判。';
      return;
    }
    const axisName = params.axis === 'yaw' ? '偏航' : '俯仰';
    if (params.mode === 'step') {
      const cap = limits();
      const failed = [];
      if (!(metrics.rise <= cap.rise)) failed.push(`上升时间 ${fmt(metrics.rise, 3)} s（上限 ${fmt(cap.rise, 2)}）`);
      if (!(metrics.overshoot <= cap.overshoot)) failed.push(`超调 ${fmt(metrics.overshoot, 1)} %（上限 ${fmt(cap.overshoot, 0)}）`);
      if (!(metrics.error <= cap.error)) failed.push(`稳态误差 ${fmt(metrics.error, 2)}°（上限 ${fmt(cap.error, 2)}）`);
      output.textContent = failed.length
        ? `${axisName}阶跃超限：${failed.join('；')}。先看纯延迟与最大角加速度，再看二阶响应的阻尼比。`
        : `${axisName}阶跃合格：上升 ${fmt(metrics.rise, 3)} s、超调 ${fmt(metrics.overshoot, 1)} %、稳态误差 ${fmt(metrics.error, 2)}°。`;
    } else if (params.mode === 'sine') {
      output.textContent = `${axisName}正弦 ${params.frequency_hz} Hz：幅值比 ${fmt(metrics.gain, 3)}，相位差 ${fmt(metrics.phase, 1)}°，`
        + `等效延迟 ${fmt(metrics.delay, 4)} s。等效延迟与纯延迟一致说明只有滞后，明显偏大再查滤波与解算耗时。`;
    } else if (metrics.points?.length) {
      const bandwidth = metrics.points.find(p => p.gain < 0.7);
      const last = metrics.points.at(-1);
      output.textContent = bandwidth
        ? `${axisName}扫频：幅值比在 ${fmt(bandwidth.frequency, 2)} Hz 降到 ${fmt(bandwidth.gain, 3)}，按 0.7 记作带宽下限。`
        : `${axisName}扫频：到 ${fmt(last.frequency, 2)} Hz 幅值比仍有 ${fmt(last.gain, 3)}，带宽高于扫频上限。`;
    }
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

  if (form) {
    form.onchange = syncFields;
    form.onsubmit = event => { event.preventDefault(); begin(); };
  }
  if (start) start.onclick = () => { if (running) abort(); else begin(); };
  // 改合格线立刻重判，不用重测
  for (const id of ['gt-limit-rise', 'gt-limit-overshoot', 'gt-limit-error']) {
    get(id)?.addEventListener('input', paintResults);
  }
  syncFields();

  return {
    sample,
    reset() { samples = []; results = null; metrics = null; view = null; hover = null; paintResults(); draw(); },
    // 每帧同步连接状态：断开时按钮禁用、徽标显示未连接，正在跑的测试就地收尾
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
