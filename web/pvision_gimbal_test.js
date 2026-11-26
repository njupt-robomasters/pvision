import { post } from './workbench.js';

// 云台响应测试：叠加阶跃或正弦，记录指令角与实际角，测完自动给出指标
// 数据来自遥测帧 rig.setpoint_rad（测试指令）与 rig.pose_rad（云台实际角）

const DEG = 180 / Math.PI;

export function setupGimbalTest({canStart, source}) {
  const get = id => document.getElementById(id);
  const form = get('gimbal-test-form');
  const start = get('gt-start');
  const stop = get('gt-stop');
  const status = get('gt-status');
  const badge = get('gimbal-test-badge');
  const canvas = get('gt-chart');
  const empty = get('gt-empty');

  let running = false, params = null, samples = [], timer = null, results = null;

  // 实车走 live/cmd，仿真走 sim/session：两边的测试入口不同
  const send = params => source() === 'sim'
    ? post('sim/session', {action: 'gimbal-test', ...params})
    : post('live/cmd', {cmd: 'gimbal_test', ...params});

  const set = (id, text) => { const el = get(id); if (el && el.textContent !== text) el.textContent = text; };
  function setBadge(text, active) {
    if (badge) badge.textContent = text;
    if (badge) badge.dataset.state = active ? 'active' : '';
  }
  function setButtons() {
    const avail = canStart();
    if (start) start.disabled = !avail || running;
    if (stop) stop.disabled = !avail || !running;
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
    if (!canStart() || running) return;
    const next = readParams();
    if (!next || !Number.isFinite(next.amplitude_deg) || !Number.isFinite(next.duration_s)) return;
    params = next; samples = []; results = null; running = true;
    setButtons(); syncFields();
    setBadge('测试中', true);
    const modeName = {step: '阶跃', sine: '正弦', sweep: '扫频'}[params.mode] ?? params.mode;
    set('gt-status', `${params.axis === 'yaw' ? '偏航' : '俯仰'} · ${modeName} ±${params.amplitude_deg}° · 持续 ${params.duration_s} s`);
    paintResults();
    try {
      await send({...params});
      clearTimeout(timer);
      timer = setTimeout(finish, (params.duration_s + 0.6) * 1000);
    } catch (error) {
      running = false; setButtons(); setBadge('待机', false);
      set('gt-status', `启动失败：${error.message}`);
    }
  }

  async function finish() {
    clearTimeout(timer); timer = null;
    if (running) {
      running = false; setButtons(); setBadge('已结束', false);
      compute();
      set('gt-status', results ? '测试结束，结果见下方' : '测试结束，样本不足，无法给出结果');
      draw();
    }
    try { await send({mode: 'off'}); } catch {}
  }

  async function abort() {
    clearTimeout(timer); timer = null;
    running = false; setButtons(); setBadge('待机', false);
    set('gt-status', '已停止');
    try { await send({mode: 'off'}); } catch {}
    draw();
  }

  // 每帧采样：指令角取遥测下发的设定值，实际角取云台姿态
  function sample(frame) {
    if (!running || !frame) return;
    const index = params?.axis === 'pitch' ? 1 : 0;
    const pose = frame.rig?.pose_rad?.[index];
    const command = frame.rig?.setpoint_rad?.[index];
    if (!Number.isFinite(pose) || !Number.isFinite(command)) return;
    const last = samples.at(-1);
    if (last && frame.time <= last.t) return;   // 同一帧不重复采样
    samples.push({t: frame.time, pose: pose * DEG, command: command * DEG});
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
      }
      results = rows.length > 1 ? rows : null;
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
    if (samples.length < 2) { if (empty) empty.hidden = false; return; }
    if (empty) empty.hidden = true;

    const left = 46, right = width - 12, top = 14, bottom = height - 22;
    const t0 = samples[0].t, t1 = samples.at(-1).t;
    const values = samples.flatMap(s => [s.pose, s.command]);
    const low = Math.min(...values), high = Math.max(...values);
    const span = Math.max(0.5, high - low), base = low - span * 0.12;
    const x = (t) => left + (right - left) * (t - t0) / Math.max(1e-6, t1 - t0);
    const y = (v) => bottom - (bottom - top) * (v - base) / (span * 1.24);

    ctx.strokeStyle = '#e2ebe6'; ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const value = base + span * 1.24 * i / 4;
      const py = y(value);
      ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(right, py); ctx.stroke();
      ctx.fillStyle = '#537365'; ctx.font = '11px Consolas, monospace'; ctx.textAlign = 'right';
      ctx.fillText(`${value.toFixed(1)}°`, left - 6, py + 4);
    }
    ctx.textAlign = 'left';
    ctx.fillText('0.0 s', left, height - 6);
    ctx.textAlign = 'right'; ctx.fillText(`${(t1 - t0).toFixed(1)} s`, right, height - 6);

    const line = (read, color, dash) => {
      ctx.beginPath();
      samples.forEach((s, i) => {
        const px = x(s.t), py = y(read(s));
        i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
      });
      ctx.strokeStyle = color; ctx.lineWidth = dash ? 1.4 : 1.8;
      ctx.setLineDash(dash ? [5, 4] : []);
      ctx.stroke(); ctx.setLineDash([]);
    };
    line(s => s.command, '#8aa79a', true);
    line(s => s.pose, '#1766a1', false);

    ctx.fillStyle = '#537365'; ctx.font = '11px Consolas, monospace'; ctx.textAlign = 'left';
    ctx.fillText('— 实际角', left + 4, top + 10);
    ctx.fillStyle = '#8aa79a';
    ctx.fillText('-- 指令角', left + 72, top + 10);
  }

  if (form) {
    form.onchange = syncFields;
    form.onsubmit = event => { event.preventDefault(); begin(); };
  }
  if (start) start.onclick = begin;
  if (stop) stop.onclick = abort;
  // 改合格线立刻重判，不用重测
  for (const id of ['gt-limit-rise', 'gt-limit-overshoot', 'gt-limit-error']) {
    get(id)?.addEventListener('input', paintResults);
  }
  syncFields();

  return {
    sample,
    reset() { samples = []; results = null; paintResults(); draw(); },
    refreshButtons: setButtons,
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
