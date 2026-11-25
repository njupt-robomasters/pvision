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

export function drawChart(canvas, frames, selected, metric) {
  return drawSeries(canvas, frames, selected, [{color: '#197f63', read: frame => channelValue(frame, metric)}]);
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
  const lines = series.map(({color, read}) => ({color, values: frames.map(read)}));
  let minimum = Infinity, maximum = -Infinity;
  for (const {values} of lines) for (const value of values) if (Number.isFinite(value)) {
    minimum = Math.min(minimum, value); maximum = Math.max(maximum, value);
  }
  const hasData = Number.isFinite(minimum);
  if (!hasData) { minimum = 0; maximum = 1; }
  const margin = Math.max(.01, (maximum - minimum) * .12);
  const lower = minimum - margin, upper = maximum + margin;
  const bottom = height - 25, right = width - RIGHT;
  const start = frames[0]?.time ?? 0, end = frames.at(-1)?.time ?? 0;
  const horizontal = (time) => LEFT + (right - LEFT) * (time - start) / (end - start || 1);
  const vertical = (value) => bottom - (bottom - 10) * (value - lower) / (upper - lower);
  ctx.lineWidth = 1;
  ctx.font = '11px Consolas, monospace'; ctx.fillStyle = '#537365';
  for (let row = 0; row < 4; row++) {
    const value = lower + (upper - lower) * row / 3;
    const y = vertical(value);
    ctx.strokeStyle = '#e1e9e4'; ctx.beginPath(); ctx.moveTo(LEFT, y); ctx.lineTo(right, y); ctx.stroke();
    if (hasData) ctx.fillText(value.toFixed(2), 9, y + 3);
  }
  if (!hasData) return false;
  ctx.fillText(`${start.toFixed(1)} s`, LEFT, height - 6);
  ctx.textAlign = 'right'; ctx.fillText(`${end.toFixed(1)} s`, right, height - 6); ctx.textAlign = 'left';
  for (const [index, {color, values}] of lines.entries()) {
    ctx.strokeStyle = ctx.fillStyle = color; ctx.lineWidth = 2; ctx.beginPath();
    ctx.setLineDash(index === 2 ? [4, 3] : []);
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
  if (selected) {
    const cursor = horizontal(selected.time);
    ctx.lineWidth = 1; ctx.strokeStyle = '#688077'; ctx.setLineDash([3, 4]);
    ctx.beginPath(); ctx.moveTo(cursor, 6); ctx.lineTo(cursor, bottom); ctx.stroke(); ctx.setLineDash([]);
  }
  return true;
}
