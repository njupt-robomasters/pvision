const WIDTH = 704;
const HEIGHT = 400;
const RAD = Math.PI / 180;

function context(canvas, height = HEIGHT) {
  const width = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
  const pixels = Math.max(1, Math.round(width * height / WIDTH));
  if (canvas.width !== width || canvas.height !== pixels) {
    canvas.width = width;
    canvas.height = pixels;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(width / WIDTH, 0, 0, pixels / height, 0, 0);
  return ctx;
}

function background(ctx, height, top = "#122b39", bottom = "#274a55") {
  const gradient = ctx.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, top);
  gradient.addColorStop(1, bottom);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, WIDTH, height);
}

function path(ctx, points, fill, stroke, closed = true) {
  if (points.some((point) => !point)) return;
  ctx.beginPath();
  points.forEach(([horizontal, vertical], index) => {
    if (!index) ctx.moveTo(horizontal, vertical);
    else ctx.lineTo(horizontal, vertical);
  });
  if (closed) ctx.closePath();
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.stroke(); }
}

function field(ctx, project, minX, maxX, minY, maxY, step = 1) {
  const corners = [[minX, minY, 0], [maxX, minY, 0], [maxX, maxY, 0], [minX, maxY, 0]];
  path(ctx, corners.map(project), "#284852", "#618c92");
  ctx.lineWidth = 1;
  for (let forward = minX; forward <= maxX; forward += step) {
    path(ctx, [[forward, minY, 0], [forward, maxY, 0]].map(project), null, "#3d6069", false);
  }
  for (let left = minY; left <= maxY; left += step) {
    path(ctx, [[minX, left, 0], [maxX, left, 0]].map(project), null, "#3d6069", false);
  }
}

function box(faces, center, size, transform, colors) {
  const corners = Array.from({ length: 8 }, (_, index) => transform(center.map((value, axis) =>
    value + ((index >> axis) & 1 ? 0.5 : -0.5) * size[axis])));
  const sides = [[0, 2, 6, 4], [1, 3, 7, 5], [0, 1, 5, 4], [2, 3, 7, 6], [0, 1, 3, 2], [4, 5, 7, 6]];
  sides.forEach((side, index) => faces.push({ points: side.map((corner) => corners[corner]), color: colors[index % 3] }));
}

function robot(faces, model, colors, plateColor, cameraOnly = false) {
  if (!model) return;
  const [posX, posY, plateZ, heading, radius, radiusDelta, heightDelta] = model;
  const yaw = heading * RAD;
  const transform = ([forward, left, up]) => [posX + forward * Math.cos(yaw) - left * Math.sin(yaw),
    posY + forward * Math.sin(yaw) + left * Math.cos(yaw), up];
  box(faces, [0, 0, plateZ - .21], [.47, .52, .20], transform, colors);
  box(faces, [0, 0, plateZ - .04], [.35, .34, .25], transform, colors);
  for (const forward of [-.17, .17]) {
    for (const left of [-.24, .24]) box(faces, [forward, left, plateZ - .28], [.17, .15, .17], transform, ["#112430", "#213b47", "#314c56"]);
  }
  for (let id = 0; id < 4; id++) {
    const angle = id * Math.PI / 2;
    const depth = radius + (id % 2) * radiusDelta;
    const top = plateZ + (id % 2) * heightDelta;
    const center = transform([-depth * Math.cos(angle), -depth * Math.sin(angle), top]);
    if (cameraOnly && Math.cos(yaw + angle) * center[0] + Math.sin(yaw + angle) * center[1] <= 0) continue;
    const points = [[-.088, .042], [.088, .042], [.088, -.042], [-.088, -.042]].map(([side, up]) =>
      [center[0] - side * Math.sin(yaw + angle), center[1] + side * Math.cos(yaw + angle), top + up]);
    faces.push({ points, color: plateColor });
  }
}

function drawFaces(ctx, faces, project) {
  const visible = [];
  for (const { points, color } of faces) {
    const pixels = points.map(project);
    if (pixels.every(Boolean)) visible.push({ pixels, color, depth: pixels.reduce((sum, point) => sum + point[2], 0) / pixels.length });
  }
  ctx.lineWidth = 1;
  for (const { pixels, color } of visible.sort((first, second) => first.depth - second.depth)) {
    path(ctx, pixels, color, "#183541");
  }
}

function label(ctx, value, horizontal, vertical, color = "#bfd5d8") {
  ctx.font = '16px Consolas, "Microsoft YaHei", monospace';
  ctx.fillStyle = color;
  ctx.fillText(value, horizontal, vertical);
}

function orbit(azimuth, elevation, origin, scale, centerY) {
  return (point) => {
    const [forward, left, up] = point.map((value, index) => value - origin[index]);
    const depth = forward * Math.cos(azimuth) + left * Math.sin(azimuth);
    return [WIDTH / 2 + scale * (forward * Math.sin(azimuth) - left * Math.cos(azimuth)),
      centerY + scale * (depth * Math.sin(elevation) - up * Math.cos(elevation)),
      depth * Math.cos(elevation) + up * Math.sin(elevation)];
  };
}

export function drawCamera(canvas, camera, sample, arena) {
  const ctx = context(canvas);
  background(ctx, HEIGHT, "#0b202c", "#294a57");
  const project = ([forward, left, up]) => [camera.width / 2 - camera.focal * left / forward,
    camera.height / 2 - camera.focal * (up - camera.z) / forward, -forward];
  const [minX, maxX, minY, maxY] = arena.bounds;
  field(ctx, project, Math.max(1, minX), maxX, minY, maxY);
  const faces = [];
  robot(faces, sample.truth, ["#667b80", "#bd7772", "#915954"], "#ed716b", true);
  drawFaces(ctx, faces, project);
  ctx.lineWidth = 2;
  const labels = sample.detections.map(({ id, corners }) => {
    path(ctx, corners, "#7dedc033", "#8ceac4");
    return { id, x: corners.reduce((sum, point) => sum + point[0], 0) / 4,
      y: Math.min(...corners.map((point) => point[1])) };
  }).sort((first, second) => first.x - second.x);
  labels.forEach(({ id, x, y }, index) => {
    const row = y - 12 - (index % 2) * 19;
    ctx.lineWidth = 1;
    path(ctx, [[x, y], [x, row + 2]], null, "#8ceac4", false);
    label(ctx, `A${id + 1}`, Math.min(x - 9, WIDTH - 24), row, "#a0f6d3");
  });
  label(ctx, `合成相机  /  ${camera.width} × ${camera.height}`, 18, 28);
}

export function drawArena(canvas, sample, view, camera, arena) {
  const ctx = context(canvas);
  background(ctx, HEIGHT);
  const [minX, maxX, minY, maxY] = arena?.bounds ?? [0, 10, -4, 4];
  const center = [(minX + maxX) / 2, (minY + maxY) / 2, 0];
  const scale = 48 * view.zoom * 10 / Math.max(maxX - minX, maxY - minY);
  const project = orbit(view.azimuth, view.elevation, center, scale, 217);
  field(ctx, project, minX, maxX, minY, maxY);
  const faces = [];
  if (sample.truth && camera) {
    box(faces, [0.25, 0, camera.z / 2], [.42, .32, camera.z], (point) => point, ["#4d8887", "#69aaa3", "#89c8ba"]);
    const start = project([0, 0, camera.z]);
    const edge = 2 * camera.width / camera.focal;
    for (const side of [-edge, edge]) path(ctx, [start, project([4, side, camera.z])], null, "#70bca6", false);
    robot(faces, sample.truth, ["#995e5b", "#885554", "#ce847b"], "#f19689");
  }
  const marker = sample.armor || sample.model;
  drawFaces(ctx, faces, project);
  if (marker) {
    const [posX, posY, posZ] = marker;
    const [screenX, screenY] = project([posX, posY, posZ]);
    path(ctx, [[posX, posY, 0], [posX, posY, posZ]].map(project), null, "#a0f6d3", false);
    ctx.beginPath(); ctx.arc(screenX, screenY, 5, 0, Math.PI * 2); ctx.fillStyle = "#a0f6d3"; ctx.fill();
  }
  label(ctx, sample.truth ? `场地真值 · ${maxX - minX} × ${maxY - minY} m` : "遥测世界坐标 · 固定观察范围", 18, 28);
  label(ctx, sample.truth ? "青点：估计中心 · X 前 / Y 左 / Z 上" : "青点：收到的遥测位置", 18, 377);
}

export function drawModel(canvas, model) {
  const height = 310;
  const ctx = context(canvas, height);
  background(ctx, height);
  if (!model) { label(ctx, "当前帧没有完整 EKF 状态", 24, 40); return; }
  const project = orbit(0.75, 0.55, [0, 0, 0], 220, 235);
  field(ctx, project, -.55, .55, -.55, .55, .275);
  const faces = [];
  robot(faces, [0, 0, 0.46, ...model.slice(3)], ["#346763", "#47857e", "#70af9f"], "#a1eed2");
  drawFaces(ctx, faces, project);
  label(ctx, "双半径 / 高低交替示意", 18, 28);
}
