import { post } from './workbench.js';
import { setEmpty } from './empty.js';

// 云台响应与图像延迟：云台按正弦 / 方波摆动一次，同时测两件事
//   云台：设定角与实际角的纯延迟、幅值比、均方根角加速度
//   图像：画面角速度相对 IMU 偏航角速度的滞后，正是 image_delay_s 要补的量
// 所有拟合都在服务端（web/live.py 的 rig_fit / delay_fit）完成，网页只拿到数字和
// 原始序列：浏览器画曲线、显示结论，不做任何解算，避免页面卡顿把时间戳带偏。

const DEG = 180 / Math.PI;
const LIVE_SECONDS = 120;
const FIT_SECONDS = 6;      // 服务端拟合窗口
const FIT_EVERY_MS = 1000;  // 测试期间向服务端要结果的周期
const PAD = {left: 54, right: 18, top: 34, bottom: 24};

const ANGLE_COLOR = {pose: '#1766a1', command: '#8aa79a'};
const RATE_COLOR = {flow: '#985113', imu: '#7b3fa0'};

export function setupRigTest({ready}) {
  const get = id => document.getElementById(id);
  const form = get('rig-form');
  const toggle = get('rt-toggle');
  const empty = get('rt-empty');
  const lagOut = get('rt-lag');
  const write = get('rt-write');

  let online = false, running = false, result = null, timer = null;
  let angles = [];      // {t, pose(°), command(°)}，200~250 Hz
  let flows = [];       // {t, rate(rad/s)}，相机帧率，落在两张图中点
  let imus = [];        // {t, rate(rad/s)}，200~250 Hz，落在两个姿态点中点
  let yawLast = null;   // 上一个姿态点 {t, yaw}
  let frameLast = null; // 上一帧的 {t}：画面角增量只对相邻两帧有意义
  let lastSeen = null;  // 最近一帧遥测，开始测试时取它当起点
  let startedAt = 0;    // 测试起点（遥测时刻）：更早的样本不算
  let startedWall = 0;  // 点开始的墙上时刻：判断车端有没有真的开始
  let stopAt = 0, offSent = 0;

  const set = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };
  const axisIndex = () => (form?.elements.axis.value === 'pitch' ? 1 : 0);
  const axisName = () => (form?.elements.axis.value === 'pitch' ? '俯仰' : '偏航');
  const modeName = () => (form?.elements.mode.value === 'square' ? '方波' : '正弦');

  // ---- 按钮与连接 ----
  function paintToggle() {
    if (!toggle) return;
    toggle.disabled = !online && !running;
    toggle.textContent = running ? '停止' : '开始';
    toggle.dataset.running = String(running);
    toggle.setAttribute('aria-pressed', String(running));
  }

  function refresh(connected = online) {
    online = connected;
    if (!connected && running) {
      running = false;
      clearInterval(timer); timer = null;
      set(get('rt-status'), '连接已断开，测试停止');
    }
    paintToggle();
    if (write) write.disabled = !result?.lag;
    if (empty) {
      setEmpty(empty, online ? 'ok' : 'error', online ? '等待采样' : '车端未连接',
        running ? '' : '点「开始」后云台摆动，曲线和指标跟着出来');
      empty.hidden = angles.length >= 2;
    }
  }

  // ---- 采样（只为画曲线，指标由服务端算）----
  function trim(list) {
    const cutoff = (list.at(-1)?.t ?? 0) - LIVE_SECONDS;
    while (list.length > 2 && list[0].t < cutoff) list.shift();
  }

  // 姿态点：pose_history 的每项是 [t, yaw, pitch, setpoint]；老车端没有就退回单帧
  function ingestAngle(t, yaw, pitch, setpoint) {
    if (!running || !Number.isFinite(t) || t < startedAt) return;
    const index = axisIndex();
    const pose = (index ? pitch : yaw) * DEG;
    if (!Number.isFinite(pose)) return;
    const last = angles.at(-1);
    if (last && t <= last.t) return;
    // IMU 偏航角速度始终用偏航算：图像滞后只能靠偏航摆动来对
    if (Number.isFinite(yaw)) {
      if (yawLast && t > yawLast.t) {
        const dt = t - yawLast.t;
        imus.push({t: (t + yawLast.t) / 2,
                   rate: Math.atan2(Math.sin(yaw - yawLast.yaw), Math.cos(yaw - yawLast.yaw)) / dt});
      }
      yawLast = {t, yaw};
    }
    const command = Array.isArray(setpoint) ? setpoint[index] * DEG : null;
    angles.push({t, pose, command: Number.isFinite(command) ? command : null});
  }

  // 画面角速度：车端 flow_rad 是相邻两张图之间的角增量，落在两张图的中点
  function ingestFlow(frame) {
    const delta = frame?.flow_rad?.[0];
    const time = frame?.time;
    if (!Number.isFinite(delta) || !Number.isFinite(time)) { frameLast = null; return; }
    const previous = frameLast;
    frameLast = {t: time};
    if (!previous || time <= previous.t || !running || time < startedAt) return;
    flows.push({t: (time + previous.t) / 2, rate: delta / (time - previous.t)});
  }

  function ingestFrame(frame) {
    if (!frame) return;
    lastSeen = frame;
    // 车端没接受开始 / 停止指令时，以遥测为准把按钮状态拉回来，免得页面和云台各说各话
    if (running && Date.now() - startedWall > 2000 && !frame.test) {
      running = false; clearInterval(timer); timer = null;
      set(get('rt-status'), '车端没有进入测试状态，已按未测试处理');
      paintToggle();
    }
    if (!running && stopAt && Date.now() - stopAt > 1200 && frame.test && Date.now() - offSent > 1200) {
      // 停止指令没生效：补发一次，仍不生效就报出来
      offSent = Date.now();
      post('live/cmd', {cmd: 'gimbal_test', mode: 'off'}).catch(() => {});
      set(get('rt-status'), '车端仍在测试状态，已补发停止指令');
    }
    if (running) {
      const poses = frame.pose_history;
      if (Array.isArray(poses) && poses.length) {
        for (const [t, yaw, pitch, setpoint] of poses) ingestAngle(t, yaw, pitch, setpoint);
      } else if (frame.rig?.pose_rad) {
        ingestAngle(frame.time, frame.rig.pose_rad[0], frame.rig.pose_rad[1], frame.rig.setpoint_rad);
      }
    }
    ingestFlow(frame);
    trim(angles); trim(flows); trim(imus);
    if (angles.length > 1 && empty) empty.hidden = true;
    draw();
  }

  // ---- 服务端结果 ----
  // 云台三项出自同一次拟合：实际角 ≈ 增益 × 设定角(t - 延迟)，相关系数是这次拟合的吻合度
  async function compute() {
    if (!online) return;
    const request = {seconds: FIT_SECONDS};
    const next = {...(result ?? {})};
    try {
      next.fit = await post('live/rig-fit', {...request, limit: 0.3,
        axis: form?.elements.axis.value ?? 'yaw', mode: form?.elements.mode.value ?? 'sine'});
      next.error = '';
    } catch (error) {
      next.fit = next.fit ?? null;
      next.error = error.message;
    }
    try {
      next.lag = await post('live/delay-fit', {...request, limit: 0.2});
    } catch {}
    result = next;
    paintResult();
  }

  function row(name, value, note) {
    const div = document.createElement('div');
    const dt = document.createElement('dt'); dt.textContent = name;
    const dd = document.createElement('dd'); dd.textContent = value;
    if (note) { const small = document.createElement('small'); small.textContent = note; dd.append(small); }
    div.append(dt, dd);
    return div;
  }

  const ms = seconds => `${(seconds * 1000).toFixed(0)} ms`;
  const match = score => (Number.isFinite(score) ? `吻合度 ${(score * 100).toFixed(0)}%` : '');

  function paintResult() {
    const fit = result?.fit ?? null;
    const box = get('rt-results');
    if (box) {
      const rows = [];
      if (fit) {
        rows.push(['纯延迟', ms(fit.delay_s), match(fit.correlation)]);
        rows.push(['幅值比', fit.ratio?.toFixed(3) ?? '—', match(fit.correlation)]);
        const accel = Number.isFinite(fit.accel_rms) ? `${fit.accel_rms.toFixed(0)} °/s²` : '—';
        const note = fit.accel_command
          ? `设定 ${fit.accel_command.toFixed(0)} °/s² · ${match(fit.accel_match)}`
          : '方波：设定为阶跃，只给实测值';
        rows.push(['均方根角加速度', accel, note]);
      }
      box.replaceChildren(...rows.map(([name, value, note]) => row(name, value, note)));
      box.hidden = rows.length === 0;
    }

    const lag = result?.lag;
    set(lagOut, lag ? `${lag.delay_s >= 0 ? '晚' : '早'} ${Math.abs(lag.delay_s * 1000).toFixed(1)} ms` : '—');
    if (lagOut) lagOut.dataset.state = lag && lag.correlation > 0.6 ? 'ok' : lag ? 'warn' : '';
    if (write) write.disabled = !lag;
    set(get('rt-lag-conf'), lag ? `相关 ${lag.correlation.toFixed(3)}` : '');

    const samples = get('rt-samples');
    if (samples) {
      if (fit) {
        samples.textContent = `服务端拟合：姿态 ${fit.points} 点 / ${fit.seconds.toFixed(2)} s`
          + `（${fit.rate.toFixed(0)} 点/s）· 画面样本 ${result?.lag?.samples ?? '—'} 点`;
        samples.hidden = false;
      } else if (result?.error) {
        samples.textContent = `车端还没算出来：${result.error}`;
        samples.hidden = false;
      } else {
        samples.hidden = true;
      }
    }
  }

  // ---- 曲线：角度一张、角速度一张，上下排列，共用时间轴 ----
  let view = null, hover = null, drag = null;
  const plots = [
    {canvas: get('rt-chart'), unit: '°', decimals: 1, minimum: 0.5, lines: [
      {list: () => angles, read: s => s.command, color: ANGLE_COLOR.command, dash: true, label: '设定'},
      {list: () => angles, read: s => s.pose, color: ANGLE_COLOR.pose, dash: false, label: '实际'},
    ], hint: () => (angles.length
      ? `姿态 ${angles.length} 点 · ${rateOf(angles)} 点/s` : '')},
    {canvas: get('rt-rate'), unit: '°/s', decimals: 0, minimum: 4, lines: [
      {list: () => flows, read: p => p.rate * DEG, color: RATE_COLOR.flow, dash: false, label: '画面角速度'},
      {list: () => imus, read: p => p.rate * DEG, color: RATE_COLOR.imu, dash: true, label: 'IMU 角速度'},
    ], hint: () => (flows.length
      ? `画面 ${flows.length} 点 · IMU ${imus.length} 点 · ${rateOf(flows)} 帧/s` : '')},
  ].filter(plot => plot.canvas);

  function rateOf(list) {
    if (list.length < 2) return '0';
    const span = list.at(-1).t - list[0].t;
    return span > 0 ? ((list.length - 1) / span).toFixed(0) : '0';
  }

  // 起点、终点只取有数据的序列：空序列按 0 算会把时间轴拉到车端开机时刻，
  // 新点就先挤在右边一小坨，等另一条序列有数据才被拉开
  const firstOf = key => [angles, flows, imus]
    .map(list => (key === 'first' ? list[0]?.t : list.at(-1)?.t)).filter(Number.isFinite);
  const originOf = () => { const list = firstOf('first'); return list.length ? Math.min(...list) : 0; };
  const endOf = () => { const list = firstOf('last'); return list.length ? Math.max(...list) : 0; };
  const fullRange = () => ({start: originOf(), span: Math.max(0.5, endOf() - originOf())});
  function windowRange() {
    const full = fullRange();
    if (!view) return full;
    const span = Math.min(view.span, full.span);
    return {start: Math.max(full.start, Math.min(view.start, full.start + full.span - span)), span};
  }
  function position(clientX) {
    if (!plots.length) return 0;
    const rect = plots[0].canvas.getBoundingClientRect();
    const r = windowRange();
    const fraction = Math.max(0, Math.min(1,
      (clientX - rect.left - PAD.left) / Math.max(1, rect.width - PAD.left - PAD.right)));
    return r.start + fraction * r.span;
  }

  function paint(plot) {
    const canvas = plot.canvas;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = devicePixelRatio;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const r = windowRange();
    const left = PAD.left, right = width - PAD.right, top = PAD.top, bottom = height - PAD.bottom;
    const x = t => left + (right - left) * (t - r.start) / r.span;
    const inView = point => point.t >= r.start - r.span * 0.01 && point.t <= r.start + r.span * 1.01;
    const shown = plot.lines.map(line => line.list().filter(inView));

    // 每条曲线各看自己的纵轴刻度，两张图不共用同一个量纲
    const values = plot.lines.flatMap((line, index) => shown[index].map(line.read)).filter(Number.isFinite);
    const low = values.length ? Math.min(...values) : -1;
    const high = values.length ? Math.max(...values) : 1;
    const span = Math.max(plot.minimum, high - low), base = low - span * 0.12;
    const y = value => bottom - (bottom - top) * (value - base) / (span * 1.24);

    ctx.strokeStyle = '#e2ebe6'; ctx.lineWidth = 1;
    ctx.font = '11px Consolas, monospace';
    for (let i = 0; i <= 4; i++) {
      const value = base + span * 1.24 * i / 4;
      const py = y(value);
      ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(right, py); ctx.stroke();
      ctx.fillStyle = '#537365'; ctx.textAlign = 'right';
      ctx.fillText(`${value.toFixed(plot.decimals)}${plot.unit}`, left - 6, py + 4);
    }

    // 时间轴只标在下面那张图上，两张图共用同一个窗口
    if (plot === plots.at(-1)) {
      ctx.textAlign = 'left'; ctx.fillStyle = '#537365';
      ctx.fillText(`${(r.start - originOf()).toFixed(1)} s`, left, height - 6);
      ctx.textAlign = 'right';
      ctx.fillText(`${(r.start + r.span - originOf()).toFixed(1)} s`, right, height - 6);
    }

    for (let index = 0; index < plot.lines.length; index++) {
      const line = plot.lines[index];
      ctx.beginPath();
      let previous = false;
      for (const point of shown[index]) {
        const value = line.read(point);
        if (!Number.isFinite(value)) { previous = false; continue; }
        const px = x(point.t), py = y(value);
        if (previous) ctx.lineTo(px, py); else { ctx.moveTo(px, py); previous = true; }
      }
      ctx.strokeStyle = line.color; ctx.lineWidth = line.dash ? 1.3 : 1.7;
      ctx.setLineDash(line.dash ? [5, 4] : []);
      ctx.stroke(); ctx.setLineDash([]);
    }

    // 图例
    ctx.textAlign = 'left'; ctx.font = '11.5px Consolas, monospace';
    let lx = left + 2;
    for (const line of plot.lines) {
      ctx.strokeStyle = line.color; ctx.lineWidth = 2; ctx.setLineDash(line.dash ? [5, 4] : []);
      ctx.beginPath(); ctx.moveTo(lx, top - 11); ctx.lineTo(lx + 14, top - 11); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#537365'; ctx.fillText(line.label, lx + 18, top - 7);
      lx += 24 + ctx.measureText(line.label).width;
    }

    // 左上角样本数：一眼看出这一轮到底采到了多少点
    const hint = plot.hint?.();
    if (hint) {
      ctx.textAlign = 'right'; ctx.font = '11px Consolas, monospace';
      ctx.fillStyle = '#537365';
      ctx.fillText(hint, right, top - 7);
    }

    if (hover !== null && angles.length) {
      const near = angles.reduce((best, s) => Math.abs(s.t - hover) < Math.abs(best.t - hover) ? s : best, angles[0]);
      const cursor = x(near.t);
      ctx.strokeStyle = '#688077'; ctx.lineWidth = 1; ctx.setLineDash([3, 4]);
      ctx.beginPath(); ctx.moveTo(cursor, top - 4); ctx.lineTo(cursor, bottom); ctx.stroke(); ctx.setLineDash([]);
      if (plot === plots[0]) {
        ctx.fillStyle = ANGLE_COLOR.pose;
        ctx.textAlign = cursor > (left + right) / 2 ? 'right' : 'left';
        const dx = cursor > (left + right) / 2 ? -6 : 6;
        const command = Number.isFinite(near.command) ? ` · 设定 ${near.command.toFixed(2)}°` : '';
        ctx.fillText(`${(near.t - originOf()).toFixed(2)} s · 实际 ${near.pose.toFixed(2)}°${command}`,
                     cursor + dx, top + 10);
      }
    }
  }

  function draw() {
    if (!plots.length) return;
    if (empty) setEmpty(empty, online ? 'ok' : 'error', online ? '等待采样' : '车端未连接');
    const waiting = angles.length < 2 && flows.length < 2;
    if (empty) empty.hidden = !waiting;
    if (waiting) {
      for (const plot of plots) {
        const ctx = plot.canvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, plot.canvas.width, plot.canvas.height);
      }
      return;
    }
    for (const plot of plots) paint(plot);
  }

  for (const {canvas: plotCanvas} of plots) {
    plotCanvas.addEventListener('wheel', event => {
      if (angles.length < 2) return;
      event.preventDefault();
      const r = windowRange(), full = fullRange();
      const rect = plotCanvas.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1,
        (event.clientX - rect.left - PAD.left) / Math.max(1, rect.width - PAD.left - PAD.right)));
      const anchor = r.start + fraction * r.span;
      const span = Math.max(0.2, Math.min(full.span, r.span * Math.exp(event.deltaY * 0.0015)));
      view = {start: anchor - fraction * span, span};
      draw();
    }, {passive: false});
    plotCanvas.addEventListener('pointerdown', event => {
      if (angles.length < 2 || event.button !== 0) return;
      drag = {x: event.clientX, start: windowRange().start};
      plotCanvas.setPointerCapture(event.pointerId);
    });
    plotCanvas.addEventListener('pointermove', event => {
      if (angles.length < 2) return;
      if (drag) {
        const rect = plotCanvas.getBoundingClientRect();
        const span = windowRange().span;
        view = {start: drag.start - (event.clientX - drag.x) / Math.max(1, rect.width - PAD.left - PAD.right) * span, span};
        hover = null;
      } else {
        hover = position(event.clientX);
      }
      draw();
    });
    plotCanvas.addEventListener('pointerup', () => { drag = null; });
    plotCanvas.addEventListener('pointercancel', () => { drag = null; });
    plotCanvas.addEventListener('pointerleave', () => { drag = null; hover = null; draw(); });
    plotCanvas.addEventListener('dblclick', () => { view = null; hover = null; draw(); });
  }

  // ---- 开始 / 停止 ----
  async function begin() {
    if (!online || running || !form) return;
    const f = form.elements;
    const params = {
      mode: f.mode.value, axis: f.axis.value,
      amplitude_deg: parseFloat(f.amplitude_deg.value),
      frequency_hz: parseFloat(f.frequency_hz.value),
    };
    if (!Number.isFinite(params.amplitude_deg) || !Number.isFinite(params.frequency_hz)) return;
    running = true; result = null;
    angles = []; flows = []; imus = [];
    yawLast = null; frameLast = null; view = null; hover = null; stopAt = 0; offSent = 0;
    // 起点取最新遥测时刻：网页卡顿积压的旧帧不算进这一轮
    startedAt = (Number.isFinite(lastSeen?.time) ? lastSeen.time : 0) + 1e-6;
    startedWall = Date.now();
    paintToggle(); paintResult(); draw();
    set(get('rt-status'), `${axisName()} · ${modeName()} ±${params.amplitude_deg}° ${params.frequency_hz} Hz，点「停止」出结果`);
    try {
      await post('live/cmd', {cmd: 'gimbal_test', ...params});
      await post('live/delay-flow', {on: true});
    } catch (error) {
      running = false;
      paintToggle();
      set(get('rt-status'), `启动失败：${error.message}`);
      return;
    }
    clearInterval(timer);
    timer = setInterval(() => { compute(); }, FIT_EVERY_MS);
  }

  async function finish() {
    if (!running) return;
    running = false;
    clearInterval(timer); timer = null;
    stopAt = Date.now(); offSent = stopAt;
    paintToggle();
    try { await post('live/cmd', {cmd: 'gimbal_test', mode: 'off'}); } catch {}
    try { await post('live/delay-flow', {on: false}); } catch {}
    await compute();
    set(get('rt-status'), result?.fit ? '已停止，结果见左上' : '已停止，样本不足');
    draw();
  }

  async function writeConfig() {
    const lag = result?.lag;
    if (!lag) return;
    const value = Math.max(0, Math.round(lag.delay_s * 10000) / 10000);
    try {
      const data = await post('live/delay-write', {value});
      set(get('rt-status'), data.applied
        ? `已写入 ${data.path} 的 image_delay_s = ${data.value} s，车端已按新值重建自瞄`
        : `已写入 ${data.path} 的 image_delay_s = ${data.value} s，车端未连接，重载配置后生效`);
    } catch (error) {
      set(get('rt-status'), `写入失败：${error.message}`);
    }
  }

  if (toggle) toggle.onclick = () => (running ? finish() : begin());
  if (write) write.onclick = writeConfig;
  if (form) form.onsubmit = event => { event.preventDefault(); if (!running) begin(); };
  window.addEventListener('resize', draw);
  refresh();

  return {
    sample: ingestFrame,
    refresh,
    active: () => running,
    show() { draw(); },
  };
}
