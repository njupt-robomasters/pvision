const LEFT = 54;
const RIGHT = 19;

export const channels = {
  x_m: { label: 'X · 前向位置', unit: 'm' },
  y_m: { label: 'Y · 左向位置', unit: 'm' },
  z_m: { label: 'Z · 高度', unit: 'm' },
  spin_rad_s: { label: 'ω · 转速', unit: 'rad/s' },
  vx_m_s: { label: 'Vx · 前向速度', unit: 'm/s' },
  vy_m_s: { label: 'Vy · 左向速度', unit: 'm/s' },
  planar_m_s: { label: '|Vxy| · 平面速率', unit: 'm/s' },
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

export function chartSample(canvas, clientX, frames, rightMargin = RIGHT) {
  const rect = canvas.getBoundingClientRect();
  const fraction = Math.max(0, Math.min(1, (clientX - rect.left - LEFT) / (rect.width - LEFT - rightMargin)));
  const time = frames[0].time + fraction * (frames.at(-1).time - frames[0].time);
  return nearestSample(frames, time);
}

export function drawSeries(canvas, frames, selected, series, scales = null) {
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
  const start = frames[0]?.time ?? 0, end = frames.at(-1)?.time ?? 0;
  const horizontal = (time) => LEFT + (right - LEFT) * (time - start) / (end - start || 1);
  // 横轴按窗口内相对时间标注，窗口固定时时间轴不再滚动
  ctx.font = '11px Consolas, monospace'; ctx.fillStyle = '#537365';
  ctx.fillText('0.0 s', LEFT, height - 6);
  ctx.textAlign = 'right'; ctx.fillText(`${(end - start).toFixed(1)} s`, right, height - 6); ctx.textAlign = 'left';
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
    let minimum = Infinity, maximum = -Infinity;
    for (const {values} of lines) for (const value of values) if (Number.isFinite(value)) {
      minimum = Math.min(minimum, value); maximum = Math.max(maximum, value);
    }
    ctx.textAlign = rightAxis ? 'left' : 'right';
    ctx.fillStyle = '#537365'; ctx.fillText(unit, textX, top - 6);
    if (!Number.isFinite(minimum)) continue;
    hasData = true;
    const margin = Math.max(.01, (maximum - minimum) * .12);
    const center = (minimum + maximum) / 2, half = ((maximum - minimum) / 2 + margin) / (scales?.[unit] ?? 1);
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

export function historyPlot({canvas, picker, readings, clock, empty, specs, visibleFrames, seek, scaleControls = []}) {
  let hoverX = null, state, active = [];
  const buttons = [], values = new Map();
  const scales = scaleControls.length ? {} : null;
  const pickFrame = (clientX, frames) => chartSample(canvas, clientX, frames, scales ? LEFT : RIGHT);
  for (const control of scaleControls) control.onchange = () => { scales[control.dataset.scale] = Number(control.value); render(); };
  for (const spec of specs) {
    const button = document.createElement('button');
    button.dataset.key = spec.key; button.textContent = `${spec.label} (${spec.unit})`;
    button.style.setProperty('--trace', spec.color); button.setAttribute('aria-pressed', String(!!spec.initial));
    button.onclick = () => { button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true')); rebuild(); };
    picker.append(button); buttons.push(button);
    const item = document.createElement('span'); item.style.setProperty('--trace', spec.color); values.set(spec.key, item);
  }
  function rebuild() {
    active = specs.filter((spec, index) => buttons[index].getAttribute('aria-pressed') === 'true');
    readings.replaceChildren(...active.map(spec => values.get(spec.key)));
    const units = new Set(active.map(spec => spec.unit));
    for (const control of scaleControls) control.disabled = !units.has(control.dataset.scale);
    canvas.style.height = `${scales ? (units.has('m/s') && units.size > 1 ? 300 : 194) : Math.max(150, units.size * 90 + 24)}px`;
    render();
  }
  function render() {
    if (!state) return;
    const {frames, selected, emptyText, reviewing} = state;
    const frame = hoverX !== null && frames.length ? pickFrame(hoverX, frames) : selected;
    empty.hidden = drawSeries(canvas, frames, frame, active, scales);
    (empty.querySelector('b') ?? empty).textContent = active.length ? emptyText : '请选择通道';
    const base = frames[0]?.time ?? 0;
    clock.textContent = frame ? `${hoverX !== null ? '悬停' : reviewing ? '回看' : '实时'} · ${(frame.time - base).toFixed(3)} s` : '暂无样本';
    for (const spec of active) {
      const value = spec.read(frame);
      values.get(spec.key).textContent = `${spec.label} ${Number.isFinite(value) ? value.toFixed(spec.digits ?? 3) + (spec.unit === '°' ? '' : ' ') + spec.unit : spec.missing ?? '—'}`;
    }
  }
  canvas.onpointermove = event => { if (event.pointerType !== 'touch') { hoverX = event.clientX; render(); } };
  canvas.onpointerleave = canvas.onpointercancel = () => { hoverX = null; render(); };
  canvas.onclick = event => { const frames = visibleFrames(); if (frames.length) seek(pickFrame(event.clientX, frames).id); };
  rebuild();
  return {draw(next) { state = next; render(); }, clearHover() { hoverX = null; }};
}
