const WIDTH = 704;
const HEIGHT = 400;
const TILT_SIN = Math.sin(Math.PI / 12), TILT_COS = Math.cos(Math.PI / 12);
const LIVERY = {
  red: { body: ['#913e35', '#ad4a3b', '#cc6750', '#e8896b'], lamp: '#ff4d52' },
  blue: { body: ['#275e98', '#3574aa', '#4e91c2', '#8ec2e5'], lamp: '#389cff' },
  unknown: { body: ['#52605b', '#64746d', '#768980', '#adbeb5'], lamp: '#d8e0dc' },
};
const livery = (color) => LIVERY[color] ?? LIVERY.unknown;

function context(canvas, height = HEIGHT) {
  const width = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
  const pixels = Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio));
  if (canvas.width !== width || canvas.height !== pixels) {
    canvas.width = width;
    canvas.height = pixels;
  }
  const ctx = canvas.getContext("2d");
  const scale = Math.min(width / WIDTH, pixels / height);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, pixels);
  ctx.setTransform(scale, 0, 0, scale, (width - WIDTH * scale) / 2, (pixels - height * scale) / 2);
  return ctx;
}

function background(ctx, height, top = "#122b39", bottom = "#274a55", width = WIDTH) {
  const gradient = ctx.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, top);
  gradient.addColorStop(1, bottom);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, width, height);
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

function field(ctx, project, minX, maxX, minY, maxY, step = 1, projectPath = points => points.map(project)) {
  const corners = [[minX, minY, 0], [maxX, minY, 0], [maxX, maxY, 0], [minX, maxY, 0]];
  ctx.lineWidth = 1;
  path(ctx, projectPath(corners), "#324742", "#6e8980");
  for (let forward = minX; forward <= maxX; forward += step) {
    path(ctx, projectPath([[forward, minY, 0], [forward, maxY, 0]], false), null, "#496259", false);
  }
  for (let left = minY; left <= maxY; left += step) {
    path(ctx, projectPath([[minX, left, 0], [maxX, left, 0]], false), null, "#496259", false);
  }
}

function box(faces, center, size, transform, colors) {
  const corners = Array.from({ length: 8 }, (_, index) => transform(center.map((value, axis) =>
    value + ((index >> axis) & 1 ? 0.5 : -0.5) * size[axis])));
  const sides = [[0, 2, 6, 4], [1, 3, 7, 5], [0, 1, 5, 4], [2, 3, 7, 6], [0, 1, 3, 2], [4, 5, 7, 6]];
  sides.forEach((side, index) => faces.push({ points: side.map((corner) => corners[corner]), color: colors[index % 3] }));
}

function shell(faces, transform, lower, upper, colors) {
  for (let edge = 0; edge < lower.length; edge++) {
    const next = (edge + 1) % lower.length;
    faces.push({ points: [lower[edge], lower[next], upper[next], upper[edge]].map(transform), color: colors[edge % colors.length] });
  }
  faces.push({ points: upper.map(transform), color: colors.at(-1) });
}

function bevelRing(length, width, z, cut) {
  return [[length - cut, width], [length, width - cut], [length, -width + cut], [length - cut, -width],
    [-length + cut, -width], [-length, -width + cut], [-length, width - cut], [-length + cut, width]].map(([x, y]) => [x, y, z]);
}

function wheel(faces, transform, x, y, z) {
  const outside = Math.sign(y);
  const ring = (radius, offset) => Array.from({ length: 12 }, (_, index) => {
    const angle = index * Math.PI / 6;
    return [x + radius * Math.cos(angle), y + outside * offset, z + radius * Math.sin(angle)];
  });
  shell(faces, transform, ring(.093, -.043), ring(.093, .044), ['#202c2b', '#32403f', '#263430', '#394743']);
  shell(faces, transform, ring(.061, .045), ring(.049, .052), ['#53645d', '#87988e', '#aab8ae']);
}

function robot(faces, model, colors, plateColor, cameraOnly = false) {
  if (!model) return;
  const [posX, posY, plateZ, yaw, radius = .29, radiusDelta = .035, heightDelta = .06,
    offsetForward = 0, offsetLeft = 0, bodyLength = .6, bodyWidth = .58,
    armorEdgeHeight = plateZ - .0625] = model;
  const transform = ([forward, left, up]) => [posX + forward * Math.cos(yaw) - left * Math.sin(yaw),
    posY + forward * Math.sin(yaw) + left * Math.cos(yaw), up];
  const deck = plateZ - armorEdgeHeight - .0625 + .22;
  const halfLength = bodyLength / 2, halfWidth = bodyWidth / 2;
  const neutral = ['#3a4945', '#58665e', '#607268', '#7c8980'];
  shell(faces, transform, bevelRing(halfLength - .045, halfWidth - .045, deck - .12, .055),
    bevelRing(halfLength - .015, halfWidth - .015, deck, .075), neutral);
  for (const forward of [-halfLength + .07, halfLength - .07])
    for (const left of [-halfWidth + .045, halfWidth - .045]) wheel(faces, transform, forward, left, deck - .125);
  shell(faces, transform, bevelRing(halfLength - .015, halfWidth - .015, deck, .08),
    bevelRing(.28, .21, deck + .075, .08), colors);
  shell(faces, transform, bevelRing(.195, .15, deck + .075, .035), bevelRing(.155, .12, plateZ + .055, .04), neutral);
  shell(faces, transform, bevelRing(.175, .14, plateZ + .055, .045), bevelRing(.135, .105, plateZ + .11, .035), colors);
  box(faces, [-.05, 0, plateZ + .125], [.09, .07, .032], transform, ['#25312d', '#475850', '#839289']);
  for (const side of [-1, 1]) {
    box(faces, [.15, side * .195, deck + .079], [.09, .025, .01], transform, ['#e5eed3']);
    for (const offset of [-.095, -.055, -.015]) box(faces, [offset, side * .06, plateZ + .112], [.015, .058, .006], transform, ['#354d45']);
  }
  for (let id = 0; id < 4; id++) {
    const angle = id * Math.PI / 2;
    const depth = radius + (id % 2) * radiusDelta;
    const top = plateZ + (id % 2) * heightDelta;
    const center = transform([-depth * Math.cos(angle) + (id % 2 ? offsetForward : 0),
      -depth * Math.sin(angle) + (id % 2 ? 0 : offsetLeft), top]);
    if (cameraOnly && Math.cos(yaw + angle) * center[0] + Math.sin(yaw + angle) * center[1] <= 0) continue;
    // 装甲板上沿向车心后仰 15°（与 web/sim/world.py、solver.cpp:143 一致）
    const panel = (halfWidth, halfHeight, depth, offset = 0) => [[-halfWidth, halfHeight], [halfWidth, halfHeight], [halfWidth, -halfHeight], [-halfWidth, -halfHeight]].map(([side, up]) => {
      const back = depth - up * TILT_SIN;
      return [center[0] - (offset + side) * Math.sin(yaw + angle) - back * Math.cos(yaw + angle),
        center[1] + (offset + side) * Math.cos(yaw + angle) - back * Math.sin(yaw + angle), top + up * TILT_COS];
    });
    const socket = panel(.09, .075, -.003);
    const mount = panel(.072, .028, -depth + .09);
    for (const point of mount) point[2] -= .035 + (id % 2) * heightDelta;
    shell(faces, (point) => point, mount, socket, neutral);
    faces.push({ points: panel(.07, .0625, 0), color: '#263831' });
    for (const offset of [-.0675, .0675]) faces.push({ points: panel(.005, .028, .004, offset), color: plateColor });
  }
}

function drawFaces(ctx, faces, projectPath) {
  const visible = [];
  for (const { points, color } of faces) {
    const pixels = projectPath(points);
    if (pixels.length >= 3 && pixels.every(Boolean)) visible.push({ pixels, color, depth: pixels.reduce((sum, point) => sum + point[2], 0) / pixels.length });
  }
  ctx.lineWidth = .6;
  for (const { pixels, color } of visible.sort((first, second) => first.depth - second.depth)) {
    path(ctx, pixels, color, '#17272255');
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
  const {width, height, focal, basis, z} = camera;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width; canvas.height = height;
    canvas.style.setProperty('--camera-ratio', width / height);
  }
  const ctx = canvas.getContext('2d');
  background(ctx, height, '#122321', '#3e5750', width);
  const cameraPoint = ([forward, left, up]) => basis.map(axis => axis[0] * forward + axis[1] * left + axis[2] * (up - z));
  const project = ([forward, left, up]) => [width / 2 - focal * left / forward,
    height / 2 - focal * up / forward, -forward];
  const near = .01;
  const projectPath = (points, closed = true) => {
    const local = points.map(cameraPoint), clipped = [];
    for (const [index, current] of local.entries()) {
      const previous = index ? local[index - 1] : closed ? local.at(-1) : null;
      if (previous && (previous[0] >= near) !== (current[0] >= near)) {
        const fraction = (near - previous[0]) / (current[0] - previous[0]);
        clipped.push(previous.map((value, axis) => value + fraction * (current[axis] - value)));
      }
      if (current[0] >= near) clipped.push(current);
    }
    return clipped.map(project);
  };
  const [minX, maxX, minY, maxY] = arena.bounds;
  field(ctx, null, Math.max(1, minX), maxX, minY, maxY, 1, projectPath);
  const faces = [];
  const colors = livery(sample.team_color);
  robot(faces, sample.truth, colors.body, colors.lamp, true);
  drawFaces(ctx, faces, projectPath);
  ctx.lineWidth = 2;
  const toPixel = point => {
    const local = cameraPoint(point);
    return local[0] > near ? project(local) : null;
  };
  const aimPixel = sample.aim?.aim_point ? toPixel(sample.aim.aim_point) : null;
  const centroid = corners => corners.reduce((sum, point) => [sum[0] + point[0] / 4, sum[1] + point[1] / 4], [0, 0]);
  // 选中板：离 Aimer 瞄准点投影最近的检测框
  const chosen = aimPixel && sample.detections.length ? sample.detections.reduce((best, item) => {
    const [x, y] = centroid(item.corners);
    const distance = Math.hypot(x - aimPixel[0], y - aimPixel[1]);
    return distance < best[1] ? [item.id, distance] : best;
  }, [null, Infinity])[0] : null;
  const labels = sample.detections.map(({ id, corners }) => {
    const selected = id === chosen;
    path(ctx, corners, selected ? '#f9cf493a' : '#7dedc033', selected ? '#f9cf49' : '#8ceac4');
    return { id, x: corners.reduce((sum, point) => sum + point[0], 0) / 4,
      y: Math.min(...corners.map((point) => point[1])) };
  }).sort((first, second) => first.x - second.x);
  labels.forEach(({ id, x, y }, index) => {
    const row = y - 12 - (index % 2) * 19;
    ctx.lineWidth = 1;
    path(ctx, [[x, y], [x, row + 2]], null, "#8ceac4", false);
    label(ctx, `A${id + 1}`, Math.min(x - 9, width - 24), Math.max(16, row), "#a0f6d3");
  });
  const unit = Math.max(1, width / 704);
  // 云台光轴（画面中心）与 Aimer 瞄准点；两者的偏差就是 Shooter 判定前的瞄准误差
  ctx.lineWidth = 1.5 * unit;
  path(ctx, [[width / 2 - 14 * unit, height / 2], [width / 2 + 14 * unit, height / 2]], null, '#e6efeb99', false);
  path(ctx, [[width / 2, height / 2 - 14 * unit], [width / 2, height / 2 + 14 * unit]], null, '#e6efeb99', false);
  if (aimPixel) {
    ctx.strokeStyle = sample.aim.shoot ? '#ff6b5b' : '#f9cf49'; ctx.lineWidth = 2 * unit;
    ctx.beginPath(); ctx.arc(aimPixel[0], aimPixel[1], 9 * unit, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.fillStyle = '#50e080';
  for (const bullet of sample.shots?.bullets ?? []) {
    const pixel = toPixel(bullet);
    if (pixel) { ctx.beginPath(); ctx.arc(pixel[0], pixel[1], 3.5 * unit, 0, Math.PI * 2); ctx.fill(); }
  }
  ctx.strokeStyle = '#a2b6a055'; ctx.lineWidth = 1;
  for (const [x, y, dx, dy] of [[16, 16, 1, 1], [width - 16, 16, -1, 1], [16, height - 16, 1, -1], [width - 16, height - 16, -1, -1]]) {
    path(ctx, [[x + 12 * dx, y], [x, y], [x, y + 12 * dy]], null, '#adcbb288', false);
  }
  label(ctx, `${width} × ${height}`, 31, 40, '#bacebf');
}

export function drawArena(canvas, sample, view, camera, arena) {
  const ctx = context(canvas);
  background(ctx, HEIGHT, '#172c28', '#2e4940');
  const [minX, maxX, minY, maxY] = arena?.bounds ?? [0, 10, -4, 4];
  const center = view.follow ? [sample.truth[0], sample.truth[1], .18] : [(minX + maxX) / 2, (minY + maxY) / 2, 0];
  const scale = view.zoom * (view.follow ? 204 : 480 / Math.max(maxX - minX, maxY - minY));
  const project = orbit(view.azimuth, view.elevation, center, scale, 217);
  field(ctx, project, minX, maxX, minY, maxY);
  const faces = [];
  if (sample.truth && camera) {
    box(faces, [0.25, 0, camera.z / 2], [.42, .32, camera.z], (point) => point, ["#4d8887", "#69aaa3", "#89c8ba"]);
    const start = project([0, 0, camera.z]);
    const edge = 2 * camera.width / camera.focal;
    for (const side of [-edge, edge]) {
      const end = camera.basis[0].map((value, axis) => 4 * value + side * camera.basis[1][axis]);
      end[2] += camera.z;
      path(ctx, [start, project(end)], null, "#70bca6", false);
    }
    const colors = livery(sample.team_color);
    robot(faces, sample.truth, colors.body, colors.lamp);
  }
  const marker = sample.armor || sample.model;
  drawFaces(ctx, faces, points => points.map(project));
  if (marker) {
    const [posX, posY, posZ] = marker;
    const [screenX, screenY] = project([posX, posY, posZ]);
    path(ctx, [[posX, posY, 0], [posX, posY, posZ]].map(project), null, "#a0f6d3", false);
    ctx.beginPath(); ctx.arc(screenX, screenY, 5, 0, Math.PI * 2); ctx.fillStyle = "#a0f6d3"; ctx.fill();
  }
  const aimPoint = sample.aim?.aim_point;
  if (aimPoint) {
    const [screenX, screenY] = project(aimPoint.slice(0, 3));
    ctx.strokeStyle = sample.aim.shoot ? '#ff6b5b' : '#f9cf49'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(screenX, screenY, 7, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.fillStyle = '#50e080';
  for (const bullet of sample.shots?.bullets ?? []) {
    const [screenX, screenY] = project(bullet);
    ctx.beginPath(); ctx.arc(screenX, screenY, 3, 0, Math.PI * 2); ctx.fill();
  }
  label(ctx, `${view.follow ? '跟车视角' : '全场视角'}  /  ${maxX - minX} × ${maxY - minY} m`, 18, 68);
  if (marker) label(ctx, `绿点 · 估计中心${aimPoint ? '  黄圈 · 瞄准点' : ''}${sample.shots?.bullets?.length ? '  绿弹 · 弹丸' : ''}`, 18, 377);
}

export function drawModel(canvas, model, teamColor, view = [0, 0]) {
  const height = 310;
  const ctx = context(canvas, height);
  if (!model) { ctx.textAlign = 'center'; label(ctx, '等待完整模型状态', WIDTH / 2, 163, '#527466'); ctx.textAlign = 'left'; return; }
  const project = orbit(0.85 + view[0], 0.42 + view[1], [0, 0, 0], 318, 245);
  for (let line = -3; line <= 3; line++) {
    path(ctx, [[line * .2, -.6, 0], [line * .2, .6, 0]].map(project), null, '#c4d4ca', false);
    path(ctx, [[-.6, line * .2, 0], [.6, line * .2, 0]].map(project), null, '#c4d4ca', false);
  }
  const shadow = project([0, 0, 0]);
  ctx.fillStyle = '#77968944'; ctx.beginPath(); ctx.ellipse(shadow[0], shadow[1], 128, 38, 0, 0, Math.PI * 2); ctx.fill();
  const faces = [];
  const colors = livery(teamColor);
  // EKF 的 z 以云台转轴为零点：实车帧直接给出 -0.5 m 量级（frames.py 未加 lift），仿真帧里已是加过 0.85 m 相机高度的离地高度。
  // robot() 的车体固定落在离地 0.22 m 的 deck 上，装甲板/上机身按 plateZ 摆放，plateZ 一旦低于 deck 整车就倒过来。
  // 卡片只按模型自身比例重建，装甲板中心取名义高度（deck 0.22 + 0.0725），车体立在网格上、车顶朝上。
  // slice(3, 11) 丢掉第 11 项装甲板下边缘高度：仿真帧里它也带了相机高度，会把 deck 拉到地面以下。
  robot(faces, [0, 0, .2925, ...model.slice(3, 11)], colors.body, colors.lamp);
  drawFaces(ctx, faces, points => points.map(project));
}
