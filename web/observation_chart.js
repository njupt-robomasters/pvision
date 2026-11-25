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

export function chartSample(canvas, clientX, frames) {
  const rect = canvas.getBoundingClientRect();
  const fraction = Math.max(0, Math.min(1, (clientX - rect.left - LEFT) / (rect.width - LEFT - RIGHT)));
  const time = frames[0].time + fraction * (frames.at(-1).time - frames[0].time);
  return nearestSample(frames, time);
}

export function drawSeries(canvas, frames, selected, series) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return false;
  const ratio = devicePixelRatio;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const bottom = height - 25, right = width - RIGHT;
  const start = frames[0]?.time ?? 0, end = frames.at(-1)?.time ?? 0;
  const horizontal = (time) => LEFT + (right - LEFT) * (time - start) / (end - start || 1);
  ctx.font = '11px Consolas, monospace'; ctx.fillStyle = '#537365';
  ctx.fillText(`${start.toFixed(1)} s`, LEFT, height - 6);
  ctx.textAlign = 'right'; ctx.fillText(`${end.toFixed(1)} s`, right, height - 6); ctx.textAlign = 'left';
  const units = [...new Set(series.map(line => line.unit ?? ''))];
  let hasData = false;
  for (const [index, unit] of units.entries()) {
    const lines = series.filter(line => (line.unit ?? '') === unit).map(line => ({...line, values: frames.map(line.read)}));
    const top = index * bottom / units.length + 16, base = (index + 1) * bottom / units.length - 5;
    let minimum = Infinity, maximum = -Infinity;
    for (const {values} of lines) for (const value of values) if (Number.isFinite(value)) {
      minimum = Math.min(minimum, value); maximum = Math.max(maximum, value);
    }
    ctx.fillStyle = '#537365'; ctx.fillText(unit, 8, top - 4);
    if (!Number.isFinite(minimum)) continue;
    hasData = true;
    const margin = Math.max(.01, (maximum - minimum) * .12);
    const low = minimum - margin, high = maximum + margin;
    const vertical = value => base - (base - top) * (value - low) / (high - low);
    for (const fraction of [.1, .5, .9]) {
      const value = low + fraction * (high - low), row = vertical(value);
      ctx.lineWidth = 1; ctx.strokeStyle = '#e1e9e4'; ctx.beginPath(); ctx.moveTo(LEFT, row); ctx.lineTo(right, row); ctx.stroke();
      ctx.fillText(value.toFixed(2), 8, row + 3);
    }
    for (const {color, values, dash = []} of lines) {
      ctx.strokeStyle = ctx.fillStyle = color; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.setLineDash(dash);
      let previous = false;
      values.forEach((value, sample) => {
        if (!Number.isFinite(value)) { previous = false; return; }
        const x = horizontal(frames[sample].time), y = vertical(value);
        if (previous) ctx.lineTo(x, y);
        else { ctx.moveTo(x, y); ctx.fillRect(x - 1, y - 1, 2, 2); }
        previous = true;
      });
      ctx.stroke(); ctx.setLineDash([]);
    }
  }
  if (selected) {
    const cursor = horizontal(selected.time);
    ctx.lineWidth = 1; ctx.strokeStyle = '#688077'; ctx.setLineDash([3, 4]);
    ctx.beginPath(); ctx.moveTo(cursor, 6); ctx.lineTo(cursor, bottom); ctx.stroke(); ctx.setLineDash([]);
  }
  return hasData;
}

export function historyPlot({canvas, picker, readings, clock, empty, specs, visibleFrames, seek}) {
  let hoverX = null, state, active = [];
  const buttons = [], values = new Map();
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
    canvas.style.height = `${Math.max(150, new Set(active.map(spec => spec.unit)).size * 90 + 24)}px`;
    render();
  }
  function render() {
    if (!state) return;
    const {frames, selected, emptyText, reviewing} = state;
    const frame = hoverX !== null && frames.length ? chartSample(canvas, hoverX, frames) : selected;
    empty.hidden = drawSeries(canvas, frames, frame, active);
    empty.textContent = active.length ? emptyText : '请选择通道';
    clock.textContent = frame ? `${hoverX !== null ? '悬停' : reviewing ? '回看' : '实时'} · ${frame.time.toFixed(3)} s` : '暂无样本';
    for (const spec of active) {
      const value = spec.read(frame);
      values.get(spec.key).textContent = `${spec.label} ${Number.isFinite(value) ? value.toFixed(spec.digits ?? 3) + (spec.unit === '°' ? '' : ' ') + spec.unit : spec.missing ?? '—'}`;
    }
  }
  canvas.onpointermove = event => { if (event.pointerType !== 'touch') { hoverX = event.clientX; render(); } };
  canvas.onpointerleave = canvas.onpointercancel = () => { hoverX = null; render(); };
  canvas.onclick = event => { const frames = visibleFrames(); if (frames.length) seek(chartSample(canvas, event.clientX, frames).id); };
  rebuild();
  return {draw(next) { state = next; render(); }, clearHover() { hoverX = null; }};
}
