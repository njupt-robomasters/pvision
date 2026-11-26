const LEFT = 54;
const RIGHT = 19;

// 排列顺序：先转速，再速度，最后位置
export const channels = {
  spin_rad_s: { label: 'ω · 转速', unit: 'rad/s' },
  vx_m_s: { label: 'Vx · 前向速度', unit: 'm/s' },
  vy_m_s: { label: 'Vy · 左向速度', unit: 'm/s' },
  planar_m_s: { label: '|Vxy| · 平面速率', unit: 'm/s' },
  x_m: { label: 'X · 前向位置', unit: 'm' },
  y_m: { label: 'Y · 左向位置', unit: 'm' },
  z_m: { label: 'Z · 高度', unit: 'm' },
};

export function channelValue(frame, metric) {
  const prediction = frame?.prediction;
  if (metric !== 'planar_m_s') return prediction?.[metric];
  if (Number.isFinite(prediction?.vx_m_s) && Number.isFinite(prediction?.vy_m_s)) {
    return Math.hypot(prediction.vx_m_s, prediction.vy_m_s);
  }
}

export function nearestSample(frames, time) {
  let lower = 0, upper = frames.length - 1;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (frames[middle].time < time) lower = middle + 1;
    else upper = middle;
  }
  const before = frames[Math.max(0, lower - 1)], after = frames[lower];
  return time - before.time <= after.time - time ? before : after;
}

export function chartSample(canvas, clientX, frames, rightMargin = RIGHT, view = null) {
  const rect = canvas.getBoundingClientRect();
  const fraction = Math.max(0, Math.min(1, (clientX - rect.left - LEFT) / (rect.width - LEFT - rightMargin)));
  const dataStart = frames[0].time, dataEnd = frames.at(-1).time;
  const start = view?.t0 ?? dataStart, end = view?.t1 ?? dataEnd;
  const time = start + fraction * (end - start);
  return nearestSample(frames, time);
}

export function drawSeries(canvas, frames, selected, series, scales = null, view = null, yZoom = 1) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return false;
  const ratio = devicePixelRatio;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const bottom = height - 25, right = width - (scales ? LEFT : RIGHT);
  const dataStart = frames[0]?.time ?? 0, dataEnd = frames.at(-1)?.time ?? 0;
  // 缩放窗口优先；落在数据范围外时退回整段窗口
  let start = Math.max(dataStart, view?.t0 ?? dataStart);
  let end = Math.min(dataEnd, view?.t1 ?? dataEnd);
  if (!(end - start > 0.02)) { start = dataStart; end = dataEnd; }
  const horizontal = (time) => LEFT + (right - LEFT) * (time - start) / (end - start || 1);
  // 横轴标注相对窗口起点的时间，缩放后也知道自己在哪一段
  ctx.font = '11px Consolas, monospace'; ctx.fillStyle = '#537365';
  ctx.fillText(`${(start - dataStart).toFixed(2)} s`, LEFT, height - 6);
  ctx.textAlign = 'right'; ctx.fillText(`${(end - dataStart).toFixed(2)} s`, right, height - 6); ctx.textAlign = 'left';
  const units = [...new Set(series.map(line => line.unit ?? ''))];
  const separateSpeed = scales && units.includes('m/s') && units.length > 1;
  let hasData = false;
  for (const [index, unit] of units.entries()) {
    const lines = series.filter(line => (line.unit ?? '') === unit).map(line => ({...line, values: frames.map(line.read)}));
    // 高帧率历史（30 s × 250 Hz）逐点描边会拖慢重绘，按步长抽稀到 700 点以内再画
    const stride = Math.max(1, Math.ceil(frames.length / 700));
    const bands = scales ? (separateSpeed ? 2 : 1) : units.length;
    const band = scales ? Number(separateSpeed && unit === 'm/s') : index;
    const top = band * bottom / bands + 20, base = (band + 1) * bottom / bands - 5;
    const rightAxis = scales && unit === 'rad/s';
    const textX = rightAxis ? right + 8 : LEFT - 8;
    // 纵轴只按当前可见的时间段取范围：横向缩放后曲线自动铺满，不用手动调 Y
    let minimum = Infinity, maximum = -Infinity;
    for (const {values} of lines) values.forEach((value, sample) => {
      const time = frames[sample]?.time;
      if (!Number.isFinite(value) || time < start - 1e-9 || time > end + 1e-9) return;
      minimum = Math.min(minimum, value); maximum = Math.max(maximum, value);
    });
    ctx.textAlign = rightAxis ? 'left' : 'right';
    ctx.fillStyle = '#537365'; ctx.fillText(unit, textX, top - 6);
    if (!Number.isFinite(minimum)) continue;
    hasData = true;
    const margin = Math.max(.01, (maximum - minimum) * .12);
    const center = (minimum + maximum) / 2, half = ((maximum - minimum) / 2 + margin) / ((scales?.[unit] ?? 1) * yZoom);
    const low = center - half, high = center + half;
    const vertical = value => base - (base - top) * (value - low) / (high - low);
    for (const fraction of [.1, .5, .9]) {
      const value = low + fraction * (high - low), row = vertical(value);
      if (!rightAxis || !units.includes('m')) {
        ctx.lineWidth = 1; ctx.strokeStyle = '#e1e9e4'; ctx.beginPath(); ctx.moveTo(LEFT, row); ctx.lineTo(right, row); ctx.stroke();
      }
      ctx.fillText(value.toFixed(2), textX, row + 3, LEFT - 12);
    }
    ctx.save(); ctx.beginPath(); ctx.rect(LEFT, top, right - LEFT, base - top); ctx.clip();
    for (const {color, values, dash = []} of lines) {
      ctx.strokeStyle = ctx.fillStyle = color; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.setLineDash(dash);
      let previous = false;
      const last = values.length - 1;
      values.forEach((value, sample) => {
        // 只在步长整数倍和最后一帧落点，末点保证曲线连到最新样本
        if (sample !== last && sample % stride !== 0) return;
        if (!Number.isFinite(value)) { previous = false; return; }
        const x = horizontal(frames[sample].time), y = vertical(value);
        if (previous) ctx.lineTo(x, y);
        else { ctx.moveTo(x, y); ctx.fillRect(x - 1, y - 1, 2, 2); }
        previous = true;
      });
      ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.restore();
  }
  if (selected) {
    const cursor = horizontal(selected.time);
    ctx.lineWidth = 1; ctx.strokeStyle = '#688077'; ctx.setLineDash([3, 4]);
    ctx.beginPath(); ctx.moveTo(cursor, 6); ctx.lineTo(cursor, bottom); ctx.stroke(); ctx.setLineDash([]);
  }
  return hasData;
}

// single=true 时通道互斥：点了这个就取消别的，同一 group 的多条曲线一起显示
export function historyPlot({canvas, picker, readings, clock, empty, specs, visibleFrames, seek,
                             scaleControls = [], view = null, sync: notify = () => {},
                             onControl = () => true, single = false, maxSpan = () => Infinity,
                             onLiveFull = () => {}}) {
  let hoverX = null, state, active = [], yZoom = 1, dragging = false;
  const buttons = [], values = new Map();
  const scales = scaleControls.length ? {} : null;
  const pickFrame = (clientX, frames) => chartSample(canvas, clientX, frames, scales ? LEFT : RIGHT, view);
  for (const control of scaleControls) control.onchange = () => { scales[control.dataset.scale] = Number(control.value); render(); };
  // 每个 group 一个按钮：single 模式下按钮代表同组的多条曲线（如偏航的反馈 + 设定）
  const groups = new Map();
  for (const spec of specs) {
    const group = spec.group ?? spec.key;
    const existing = single && groups.get(group);
    if (existing) { existing.specs.push(spec); }
    else {
      const button = document.createElement('button');
      button.dataset.key = group; button.textContent = `${spec.groupLabel ?? spec.label} (${spec.unit})`;
      button.style.setProperty('--trace', spec.color); button.setAttribute('aria-pressed', String(!!spec.initial));
      button.onclick = () => {
        const on = button.getAttribute('aria-pressed') !== 'true';
        if (single) {
          // 互斥：只留这一组
          for (const [key, entry] of groups) entry.button.setAttribute('aria-pressed', String(on && key === group));
        } else {
          button.setAttribute('aria-pressed', String(on));
        }
        rebuild();
      };
      picker.append(button); buttons.push(button);
      groups.set(group, {button, specs: [spec]});
    }
    const item = document.createElement('span'); item.style.setProperty('--trace', spec.color); values.set(spec.key, item);
  }
  function rebuild() {
    const chosen = new Set([...groups].filter(([, entry]) => entry.button.getAttribute('aria-pressed') === 'true').map(([key]) => key));
    active = specs.filter(spec => chosen.has(spec.group ?? spec.key));
    readings.replaceChildren(...active.map(spec => values.get(spec.key)));
    const units = new Set(active.map(spec => spec.unit));
    for (const control of scaleControls) control.disabled = !units.has(control.dataset.scale);
    canvas.style.height = `${scales ? (units.has('m/s') && units.size > 1 ? 300 : 194) : Math.max(220, units.size * 150 + 24)}px`;
    render();
  }
  function render() {
    if (!state) return;
    const {frames, selected, emptyText, reviewing} = state;
    const frame = hoverX !== null && frames.length ? pickFrame(hoverX, frames) : selected;
    empty.hidden = drawSeries(canvas, frames, frame, active, scales, view, yZoom);
    (empty.querySelector('b') ?? empty).textContent = active.length ? emptyText : '请选择通道';
    const base = frames[0]?.time ?? 0;
    clock.textContent = frame ? `${hoverX !== null ? '悬停' : reviewing ? '回看' : '实时'} · ${(frame.time - base).toFixed(3)} s` : '暂无样本';
    for (const spec of active) {
      const value = spec.read(frame);
      values.get(spec.key).textContent = `${spec.label} ${Number.isFinite(value) ? value.toFixed(spec.digits ?? 3) + (spec.unit === '°' ? '' : ' ') + spec.unit : spec.missing ?? '—'}`;
    }
  }

  // 以指针位置为锚点缩放共享时间窗，三张图同时生效
  function zoomAt(clientX, factor) {
    const frames = state?.frames ?? [];
    if (!view || frames.length < 2) return;
    const rect = canvas.getBoundingClientRect();
    const right = rect.width - (scales ? LEFT : RIGHT);
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left - LEFT) / (right - LEFT)));
    const dataStart = frames[0].time, dataEnd = frames.at(-1).time;
    const t0 = view.t0 ?? dataStart, t1 = view.t1 ?? dataEnd;
    const anchor = t0 + fraction * (t1 - t0);
    // 上限取当前时间窗口而不是整段缓冲：缩到最小时停在窗口长度上，不会把整段历史吸进来
    const limit = Math.min(dataEnd - dataStart, Math.max(1.0, maxSpan()));
    const span = Math.max(0.3, Math.min(limit, (t1 - t0) / factor));
    // 实时状态下缩回整窗 = 跟上最新帧（“吸附”），暂停时保持不动
    if (span >= limit - 1e-6) { view.t0 = null; view.t1 = null; onLiveFull(); notify(); return; }
    let next0 = anchor - fraction * span, next1 = next0 + span;
    if (next0 < dataStart) { next0 = dataStart; next1 = dataStart + span; }
    if (next1 > dataEnd) { next1 = dataEnd; next0 = dataEnd - span; }
    view.t0 = next0; view.t1 = next1;
    notify();
  }

  // 拖动图表 = 拖时间轴：回放光标跟着指针走，三张图与底部进度条共用同一个 selected
  function scrub(clientX) {
    const frames = visibleFrames();
    if (frames.length) seek(pickFrame(clientX, frames).id);
  }

  canvas.onpointerdown = event => {
    if (event.button !== 0 || !state?.frames?.length) return;
    dragging = true;
    canvas.setPointerCapture?.(event.pointerId);
    hoverX = event.clientX; scrub(event.clientX);
  };
  canvas.onpointermove = event => {
    if (event.pointerType === 'touch') return;
    hoverX = event.clientX;
    if (dragging) scrub(event.clientX); else render();
  };
  canvas.onpointerup = canvas.onpointercancel = () => { dragging = false; };
  canvas.onpointerleave = () => { if (!dragging) { hoverX = null; render(); } };
  // 滚轮：暂停中滚轮缩放——图内缩 X（三图同步），纵轴刻度区缩本图 Y；
  // 非暂停状态一滚就回到实时，回看时不用去够按钮
  canvas.onwheel = event => {
    if (!state?.frames?.length) return;
    event.preventDefault();
    if (!onControl()) return;
    const rect = canvas.getBoundingClientRect();
    const gutter = canvas.clientWidth - (scales ? LEFT : RIGHT);
    const x = event.clientX - rect.left;
    if (x < LEFT || x > gutter) {
      yZoom = Math.max(0.15, Math.min(20, yZoom * Math.pow(1.12, -event.deltaY / 100)));
      render();
    } else {
      zoomAt(event.clientX, Math.pow(1.15, -event.deltaY / 100));
    }
  };
  canvas.ondblclick = () => {
    if (view) { view.t0 = null; view.t1 = null; }
    yZoom = 1; notify(); render();
  };
  rebuild();
  return {draw(next) { state = next; render(); }, clearHover() { hoverX = null; }, sync() { render(); },
          // 双击和「自适应」都走这里：清掉 X 窗口与本图 Y 缩放
          reset() { if (view) { view.t0 = null; view.t1 = null; } yZoom = 1; hoverX = null; render(); }};
}
