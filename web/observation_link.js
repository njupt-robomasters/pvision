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

function drawEuler(canvas, angles) {
  if (!canvas || !canvas.clientWidth) return;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  const ratio = devicePixelRatio;
  if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) {
    canvas.width = Math.round(W * ratio); canvas.height = Math.round(H * ratio);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#f7faf8'; ctx.fillRect(0, 0, W, H);
  const keys = ['roll', 'pitch', 'yaw'];
  const cell = W / 3;
  for (const [index, key] of keys.entries()) {
    const cx = cell * (index + .5), cy = H * .52;
    const radius = Math.min(cell, H) * .33;
    const value = angles ? angles[index] : null;
    ctx.lineWidth = 8; ctx.lineCap = 'round';
    ctx.strokeStyle = '#e1e9e4';
    ctx.beginPath(); ctx.arc(cx, cy, radius, Math.PI * .75, Math.PI * 2.25); ctx.stroke();
    if (value !== null) {
      // 横滚、俯仰 ±90°，偏航 ±180°
      const span = key === 'yaw' ? Math.PI : Math.PI / 2;
      const fraction = Math.max(-1, Math.min(1, value / span));
      const start = Math.PI * .75, length = Math.PI * 1.5 * (fraction + 1) / 2;
      ctx.strokeStyle = colors[key];
      ctx.beginPath(); ctx.arc(cx, cy, radius, start, start + length); ctx.stroke();
      ctx.strokeStyle = '#7c8f87'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(start + length) * radius, cy + Math.sin(start + length) * radius);
      ctx.stroke();
    }
    ctx.fillStyle = '#19332f'; ctx.textAlign = 'center';
    ctx.font = '600 13px inherit';
    ctx.fillText(value === null ? '—' : `${(value * DEG).toFixed(1)}°`, cx, cy + radius + 22);
    ctx.font = '11px inherit'; ctx.fillStyle = '#597067';
    ctx.fillText(names[key], cx, cy + radius + 40);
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
      const details = document.createElement('details'); details.open = false;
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
  const angles = euler(frame?.rig?.imu?.q_wxyz);
  drawEuler(document.getElementById('link-imu'), angles);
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
