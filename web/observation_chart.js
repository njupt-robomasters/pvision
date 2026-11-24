const WIDTH = 704;
const HEIGHT = 200;
const PLOT_LEFT = 66;
const PLOT_RIGHT = 674;

export function chartIndex(canvas, index, count) {
  const { left, width } = canvas.getBoundingClientRect();
  const position = (index - left) * WIDTH / width;
  const fraction = (position - PLOT_LEFT) / (PLOT_RIGHT - PLOT_LEFT);
  return Math.round(Math.max(0, Math.min(1, fraction)) * (count - 1));
}

export function drawChart(canvas, frames, selected, metric) {
  const pixelWidth = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
  const pixelHeight = Math.max(1, Math.round(pixelWidth * HEIGHT / WIDTH));
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(pixelWidth / WIDTH, 0, 0, pixelHeight / HEIGHT, 0, 0);
  ctx.fillStyle = "#f7f9f8";
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  if (!frames.length) return;

  const values = frames.map((frame) => frame.metrics[metric]);
  const numbers = values.filter(Number.isFinite);
  const floor = metric === "spin" && numbers.some((value) => value < 0) ? -180 : 0;
  const ceiling = Math.max(...numbers, { position_error: .1, heading_error: 10, speed: 2, spin: 180, detections: 4 }[metric]);
  const start = frames[0].time;
  const span = Math.max(0.04, frames.at(-1).time - start);
  const horizontal = (time) => PLOT_LEFT + (PLOT_RIGHT - PLOT_LEFT) * (time - start) / span;
  const vertical = (value) => 161 - 134 * (value - floor) / (ceiling - floor);
  ctx.font = '14px Consolas, monospace';
  ctx.lineWidth = 1;
  ctx.fillStyle = "#416469";
  for (const value of [floor, (floor + ceiling) / 2, ceiling]) {
    const row = vertical(value);
    ctx.fillText(value.toFixed(metric === "position_error" ? 2 : 1), 8, row + 5);
    ctx.strokeStyle = "#d1dfde";
    ctx.beginPath(); ctx.moveTo(PLOT_LEFT, row); ctx.lineTo(PLOT_RIGHT, row); ctx.stroke();
  }
  ctx.fillText(`${start.toFixed(1)} s`, PLOT_LEFT, 187);
  ctx.textAlign = "right";
  ctx.fillText(`${frames.at(-1).time.toFixed(1)} s`, PLOT_RIGHT, 187);
  ctx.textAlign = "left";
  ctx.strokeStyle = "#18816b";
  ctx.lineWidth = 2;
  ctx.beginPath();
  let connected = false;
  values.forEach((value, index) => {
    if (!Number.isFinite(value)) { connected = false; return; }
    const x = horizontal(frames[index].time);
    if (connected) ctx.lineTo(x, vertical(value));
    else ctx.moveTo(x, vertical(value));
    connected = true;
  });
  ctx.stroke();
  const cursor = horizontal(selected.time);
  ctx.strokeStyle = "#9d6554";
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(cursor, 18); ctx.lineTo(cursor, 166); ctx.stroke();
}
