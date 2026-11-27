import { post } from './workbench.js';
import { setEmpty } from './empty.js';

// 云台响应与图像延迟：云台按正弦 / 方波摆动一次，同时测两件事
//   云台：设定角（车端测试波形）与实际角的纯延迟、最大角加速度、幅值比
//   图像：画面角速度相对 IMU 偏航角速度的滞后，正值表示图像比 IMU 晚，正是 image_delay_s 要补的量
// 角度用云台 200 Hz 姿态流（帧里带的 pose_history），画面角速度用相机逐帧的 flow_rad，
// 两者都是 steady_clock 时间戳，按时间插值对齐后再做互相关。

const DEG = 180 / Math.PI;
const LIVE_SECONDS = 120;
const FIT_SECONDS = 6;      // 结果取最后 6 s，和之前车端 delay_fit 的窗口一致
const FIT_EVERY_MS = 1200;  // 测试期间的跟手读数
const PAD = {left: 54, right: 58, top: 28, bottom: 24};

const ANGLE_COLOR = {pose: '#1766a1', command: '#8aa79a'};
const RATE_COLOR = {flow: '#985113', imu: '#7b3fa0'};

export function setupRigTest({ready}) {
  const get = id => document.getElementById(id);
  const form = get('rig-form');
  const toggle = get('rt-toggle');
  const canvas = get('rt-chart');
  const empty = get('rt-empty');
  const lagOut = get('rt-lag');
  const write = get('rt-write');

  let online = false, running = false, result = null, timer = null;
  let angles = [];      // {t, pose(°), command(°)}，200 Hz
  let flows = [];       // {t, rate(rad/s)}，30 Hz，落在两张图中点
  let imus = [];        // {t, rate(rad/s)}，200 Hz，落在两个姿态点中点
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

  // ---- 采样 ----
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

  // ---- 指标 ----
  // 实际角 ≈ 设定角(t - L)：把设定序列前移 L 秒与实际角逐点比，误差最小处就是纯延迟
  function responseDelay(list, maxLag) {
    const step = 0.002;
    let best = null;
    for (let lag = 0; lag <= maxLag + 1e-9; lag += step) {
      let sum = 0, count = 0;
      for (const s of list) {
        if (s.command == null) continue;
        const target = sampleAt(list, s.t - lag, 'command');
        if (target == null) continue;
        sum += (s.pose - target) ** 2;
        count++;
      }
      if (count < 20) continue;
      const error = sum / count;
      if (!best || error < best.error) best = {lag, error};
    }
    return best ? best.lag : NaN;
  }

  function sampleAt(list, time, key) {
    if (!list.length || time < list[0].t || time > list.at(-1).t) return null;
    let lo = 0, hi = list.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (list[mid].t <= time) lo = mid; else hi = mid;
    }
    const a = list[lo], b = list[hi];
    const av = a[key], bv = b[key];
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return Number.isFinite(av) ? av : bv;
    const span = b.t - a.t;
    return span <= 0 ? av : av + (bv - av) * (time - a.t) / span;
  }

  // 不等距样本的二阶差分；200 Hz 下角加速度才有分辨率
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
    const usable = list.filter(s => s.command != null);
    if (usable.length < 8) return NaN;
    const from = usable[0].t, to = usable.at(-1).t;
    const tail = usable.filter(s => s.t >= from + (to - from) * 0.3);
    if (tail.length < 4) return NaN;
    const span = key => Math.max(...tail.map(s => s[key])) - Math.min(...tail.map(s => s[key]));
    const command = span('command'), pose = span('pose');
    return command > 1e-6 ? pose / command : NaN;
  }

  // 画面角速度相对 IMU 偏航角速度的滞后：lag > 0 表示图像比 IMU 晚
  function imageLag(seconds, limit) {
    const end = Math.max(flows.at(-1)?.t ?? 0, imus.at(-1)?.t ?? 0);
    const from = end - seconds;
    const image = flows.filter(point => point.t >= from);
    const imuWindow = imus.filter(point => point.t >= from);
    if (image.length < 10 || imuWindow.length < 20) return null;
    let best = null;
    for (let lag = -limit; lag <= limit + 1e-9; lag += 0.002) {
      const pairs = [];
      for (const point of image) {
        const other = sampleAt(imuWindow, point.t - lag, 'rate');
        if (Number.isFinite(other)) pairs.push([point.rate, other]);
      }
      if (pairs.length < 10) continue;
      const score = correlation(pairs);
      if (!best || score > best.score) best = {score, lag, pairs: pairs.length};
    }
    if (!best) return null;
    return {lag: best.lag, correlation: best.score, samples: best.pairs,
            seconds: (image.at(-1).t - image[0].t)};
  }

  function correlation(pairs) {
    const n = pairs.length;
    const mx = pairs.reduce((sum, [x]) => sum + x, 0) / n;
    const my = pairs.reduce((sum, [, y]) => sum + y, 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (const [x, y] of pairs) {
      sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2;
    }
    return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
  }

  function compute() {
    result = null;
    if (angles.length < 8) return;
    result = {delay: responseDelay(angles, 0.3), accel: maxAcceleration(angles),
              ratio: amplitudeRatio(angles), lag: imageLag(FIT_SECONDS, 0.2),
              count: angles.length, elapsed: angles.at(-1).t - angles[0].t, frames: flows.length};
  }

  function paintResult() {
    const box = get('rt-results');
    if (!box) return;
    const rows = result ? [
      ['纯延迟', Number.isFinite(result.delay) ? `${(result.delay * 1000).toFixed(0)} ms` : '—'],
      ['最大角加速度', Number.isFinite(result.accel) ? `${result.accel.toFixed(0)} °/s²` : '—'],
      ['幅值比', Number.isFinite(result.ratio) ? result.ratio.toFixed(3) : '—'],
      ['姿态样本', `${result.count} 点 · ${result.elapsed.toFixed(2)} s`],
      ['画面样本', `${result.frames} 点`],
    ] : [];
    box.replaceChildren(...rows.map(([name, value]) => {
      const div = document.createElement('div');
      const dt = document.createElement('dt'); dt.textContent = name;
      const dd = document.createElement('dd'); dd.textContent = value;
      div.append(dt, dd);
      return div;
    }));
    box.hidden = rows.length === 0;

    const lag = result?.lag;
    set(lagOut, lag ? `${(lag.lag * 1000).toFixed(1)} ms` : '—');
    if (lagOut) lagOut.dataset.state = lag && lag.correlation > 0.6 ? 'ok' : lag ? 'warn' : '';
    if (write) write.disabled = !lag;
    set(get('rt-lag-note'), lag
      ? `相关系数 ${lag.correlation.toFixed(3)} · ${lag.samples} 对；正值表示图像比 IMU 晚`
      : '开始摆动后给出图像相对 IMU 的滞后，正值表示图像比 IMU 晚');
  }

  // ---- 曲线：一张图两组量，角度看左轴，角速度看右轴 ----
  let view = null, hover = null, drag = null;

  const originOf = () => Math.min(angles[0]?.t ?? 0, flows[0]?.t ?? 0, imus[0]?.t ?? 0);
  const endOf = () => Math.max(angles.at(-1)?.t ?? 0, flows.at(-1)?.t ?? 0, imus.at(-1)?.t ?? 0);
  const fullRange = () => ({start: originOf(), span: Math.max(0.5, endOf() - originOf())});
  function windowRange() {
    const full = fullRange();
    if (!view) return full;
    const span = Math.min(view.span, full.span);
    return {start: Math.max(full.start, Math.min(view.start, full.start + full.span - span)), span};
  }
  function position(clientX) {
    const rect = canvas.getBoundingClientRect();
    const r = windowRange();
    const fraction = Math.max(0, Math.min(1,
      (clientX - rect.left - PAD.left) / Math.max(1, rect.width - PAD.left - PAD.right)));
    return r.start + fraction * r.span;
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
    if (angles.length < 2 && flows.length < 2) { if (empty) empty.hidden = false; return; }
    if (empty) empty.hidden = true;

    const r = windowRange();
    const left = PAD.left, right = width - PAD.right, top = PAD.top, bottom = height - PAD.bottom;
    const x = t => left + (right - left) * (t - r.start) / r.span;
    const inView = point => point.t >= r.start - r.span * 0.01 && point.t <= r.start + r.span * 1.01;
    const shownAngles = angles.filter(inView);
    const shownFlow = flows.filter(inView), shownImu = imus.filter(inView);

    // 左轴：角度
    const values = (shownAngles.length ? shownAngles : angles)
      .flatMap(s => [s.pose, s.command]).filter(Number.isFinite);
    const low = values.length ? Math.min(...values) : -1;
    const high = values.length ? Math.max(...values) : 1;
    const span = Math.max(0.5, high - low), base = low - span * 0.12;
    const yAngle = v => bottom - (bottom - top) * (v - base) / (span * 1.24);

    // 右轴：角速度
    const rateValues = [...shownFlow, ...shownImu].map(point => point.rate).filter(Number.isFinite);
    const peak = Math.max(0.1, ...rateValues.map(Math.abs)) * 1.15;
    const yRate = v => (top + bottom) / 2 - (bottom - top) / 2 * v / peak;

    ctx.strokeStyle = '#e2ebe6'; ctx.lineWidth = 1;
    ctx.font = '11px Consolas, monospace';
    for (let i = 0; i <= 4; i++) {
      const value = base + span * 1.24 * i / 4;
      const py = yAngle(value);
      ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(right, py); ctx.stroke();
      ctx.fillStyle = '#537365'; ctx.textAlign = 'right';
      ctx.fillText(`${value.toFixed(1)}°`, left - 6, py + 4);
      ctx.textAlign = 'left'; ctx.fillStyle = RATE_COLOR.flow;
      ctx.fillText(`${(peak * (i - 2) / 2).toFixed(2)}`, right + 6, py + 4);
    }
    ctx.textAlign = 'left'; ctx.fillStyle = '#537365';
    ctx.fillText(`${(r.start - originOf()).toFixed(1)} s`, left, height - 6);
    ctx.textAlign = 'right';
    ctx.fillText(`${(r.start + r.span - originOf()).toFixed(1)} s`, right, height - 6);

    const line = (list, read, color, dash, y) => {
      ctx.beginPath();
      let previous = false;
      for (const point of list) {
        const value = read(point);
        if (!Number.isFinite(value)) { previous = false; continue; }
        const px = x(point.t), py = y(value);
        if (previous) ctx.lineTo(px, py); else { ctx.moveTo(px, py); previous = true; }
      }
      ctx.strokeStyle = color; ctx.lineWidth = dash ? 1.3 : 1.7;
      ctx.setLineDash(dash ? [5, 4] : []);
      ctx.stroke(); ctx.setLineDash([]);
    };
    line(shownAngles, s => s.command, ANGLE_COLOR.command, true, yAngle);
    line(shownAngles, s => s.pose, ANGLE_COLOR.pose, false, yAngle);
    line(shownFlow, p => p.rate, RATE_COLOR.flow, false, yRate);
    line(shownImu, p => p.rate, RATE_COLOR.imu, true, yRate);

    // 图例：前两条看左轴，后两条看右轴
    ctx.textAlign = 'left'; ctx.font = '11.5px Consolas, monospace';
    let lx = left + 2;
    for (const [text, color, dashed] of [['实际', ANGLE_COLOR.pose, false], ['设定', ANGLE_COLOR.command, true],
                                         ['画面角速度', RATE_COLOR.flow, false], ['IMU 角速度', RATE_COLOR.imu, true]]) {
      ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.setLineDash(dashed ? [5, 4] : []);
      ctx.beginPath(); ctx.moveTo(lx, top - 11); ctx.lineTo(lx + 14, top - 11); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#537365'; ctx.fillText(text, lx + 18, top - 7);
      lx += 24 + ctx.measureText(text).width;
    }
    ctx.textAlign = 'right'; ctx.fillStyle = '#537365';
    ctx.fillText(`T+${(endOf() - originOf()).toFixed(2)} s`, right, top - 7);

    if (hover !== null && angles.length) {
      const near = angles.reduce((best, s) => Math.abs(s.t - hover) < Math.abs(best.t - hover) ? s : best, angles[0]);
      const cursor = x(near.t);
      ctx.strokeStyle = '#688077'; ctx.lineWidth = 1; ctx.setLineDash([3, 4]);
      ctx.beginPath(); ctx.moveTo(cursor, top - 4); ctx.lineTo(cursor, bottom); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = ANGLE_COLOR.pose;
      ctx.textAlign = cursor > (left + right) / 2 ? 'right' : 'left';
      const dx = cursor > (left + right) / 2 ? -6 : 6;
      const command = Number.isFinite(near.command) ? ` · 设定 ${near.command.toFixed(2)}°` : '';
      ctx.fillText(`${(near.t - originOf()).toFixed(2)} s · 实际 ${near.pose.toFixed(2)}°${command}`,
                   cursor + dx, top + 10);
    }
  }

  if (canvas) {
    canvas.addEventListener('wheel', event => {
      if (angles.length < 2) return;
      event.preventDefault();
      const r = windowRange(), full = fullRange();
      const rect = canvas.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1,
        (event.clientX - rect.left - PAD.left) / Math.max(1, rect.width - PAD.left - PAD.right)));
      const anchor = r.start + fraction * r.span;
      const span = Math.max(0.2, Math.min(full.span, r.span * Math.exp(event.deltaY * 0.0015)));
      view = {start: anchor - fraction * span, span};
      draw();
    }, {passive: false});
    canvas.addEventListener('pointerdown', event => {
      if (angles.length < 2 || event.button !== 0) return;
      drag = {x: event.clientX, start: windowRange().start};
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', event => {
      if (angles.length < 2) return;
      if (drag) {
        const rect = canvas.getBoundingClientRect();
        const span = windowRange().span;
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
    timer = setInterval(() => { compute(); paintResult(); }, FIT_EVERY_MS);
  }

  async function finish() {
    if (!running) return;
    running = false;
    clearInterval(timer); timer = null;
    stopAt = Date.now(); offSent = stopAt;
    paintToggle();
    try { await post('live/cmd', {cmd: 'gimbal_test', mode: 'off'}); } catch {}
    try { await post('live/delay-flow', {on: false}); } catch {}
    compute();
    paintResult();
    set(get('rt-status'), result ? '已停止，结果见下方' : '已停止，样本不足');
    draw();
  }

  async function writeConfig() {
    const lag = result?.lag;
    if (!lag) return;
    const value = Math.max(0, Math.round(lag.lag * 10000) / 10000);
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
