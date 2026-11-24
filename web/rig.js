const get = (id) => document.getElementById(id);
const timeline = get("timeline");
const play = get("play");
const status = get("status");
const form = get("settings");
let frames = [];
let interval = 20;
let frame = 0;
let animation = 0;
let startTime = 0;

function contextFor(id, width, height) {
  const canvas = get(id);
  const scale = canvas.clientWidth * devicePixelRatio / width;
  const pixelWidth = Math.max(1, Math.round(width * scale));
  const pixelHeight = Math.max(1, Math.round(height * scale));
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const context = canvas.getContext("2d");
  context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
  return context;
}

function drawRig(sample) {
  const context = contextFor("rig", 800, 320);
  const view = Number(get("view").value) * Math.PI / 180;
  const cosine = Math.cos(view);
  const sine = Math.sin(view);
  function project([forward, left, up]) {
    const depth = forward * cosine + left * sine;
    return [400 + 82 * (forward * sine - left * cosine), 234 + 82 * (depth * 0.42 - up * 0.907),
      depth * 0.907 + up * 0.42];
  }
  context.fillStyle = "#183541";
  context.fillRect(0, 0, 800, 320);
  context.strokeStyle = "#38565f";
  context.lineWidth = 1;
  context.beginPath();
  for (let line = -5; line <= 5; line++) {
    for (const [start, end] of [[[line,-5,0], [line,5,0]], [[-5,line,0], [5,line,0]]]) {
      context.moveTo(...project(start).slice(0, 2));
      context.lineTo(...project(end).slice(0, 2));
    }
  }
  context.stroke();
  const faces = [];
  function box(center, size, transform, colors) {
    const points = [];
    for (let corner = 0; corner < 8; corner++) {
      const point = center.map((value, axis) => value + ((corner >> axis) & 1 ? 0.5 : -0.5) * size[axis]);
      points.push(project(transform(point)));
    }
    const sides = [[0,2,6,4], [1,3,7,5], [0,1,5,4], [2,3,7,6], [0,1,3,2], [4,5,7,6]];
    sides.forEach((side, index) => {
      const polygon = side.map((vertex) => points[vertex]);
      faces.push({ polygon, color: colors[Math.floor(index / 2)], depth: polygon.reduce((sum, point) => sum + point[2], 0) / 4 });
    });
  }
  const yaw = sample[2] * Math.PI / 180;
  const rotateYaw = ([forward, left, up]) => [forward * Math.cos(yaw) - left * Math.sin(yaw), forward * Math.sin(yaw) + left * Math.cos(yaw), up];
  const rotateCamera = (point) => [0, 1, 2].map((axis) => point.reduce((sum, value, column) => sum + value * sample[4 + axis * 3 + column], axis === 2 ? 1.55 : 0));
  const metal = ["#648592", "#496d79", "#91aeb2"];
  box([0,0,0.14], [2.3,1.8,0.28], (point) => point, metal);
  box([0,0,0.42], [1.28,1.35,0.28], rotateYaw, metal);
  for (const left of [-0.61,0.61]) box([0,left,1.03], [0.32,0.16,1.0], rotateYaw, metal);
  box([0,0,0], [1.08,0.96,0.66], rotateCamera, ["#529a89", "#71bda6", "#a0dcc6"]);
  box([0.66,0,0], [0.28,0.60,0.46], rotateCamera, ["#22424e", "#3e646e", "#537c80"]);
  for (const { polygon, color } of faces.sort((first, second) => first.depth - second.depth)) {
    context.beginPath();
    polygon.forEach(([horizontal, vertical], index) => {
      if (index === 0) context.moveTo(horizontal, vertical);
      else context.lineTo(horizontal, vertical);
    });
    context.closePath();
    context.fillStyle = color;
    context.fill();
    context.strokeStyle = "#27434c";
    context.stroke();
  }
}

let extent = 10;
function drawChart() {
  const context = contextFor("chart", 800, 215);
  const horizontal = (index) => 57 + 705 * index / (frames.length - 1);
  const vertical = (angle) => 96 - 74 * angle / extent;
  context.fillStyle = "#f7f9f8";
  context.fillRect(0, 0, 800, 215);
  context.font = "15px monospace";
  context.fillStyle = "#416069";
  context.lineWidth = 1;
  for (const angle of [-extent, 0, extent]) {
    const row = vertical(angle);
    context.fillText(`${angle}°`, 4, row + 5);
    context.strokeStyle = "#ccd9d8";
    context.beginPath(); context.moveTo(57, row); context.lineTo(762, row); context.stroke();
  }
  for (let index = 0; index < frames.length; index += 1000 / interval) {
    context.fillText(`${index * interval / 1000}s`, horizontal(index) - 8, 200);
  }
  for (const column of [0, 1, 2, 3]) {
    context.strokeStyle = column % 2 === 0 ? "#157563" : "#ae6228";
    context.setLineDash(column < 2 ? [5, 5] : []);
    context.lineWidth = column < 2 ? 1.4 : 2.8;
    context.beginPath();
    frames.forEach((sample, index) => {
      if (index === 0) context.moveTo(horizontal(index), vertical(sample[column]));
      else {
        if (column < 2 && sample[column] !== frames[index - 1][column]) context.lineTo(horizontal(index), vertical(frames[index - 1][column]));
        context.lineTo(horizontal(index), vertical(sample[column]));
      }
    });
    context.stroke();
  }
  context.strokeStyle = "#536771";
  context.lineWidth = 1;
  context.beginPath(); context.moveTo(horizontal(frame), 16); context.lineTo(horizontal(frame), 177); context.stroke();
}

function draw() {
  if (!frames.length) return;
  const sample = frames[frame];
  drawRig(sample);
  drawChart();
  timeline.value = frame;
  get("time").textContent = `${(frame * interval / 1000).toFixed(2)} s`;
  get("pose").textContent = `yaw ${sample[2].toFixed(1)}° · pitch ${sample[3].toFixed(1)}°`;
}

function pause() {
  cancelAnimationFrame(animation);
  animation = 0;
  play.textContent = frame === frames.length - 1 ? "重播" : "播放";
}

function tick(now) {
  const index = Math.max(0, Math.min(frames.length - 1, Math.floor((now - startTime) / interval)));
  if (frame !== index) { frame = index; draw(); }
  if (index === frames.length - 1) pause();
  else animation = requestAnimationFrame(tick);
}

function start() {
  if (frame === frames.length - 1) frame = 0;
  startTime = performance.now() - frame * interval;
  play.textContent = "暂停";
  draw();
  animation = requestAnimationFrame(tick);
}

play.onclick = () => animation ? pause() : start();
timeline.oninput = () => { frame = Number(timeline.value); pause(); draw(); };
get("view").onchange = draw;
new ResizeObserver(draw).observe(get("rig").parentElement);

async function simulate() {
  pause();
  const query = new URLSearchParams(new FormData(form));
  const inputs = [...form.querySelectorAll("input,button")];
  inputs.forEach((input) => { input.disabled = true; });
  play.disabled = timeline.disabled = true;
  status.textContent = "正在计算";
  try {
    const response = await fetch(`/api/response?${query}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    frames = result.frames;
    interval = result.dt_ms;
    extent = Math.max(10, Math.ceil(Math.max(...frames.flatMap((sample) => sample.slice(0, 4).map(Math.abs))) / 10) * 10);
    frame = 0;
    timeline.max = frames.length - 1;
    status.textContent = `${frames.length} 帧 · 仿真完成`;
    start();
  } catch (error) {
    status.textContent = `计算失败（${error.message}）`;
  } finally {
    inputs.forEach((input) => { input.disabled = false; });
    timeline.disabled = play.disabled = !frames.length;
  }
}

form.onsubmit = (event) => { event.preventDefault(); simulate(); };
form.oninput = () => { status.textContent = "参数已改，运行后生效"; };
try {
  const response = await fetch("/api/parameters");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const ranges = await response.json();
  for (const [axis, title] of [["yaw", "偏航 yaw"], ["pitch", "俯仰 pitch"]]) {
    const section = document.createElement("fieldset");
    const legend = document.createElement("legend");
    legend.textContent = title;
    section.append(legend);
    for (const [suffix, caption] of [["deg", "阶跃角度 (°)"], ["hz", "固有频率 (Hz)"], ["damping", "阻尼比 ζ"]]) {
      const name = `${axis}_${suffix}`;
      const [min, max, value] = ranges[name];
      const label = document.createElement("label");
      label.textContent = caption;
      const input = document.createElement("input");
      Object.assign(input, { name, type: "number", min, max, value, step: "any", required: true });
      label.append(input);
      section.append(label);
    }
    get("controls").append(section);
  }
  await simulate();
} catch (error) {
  status.textContent = `连接失败（${error.message}）`;
}
