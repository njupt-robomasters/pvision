const byId = (id) => document.getElementById(id);
const canvas = byId("field");
const context = canvas.getContext("2d");
const timeline = byId("timeline");
const play = byId("play");
const previous = byId("previous");
const next = byId("next");
const speed = byId("speed");
const trail = byId("trail");
const grid = byId("grid");
const status = byId("status");
let frames = [];
let fps = 0;
let frame = 0;
let playing = false;
let originTime = 0;
let originFrame = 0;
let animation = 0;

function drawField() {
  if (!frames.length) return;
  const width = canvas.clientWidth;
  if (!width) return;
  const height = width * 0.6;
  const ratio = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  context.setTransform(canvas.width / 900, 0, 0, canvas.height / 540, 0, 0);
  context.fillStyle = "#183541";
  context.fillRect(0, 0, 900, 540);
  const projectX = (value) => 114 + 56 * value;
  const projectY = (value) => 488 - 56 * value;
  context.fillStyle = "#203f49";
  context.fillRect(114, 40, 672, 448);
  context.font = "16px Consolas, monospace";
  context.fillStyle = "#abc3c3";
  context.strokeStyle = "#38565f";
  context.lineWidth = 1;
  context.beginPath();
  for (let column = 0; column <= 12; column++) {
    const pixel = projectX(column);
    if (grid.checked) { context.moveTo(pixel, 40); context.lineTo(pixel, 488); }
    if (column % 2 === 0) context.fillText(String(column), pixel - 5, 514);
  }
  for (let row = 0; row <= 8; row++) {
    const pixel = projectY(row);
    if (grid.checked) { context.moveTo(114, pixel); context.lineTo(786, pixel); }
    if (row % 2 === 0) context.fillText(String(row), 88, pixel + 5);
  }
  context.stroke();
  context.fillText("X/m", 803, 512);
  context.fillText("Y/m", 72, 25);
  context.lineWidth = 2;
  context.strokeStyle = "#799b9c";
  context.strokeRect(114, 40, 672, 448);
  if (trail.checked) {
    context.beginPath();
    for (const [index, [posX, posY]] of frames.entries()) {
      if (index === 0) context.moveTo(projectX(posX), projectY(posY));
      else context.lineTo(projectX(posX), projectY(posY));
    }
    context.setLineDash([5, 8]);
    context.strokeStyle = "#769997";
    context.stroke();
    context.setLineDash([]);
    context.beginPath();
    for (let index = 0; index <= frame; index++) {
      const [posX, posY] = frames[index];
      if (index === 0) context.moveTo(projectX(posX), projectY(posY));
      else context.lineTo(projectX(posX), projectY(posY));
    }
    context.strokeStyle = "#8ce0c3";
    context.lineWidth = 3;
    context.stroke();
  }
  const [posX, posY, heading] = frames[frame];
  context.save();
  context.translate(projectX(posX), projectY(posY));
  context.rotate(-heading * Math.PI / 180);
  context.fillStyle = "#112a35";
  for (const offsetX of [-16, 5]) {
    for (const offsetY of [-16, 8]) context.fillRect(offsetX, offsetY, 12, 8);
  }
  context.fillStyle = "#8ce0c3";
  context.fillRect(-18, -10, 36, 20);
  context.fillStyle = "#174d48";
  context.beginPath();
  context.moveTo(10, 0); context.lineTo(-4, -6); context.lineTo(-4, 6);
  context.fill();
  context.restore();
}

function display(index) {
  frame = index;
  timeline.value = String(index);
  const [posX, posY, heading] = frames[index];
  byId("pos-x").textContent = `${posX.toFixed(2)} m`;
  byId("pos-y").textContent = `${posY.toFixed(2)} m`;
  byId("heading").textContent = `${heading.toFixed(1)}°`;
  byId("frame").textContent = `${index + 1} / ${frames.length}`;
  byId("time").textContent = `${(index / fps).toFixed(2)} / ${((frames.length - 1) / fps).toFixed(2)} s`;
  previous.disabled = index === 0;
  next.disabled = index === frames.length - 1;
  drawField();
}

function pause() {
  cancelAnimationFrame(animation);
  playing = false;
  play.textContent = frame === frames.length - 1 ? "重播" : "播放";
  status.textContent = frame === frames.length - 1 ? "回放结束" : "已暂停";
}

function tick(now) {
  const elapsed = Math.max(0, now - originTime) * Number(speed.value) / 1000;
  const index = Math.min(frames.length - 1, originFrame + Math.floor(elapsed * fps));
  if (index !== frame) display(index);
  if (index === frames.length - 1) pause();
  else animation = requestAnimationFrame(tick);
}

play.onclick = () => {
  if (playing) { pause(); return; }
  if (frame === frames.length - 1) display(0);
  originFrame = frame;
  originTime = performance.now();
  playing = true;
  play.textContent = "暂停";
  status.textContent = "播放中";
  animation = requestAnimationFrame(tick);
};

function seek(index) {
  display(index);
  pause();
}
timeline.oninput = () => seek(Number(timeline.value));
previous.onclick = () => seek(frame - 1);
next.onclick = () => seek(frame + 1);
speed.onchange = () => { originFrame = frame; originTime = performance.now(); };
grid.onchange = trail.onchange = drawField;
new ResizeObserver(drawField).observe(canvas);

try {
  const response = await fetch("./scene.json");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const scene = await response.json();
  if (!(Number.isFinite(scene.fps) && scene.fps > 0 && Array.isArray(scene.frames) &&
        scene.frames.length >= 2 && scene.frames.every((pose) => Array.isArray(pose) &&
          pose.length === 3 && pose.every(Number.isFinite)))) throw new Error("场景数据格式有误");
  ({ frames, fps } = scene);
  timeline.max = String(frames.length - 1);
  timeline.disabled = play.disabled = false;
  byId("source").textContent = `合成示例 · ${fps} Hz`;
  display(0);
  status.textContent = "就绪";
} catch (error) {
  status.textContent = `场景载入失败（${error.message}）`;
}
