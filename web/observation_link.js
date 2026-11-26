import { request, post } from './workbench.js';

// 下位机通信：参数面板（串口、弹速区间）+ IMU 三欧拉角可视化 + 上报数据

const DEG = 180 / Math.PI;

// 四元数 → ZYX 欧拉角（与 C++ tools::eulers(R, 2, 1, 0) 同序）
export function euler(q) {
  if (!Array.isArray(q) || q.length !== 4 || !q.every(Number.isFinite)) return null;
  const [w, x, y, z] = q;
  const roll = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y));
  const pitch = Math.asin(Math.max(-1, Math.min(1, 2 * (w * y - z * x))));
  const yaw = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
  return [roll, pitch, yaw];
}

const colors = { roll: '#1766a1', pitch: '#13755b', yaw: '#985113' };
const names = { roll: '横滚 Roll', pitch: '俯仰 Pitch', yaw: '偏航 Yaw' };

// 四元数 → 旋转矩阵（世界 ← 本体）
function matrix(q) {
  const [w, x, y, z] = q;
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
}

// 三维姿态示意图：按 IMU 四元数画车体线框，前方为 +X、左方为 +Y、上方为 +Z
function drawEuler(canvas, q) {
  if (!canvas || !canvas.clientWidth) return;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  const ratio = devicePixelRatio;
  if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) {
    canvas.width = Math.round(W * ratio); canvas.height = Math.round(H * ratio);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.fillStyle = '#f7faf8'; ctx.fillRect(0, 0, W, H);

  const cx = W / 2, cy = H / 2, scale = Math.min(W, H) * .95;
  const R = q ? matrix(q) : [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  // 相机略高的斜俯视角，正交投影 + 轻微透视
  const view = [[.82, -.5, .28], [0, .28, .96], [-.5, -.82, .18]];
  const project = ([x, y, z]) => {
    const w = [0, 1, 2].map(i => R[i][0] * x + R[i][1] * y + R[i][2] * z);
    const p = [0, 1, 2].map(i => view[i][0] * w[0] + view[i][1] * w[1] + view[i][2] * w[2]);
    const depth = 1 / (1 + Math.max(-.6, Math.min(.6, p[2] * .35)));
    return [cx + p[0] * scale * depth, cy - p[1] * scale * depth, p[2]];
  };

  // 地面网格（不随姿态旋转）
  ctx.strokeStyle = '#dfe8e3'; ctx.lineWidth = 1;
  for (let i = -2; i <= 2; i++) {
    const a = projectGround([i * .22, -.5, 0]), b = projectGround([i * .22, .5, 0]);
    const c = projectGround([-.5, i * .22, 0]), d = projectGround([.5, i * .22, 0]);
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(c[0], c[1]); ctx.lineTo(d[0], d[1]); ctx.stroke();
  }
  function projectGround([x, y, z]) {
    const p = [0, 1, 2].map(i => view[i][0] * x + view[i][1] * y + view[i][2] * z);
    return [cx + p[0] * scale, cy - p[1] * scale];
  }

  // 车体线框：前 0.30 m、宽 0.24 m、高 0.16 m
  const hx = .17, hy = .14, hz = .09;
  const corners = [];
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1])
    corners.push([sx * hx, sy * hy, sz * hz]);
  const edges = [[0,1],[0,2],[0,4],[1,3],[1,5],[2,3],[2,6],[3,7],[4,5],[4,6],[5,7],[6,7]];
  const points = corners.map(project);
  ctx.strokeStyle = '#3f5f54'; ctx.lineWidth = 1.6;
  for (const [a, b] of edges) {
    ctx.beginPath(); ctx.moveTo(points[a][0], points[a][1]); ctx.lineTo(points[b][0], points[b][1]); ctx.stroke();
  }
  // 前面板（+X）填色，指示车头朝向
  const front = [0,1,3,2].map(i => points[i]);
  ctx.fillStyle = q ? 'rgba(20,116,96,.22)' : 'rgba(20,116,96,.08)';
  ctx.beginPath(); ctx.moveTo(front[0][0], front[0][1]);
  for (const p of front.slice(1)) ctx.lineTo(p[0], p[1]);
  ctx.closePath(); ctx.fill();

  // 三根机体轴
  const axes = [[[.55, 0, 0], '#1766a1', '+X 前'], [[0, .55, 0], '#13755b', '+Y 左'], [[0, 0, .45], '#985113', '+Z 上']];
  ctx.lineWidth = 2;
  for (const [axis, color, text] of axes) {
    const end = project(axis);
    ctx.strokeStyle = color;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(end[0], end[1]); ctx.stroke();
    ctx.fillStyle = color; ctx.font = '11px inherit'; ctx.textAlign = 'center';
    ctx.fillText(text, end[0], end[1] - 6);
  }
  if (!q) {
    ctx.fillStyle = '#597067'; ctx.font = '13px inherit'; ctx.textAlign = 'center';
    ctx.fillText('等待下位机上报四元数', cx, H - 16);
  }
}

export function setupLink(section) {
  if (!section) return {show() {}, apply() {}, refresh() {}};
  const find = id => section.querySelector(`#${id}`) ?? document.getElementById(id);
  const host = document.getElementById('link-groups');
  const inputs = new Map();
  let loaded = false, busy = false, applied = {}, currentSource = null;

  const readInput = input => input.type === 'checkbox' ? input.checked
    : input.tagName === 'SELECT' ? input.value
    : input.type === 'number' ? input.valueAsNumber : input.value;
  const writeInput = (input, value) => { if (input.type === 'checkbox') input.checked = value; else input.value = value; };

  function markDirty() {
    for (const [name, input] of inputs) {
      const label = input.closest('label');
      if (label) label.classList.toggle('dirty', readInput(input) !== applied[name]);
    }
  }
  function writeAll(values) {
    for (const [name, input] of inputs) if (name in values) writeInput(input, values[name]);
    markDirty();
  }

  function buildGroups(groups) {
    if (!host) return;
    host.replaceChildren(); inputs.clear();
    for (const group of groups) {
      const details = document.createElement('details'); details.open = true;
      const summary = document.createElement('summary');
      summary.innerHTML = `<span>${group.title}</span><small>${group.origin}</small>`;
      const box = document.createElement('div'); box.className = 'fields';
      for (const field of group.fields) {
        const label = document.createElement('label');
        label.title = `${field.name}${field.hint ? ' · ' + field.hint : ''}`;
        let input;
        if (field.kind === 'bool') {
          input = document.createElement('input'); input.type = 'checkbox'; input.name = field.name;
          label.className = 'check-field'; label.append(input, ` ${field.label}`);
        } else if (field.kind === 'choice') {
          input = document.createElement('select'); input.name = field.name;
          for (const option of field.options ?? []) {
            const item = document.createElement('option'); item.value = option; item.textContent = option;
            input.append(item);
          }
          label.append(`${field.label}${field.unit ? ` (${field.unit})` : ''}`, input);
        } else if (field.kind === 'text') {
          input = document.createElement('input');
          Object.assign(input, {type: 'text', name: field.name, spellcheck: false, required: true});
          label.append(`${field.label}`, input);
        } else {
          input = document.createElement('input');
          Object.assign(input, {type: 'number', name: field.name, step: field.kind === 'int' ? '1' : 'any', required: true});
          if (field.min !== null) input.min = field.min;
          if (field.max !== null) input.max = field.max;
          label.append(`${field.label}${field.unit ? ` (${field.unit})` : ''}`, input);
        }
        inputs.set(field.name, input); box.append(label);
      }
      details.append(summary, box); host.append(details);
    }
  }

  const endpoint = source => `params/${source}/link`;

  async function load(source) {
    busy = true;
    try {
      const data = await request(endpoint(source));
      buildGroups(data.fields);
      applied = data.current; writeAll(applied); loaded = true;
    } catch (error) {
      if (host) host.textContent = `读取失败：${error.message}`;
    }
    busy = false;
  }

  async function edit(action) {
    if (busy || !loaded || !currentSource) return;
    const payload = {action};
    if (action === 'apply') {
      payload.values = Object.fromEntries([...inputs].map(([name, input]) => [name, readInput(input)]));
    }
    busy = true;
    try {
      const data = await post(endpoint(currentSource), payload);
      if (data.current) { applied = data.current; writeAll(applied); }
    } catch (error) { /* 顶部参数栏负责提示 */ }
    busy = false;
  }

  const form = find('link-form');
  if (form) form.oninput = event => { if (event.target.name) markDirty(); };
  if (form) form.onsubmit = event => { event.preventDefault(); edit('apply'); };

  return {
    apply: () => edit('apply'),
    save: () => edit('save'),
    reload: () => edit('reload'),
    show(show, source) {
      document.getElementById('link').hidden = !show;
      const profile = document.getElementById('link-profile');
      if (profile) profile.hidden = !show;
      if (!show) return;
      if (source !== currentSource) {
        currentSource = source;
        loaded = false;
        if (host) host.replaceChildren();
      }
      if (!loaded && !busy) load(source);
    },
  };
}

// 每帧刷新：IMU 姿态与上报数据
export function displayLink(frame, sourceName) {
  const quaternion = Array.isArray(frame?.rig?.imu?.q_wxyz) ? frame.rig.imu.q_wxyz : null;
  const angles = euler(quaternion);
  drawEuler(document.getElementById('link-imu'), quaternion);
  const badge = document.getElementById('link-imu-badge');
  if (badge) badge.textContent = angles ? '已上报' : '无数据';
  const readings = document.getElementById('link-euler');
  if (readings) {
    readings.replaceChildren(...['roll', 'pitch', 'yaw'].map((key, index) => {
      const span = document.createElement('span');
      span.style.setProperty('--trace', colors[key]);
      const value = angles ? angles[index] : null;
      span.textContent = `${names[key]} ${value === null ? '—' : (value * DEG).toFixed(1) + '°'}`;
      return span;
    }));
  }
  const set = (id, text) => { const el = document.getElementById(id); if (el && el.textContent !== text) el.textContent = text; };
  const colorName = color => ({red: '红方', blue: '蓝方'})[color] ?? '未上报';
  const enemy = frame?.team_color;
  const own = frame?.is_red != null ? (frame.is_red ? 'red' : 'blue') : {red: 'blue', blue: 'red'}[enemy] ?? null;
  const speed = sourceName === 'sim' ? frame?.bullet_speed : frame?.bullet_speed_reported;
  set('link-source', sourceName === 'sim' ? '仿真上报' : '实车上报');
  set('link-protocol', frame?.protocol_connected == null ? '—' : frame.protocol_connected ? '已连接' : '未连接');
  set('link-speed', Number.isFinite(speed) ? `${speed.toFixed(1)} m/s` : '未上报');
  set('link-enemy', colorName(enemy));
  set('link-self', colorName(own));
  set('link-color-source', {protocol: '下位机协议', web: '网页设置', config: '配置文件'}[frame?.color_source] ?? '—');
  set('link-fps', frame?.fps != null ? `${frame.fps.toFixed(0)} fps` : '—');
}
