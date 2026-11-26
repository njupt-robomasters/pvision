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

// 视角：绕世界 +Z 的方位角、抬升角，默认从车右前方斜俯视（+X 向前、+Y 向左）
const DEFAULT_VIEW = { azimuth: -1.31, elevation: .35 };
const view = { ...DEFAULT_VIEW };

function basis() {
  const ca = Math.cos(view.azimuth), sa = Math.sin(view.azimuth);
  const ce = Math.cos(view.elevation), se = Math.sin(view.elevation);
  return {
    eye: [ce * ca, ce * sa, se],   // 原点指向相机
    right: [-sa, ca, 0],           // 屏幕向右
    up: [-se * ca, -se * sa, ce],  // 屏幕向上
  };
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

  const cx = W / 2, cy = H / 2 + H * .06, scale = Math.min(W, H) * .86;
  const R = q ? matrix(q) : [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const { eye, right, up } = basis();
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  // 近大远小：深度取相机方向投影，FOCAL 越大透视越弱
  const FOCAL = 3.2;
  const projectWorld = (p) => {
    const depth = dot(p, eye);
    const k = FOCAL / Math.max(.6, FOCAL - depth);
    return [cx + dot(p, right) * scale * k, cy - dot(p, up) * scale * k, depth];
  };
  const project = (p) => projectWorld([0, 1, 2].map(i => R[i][0] * p[0] + R[i][1] * p[1] + R[i][2] * p[2]));

  // 地面网格（不随姿态旋转）
  ctx.strokeStyle = '#dfe8e3'; ctx.lineWidth = 1;
  for (let i = -2; i <= 2; i++) {
    const a = projectWorld([i * .22, -.5, 0]), b = projectWorld([i * .22, .5, 0]);
    const c = projectWorld([-.5, i * .22, 0]), d = projectWorld([.5, i * .22, 0]);
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(c[0], c[1]); ctx.lineTo(d[0], d[1]); ctx.stroke();
  }

  // 车体线框：前 0.34 m、宽 0.28 m、高 0.18 m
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
  if (!q) return;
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
          // 串口设备：给出实际枚举到的节点，可点选也可手输（须在 input 入文档后再挂 datalist）
          if (field.name === 'com_port') attachPorts(input);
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

  // 串口候选：输入框下方直接列出本机探测到的设备，点一下就填入；datalist 同时保留
  let portsLoading = false, portSeq = 0;
  async function loadPorts(list, input, hint) {
    if (portsLoading) return;
    portsLoading = true;
    try {
      const data = await request('link/ports');
      const paths = data.ports ?? [];
      if (paths.length || !list.options.length) {
        list.replaceChildren(...paths.map(path => {
          const option = document.createElement('option');
          option.value = path;
          return option;
        }));
      }
      if (!hint) return;
      if (!paths.length) { hint.textContent = '未探测到串口，可直接填写设备路径'; return; }
      hint.replaceChildren(document.createTextNode('本机串口：'));
      for (const path of paths) {
        const chip = document.createElement('button');
        chip.type = 'button'; chip.className = 'port-chip'; chip.textContent = path;
        chip.onclick = () => { input.value = path; input.dispatchEvent(new Event('input', {bubbles: true})); };
        hint.append(chip);
      }
    } catch {
      if (hint) hint.textContent = '串口探测失败，可直接填写设备路径';
    } finally { portsLoading = false; }
  }
  function attachPorts(input) {
    const list = document.createElement('datalist');
    list.id = `link-port-options-${++portSeq}`;
    input.setAttribute('list', list.id);
    input.autocomplete = 'off';
    const hint = document.createElement('span');
    hint.className = 'port-hint';
    hint.textContent = '正在探测本机串口…';
    input.after(hint, list);
    loadPorts(list, input, hint);
    input.onfocus = () => { if (!list.options.length) loadPorts(list, input, hint); };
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
    } catch (error) { throw error; }  // 页头参数栏负责提示
    finally { busy = false; }
  }

  const form = find('link-form');
  if (form) form.oninput = event => { if (event.target.name) markDirty(); };
  if (form) form.onsubmit = event => { event.preventDefault(); edit('apply').catch(() => {}); };

  // IMU 示意图：拖动旋转视角，复位按钮回到默认斜俯视
  const imu = document.getElementById('link-imu');
  if (imu) {
    imu.style.touchAction = 'none';
    imu.style.cursor = 'grab';
    let drag = null;
    imu.onpointerdown = event => {
      drag = { x: event.clientX, y: event.clientY, azimuth: view.azimuth, elevation: view.elevation };
      imu.setPointerCapture(event.pointerId);
      imu.style.cursor = 'grabbing';
    };
    imu.onpointermove = event => {
      if (!drag) return;
      view.azimuth = drag.azimuth - (event.clientX - drag.x) * .01;
      view.elevation = Math.max(-1.35, Math.min(1.35, drag.elevation + (event.clientY - drag.y) * .01));
    };
    const release = () => { drag = null; imu.style.cursor = 'grab'; };
    imu.onpointerup = release;
    imu.onpointercancel = release;
  }
  const reset = find('link-imu-reset');
  if (reset) reset.onclick = () => { Object.assign(view, DEFAULT_VIEW); };

  const dirty = () => [...inputs].some(([name, input]) => readInput(input) !== applied[name]);

  return {
    dirty,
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
  // 右上角状态：连上并收到四元数才算已上报，频率一起写在徽标里
  const badge = document.getElementById('link-imu-badge');
  if (badge) {
    const hz = Number.isFinite(frame?.link_hz) ? ` · ${frame.link_hz.toFixed(0)} Hz` : '';
    badge.textContent = angles ? `已上报${hz}` : sourceName === null && !frame ? '未连接' : '无数据';
    badge.dataset.state = angles ? 'active' : 'off';
  }
  // 没姿态时用统一的空状态盖住画布，画布本身不再写提示文字
  const empty = document.getElementById('link-imu-empty');
  if (empty) {
    empty.hidden = Boolean(quaternion);
    for (const item of empty.querySelectorAll('[data-step]')) {
      const ok = item.dataset.step === 'link' ? sourceName !== null : Boolean(quaternion);
      item.classList.toggle('ok', ok);
    }
  }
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
  set('link-speed', Number.isFinite(speed) ? `${speed.toFixed(1)} m/s` : '未上报');
  set('link-enemy', colorName(enemy));
  set('link-self', colorName(own));
  set('link-hz', Number.isFinite(frame?.link_hz) ? `${frame.link_hz.toFixed(0)} Hz` : '未上报');
}
