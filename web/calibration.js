import { request, post } from './workbench.js';

// 相机标定页：棋盘格抓拍 → 内参 → 外参。
// 抓拍分两批：内参（相机不动、棋盘格动）与外参（棋盘格不动、云台带动相机转），只留在服务端内存里。
// 抓拍只在预览检测到棋盘格时可用，抓完只记个数，图片不留在页面上。

const MATRIX_CELLS = {camera_matrix: 9, distort_coeffs: 5, R_camera2gimbal: 9, t_camera2gimbal: 3};
const ROWS = ['行1', '行2', '行3'], COLS = ['列1', '列2', '列3'];
const MATRIX_TAGS = {
  camera_matrix: ['fx 横向焦距', '0 固定', 'cx 光心横', '0 固定', 'fy 纵向焦距', 'cy 光心纵', '0 固定', '0 固定', '1 固定'],
  distort_coeffs: ['径向 1', '径向 2', '切向 1', '切向 2', '径向 3'],
  R_camera2gimbal: ROWS.flatMap(row => COLS.map(col => `${row}·${col}`)),
  t_camera2gimbal: ['前向 x (m)', '左向 y (m)', '向上 z (m)'],
};

export function setupCalibration({ready}) {
  const find = id => document.getElementById(id);

  let counts = {intrinsics: 0, handeye: 0};
  let intrinsics = null, handeye = null, current = {}, currentPath = '';
  let busy = false, target = 'intrinsics', detected = false;
  let boardCorners = [], boardTimer = null, patternFilled = false;
  const filled = {};   // 每格填进去的值（已截到 6 位），用来判断用户有没有改

  const setText = (id, text) => { const el = find(id); if (el && el.textContent !== text) el.textContent = text; };
  const fmt = (value, digits) => Number.isFinite(value) ? value.toFixed(digits) : '—';
  const gridHost = name => document.querySelector(`[data-matrix="${name}"]`);

  // ---- 读服务端状态 ----
  async function loadState() {
    try {
      const data = await request('calibration');
      counts = {intrinsics: 0, handeye: 0, ...(data.counts ?? {})};
      intrinsics = data.intrinsics ?? null;
      handeye = data.handeye ?? null;
      current = data.current ?? {};
      currentPath = data.path ?? '';
      // 棋盘格规格只在进页面时填一次：之后用户可能在改，别被刷新覆盖
      if (!patternFilled && data.pattern) {
        patternFilled = true;
        if (find('cal-cols')) find('cal-cols').value = data.pattern.cols;
        if (find('cal-rows')) find('cal-rows').value = data.pattern.rows;
        if (find('cal-square')) find('cal-square').value = data.pattern.square_mm;
      }
      fillMatrices();
      renderCounts();
      renderIntrinsics();
      renderHandeye();
      refreshButtons();
    } catch (error) {
      setText('cal-status', `读取失败：${error.message}`);
    }
  }

  // ---- 内参 / 外参矩阵：每个数一个格子，默认取当前配置文件，求解结果也填到这里 ----
  function buildMatrix(name) {
    const host = gridHost(name);
    if (!host) return;
    const tags = MATRIX_TAGS[name] ?? [];
    host.replaceChildren(...Array.from({length: MATRIX_CELLS[name]}, (_, index) => {
      const cell = document.createElement('label');
      cell.className = 'cal-cell';
      const tag = document.createElement('span');
      tag.textContent = tags[index] ?? `第 ${index + 1} 个数`;
      const input = document.createElement('input');
      input.type = 'number'; input.step = 'any'; input.name = `${name}_${index}`;
      input.setAttribute('aria-label', tag.textContent);
      input.title = tag.textContent;
      cell.append(tag, input);
      return cell;
    }));
  }

  // 显示时截到 6 位小数（1799.7907393538478 在格子里读不了），顺手记下填进去的值当基准
  function fillMatrix(name, values) {
    const host = gridHost(name);
    if (!host) return;
    const cells = [...host.querySelectorAll('input')];
    const list = Array.isArray(values) ? values : [];
    filled[name] = cells.map((input, index) => {
      const value = Number.isFinite(list[index]) ? Number(list[index].toFixed(6)) : null;
      input.value = value ?? '';
      return value;
    });
  }

  function fillMatrices() {
    for (const name of Object.keys(MATRIX_CELLS)) fillMatrix(name, current[name]);
    setText('cal-intrinsics-source', current.camera_matrix ? `来自 ${currentPath}` : '配置文件里没有内参');
    setText('cal-handeye-source', current.R_camera2gimbal ? `来自 ${currentPath}` : '配置文件里没有外参');
  }

  function readMatrix(name) {
    const cells = [...(gridHost(name)?.querySelectorAll('input') ?? [])];
    const values = cells.map(input => input.valueAsNumber);
    return values.every(Number.isFinite) ? values : null;
  }

  // 与填入时的基准比：显示值本来就被截过位，不能直接和配置里的原始值比
  function matricesPending() {
    let count = 0;
    for (const name of Object.keys(MATRIX_CELLS)) {
      const cells = [...(gridHost(name)?.querySelectorAll('input') ?? [])];
      const base = filled[name] ?? [];
      count += cells.filter((input, index) => input.value !== '' && input.valueAsNumber !== base[index]).length;
    }
    return count;
  }

  // 页头「应用到内存」调用：四组数一起下发，格式与配置文件一致
  async function applyMatrices() {
    const values = {};
    for (const name of Object.keys(MATRIX_CELLS)) {
      const list = readMatrix(name);
      if (list) values[name] = list;
    }
    if (!Object.keys(values).length) throw new Error('没有可应用的矩阵');
    await post('calibration/apply', {values});
    await loadState();
    setText('cal-status', '内参/外参已应用到内存，确认无误后在页头保存到文件');
  }

  // ---- 抓拍计数 ----
  function renderCounts() {
    const badge = find('cal-count-badge');
    if (!badge) return;
    const total = counts.intrinsics + counts.handeye;
    badge.textContent = total ? `内参 ${counts.intrinsics} 张 · 外参 ${counts.handeye} 张` : '暂无抓拍';
  }

  const targetButtons = [...document.querySelectorAll('#cal-target [data-target]')];
  function setTarget(next) {
    target = next;
    for (const button of targetButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.target === next));
    }
    setText('cal-status', '');
    refreshButtons();
  }
  for (const button of targetButtons) button.onclick = () => setTarget(button.dataset.target);

  // ---- 内参结果 ----
  function currentIntrinsics() {
    const m = current.camera_matrix, d = current.distort_coeffs;
    if (!Array.isArray(m) || m.length < 9) return null;
    return {fx: m[0], fy: m[4], cx: m[2], cy: m[5], dist: Array.isArray(d) ? d : null};
  }

  function renderIntrinsics() {
    const box = find('cal-intrinsics-result');
    const old = currentIntrinsics();
    if (!intrinsics) {
      if (box) box.hidden = true;
      setText('cal-intrinsics-badge', old ? '当前配置' : '未求解');
      if (old) {
        setText('cal-focal-old', `${fmt(old.fx, 2)} / ${fmt(old.fy, 2)}`);
        setText('cal-center-old', `${fmt(old.cx, 2)} / ${fmt(old.cy, 2)}`);
        setText('cal-dist-old', old.dist ? old.dist.map(value => value.toFixed(5)).join('  ') : '—');
      }
      return;
    }
    if (box) box.hidden = false;
    setText('cal-intrinsics-badge', `已求解 · ${intrinsics.views} 张`);
    const m = intrinsics.camera_matrix, d = intrinsics.distort_coeffs;
    setText('cal-rms', `${intrinsics.rms_px.toFixed(3)} px`);
    setText('cal-focal', `${fmt(m[0], 2)} / ${fmt(m[4], 2)}`);
    setText('cal-center', `${fmt(m[2], 2)} / ${fmt(m[5], 2)}`);
    setText('cal-dist', d.map(value => value.toFixed(5)).join('  '));
    setText('cal-focal-old', old ? `${fmt(old.fx, 2)} / ${fmt(old.fy, 2)}` : '—');
    setText('cal-center-old', old ? `${fmt(old.cx, 2)} / ${fmt(old.cy, 2)}` : '—');
    setText('cal-dist-old', old?.dist ? old.dist.map(value => value.toFixed(5)).join('  ') : '—');
    setText('cal-rms-old', '—');
  }

  // ---- 外参结果 ----
  function currentHandeye() {
    return Array.isArray(current.t_camera2gimbal) ? current.t_camera2gimbal : null;
  }

  function renderHandeye() {
    const box = find('cal-handeye-result');
    const translation = currentHandeye();
    if (!handeye) {
      if (box) box.hidden = true;
      setText('cal-handeye-badge', translation ? '当前配置' : '未求解');
      setText('cal-translation-old', translation ? translation.map(value => value.toFixed(4)).join('  ') : '—');
      return;
    }
    if (box) box.hidden = false;
    setText('cal-handeye-badge', `已求解 · ${handeye.views} 张`);
    const off = handeye.offset_deg ?? {};
    setText('cal-handeye-views', `${handeye.views} 张有效抓拍`);
    setText('cal-offset', `${fmt(off.yaw, 2)} / ${fmt(off.pitch, 2)} / ${fmt(off.roll, 2)}`);
    const t = handeye.t_camera2gimbal ?? [];
    setText('cal-translation', t.map(value => value.toFixed(4)).join('  '));
    setText('cal-translation-old', translation ? translation.map(value => value.toFixed(4)).join('  ') : '—');
  }

  function refreshButtons() {
    const on = ready();
    if (find('cal-board-preview')) {
      find('cal-board-preview').disabled = busy || !on;
      if (!on) toggleBoardPreview(false);
    }
    // 只有识别到棋盘格才允许抓拍：抓一张没有角点的图只会污染这批样本
    if (find('cal-capture')) find('cal-capture').disabled = busy || !on || !detected;
    if (find('cal-clear')) find('cal-clear').disabled = busy || !counts[target];
    if (find('cal-calibrate')) find('cal-calibrate').disabled = busy || counts.intrinsics < 6;
    if (find('cal-handeye')) find('cal-handeye').disabled = busy || counts.handeye < 3 || !hasIntrinsics();
  }

  function hasIntrinsics() {
    return Array.isArray(intrinsics?.camera_matrix) || Array.isArray(current.camera_matrix);
  }

  async function errorMessage(response) {
    const text = await response.text();
    try { return JSON.parse(text).error ?? text; } catch { return text; }
  }

  function pattern() {
    return {
      cols: parseInt(find('cal-cols')?.value ?? 8),
      rows: parseInt(find('cal-rows')?.value ?? 6),
      square_mm: parseFloat(find('cal-square')?.value ?? 30),
    };
  }

  // ---- 抓拍 ----
  async function capture() {
    if (!detected) return;
    busy = true; refreshButtons();
    const statusEl = find('cal-status');
    if (statusEl) statusEl.textContent = '正在抓拍…';
    const label = target === 'intrinsics' ? '内参' : '外参';
    try {
      const {cleared} = await post('calibration/pattern', pattern());
      const response = await fetch('api/live/capture');
      if (!response.ok) throw new Error(await errorMessage(response));
      const png = await response.arrayBuffer();
      const quaternion = response.headers.get('X-Quaternion') ?? '1,0,0,0';
      const added = await fetch('api/calibration/add', {
        method: 'POST',
        headers: {'Content-Type': 'image/png', 'Content-Length': png.byteLength,
                  'X-Quaternion': quaternion, 'X-Target': target},
        body: png,
      });
      if (!added.ok) throw new Error(await errorMessage(added));
      const result = await added.json();
      await loadState();
      if (statusEl) {
        statusEl.textContent = cleared
          ? `棋盘格规格变了，旧抓拍已清空；本张记入${label}，共 ${result.count} 张`
          : `本张记入${label}，共 ${result.count} 张`;
      }
    } catch (error) {
      if (statusEl) statusEl.textContent = `抓拍失败：${error.message}`;
    }
    busy = false; refreshButtons();
  }

  // ---- 清空：只清当前这一批，解出来的结果留着做对比 ----
  async function clearViews() {
    busy = true; refreshButtons();
    setText('cal-status', '正在清空…');
    try {
      await post('calibration/clear', {group: target});
      await loadState();
      setText('cal-status', `已清空${target === 'intrinsics' ? '内参' : '外参'}抓拍`);
    } catch (error) {
      setText('cal-status', `清空失败：${error.message}`);
    }
    busy = false; refreshButtons();
  }

  // ---- 内参标定 ----
  async function calibrate() {
    busy = true; refreshButtons();
    setText('cal-status', '正在标定内参…');
    try {
      intrinsics = await post('calibration/calibrate', {});
      setText('cal-status', `内参标定完成，RMS ${intrinsics.rms_px.toFixed(3)} px`);
      await loadState();
    } catch (error) {
      setText('cal-status', `标定失败：${error.message}`);
    }
    busy = false; refreshButtons();
  }

  // ---- 外参标定：内参沿用求解结果，没有就用配置文件里的值 ----
  async function solveHandeye() {
    const matrix = intrinsics?.camera_matrix ?? current.camera_matrix;
    const distortion = intrinsics?.distort_coeffs ?? current.distort_coeffs ?? [0, 0, 0, 0, 0];
    if (!Array.isArray(matrix)) {
      setText('cal-status', '没有可用内参：先求解内参，或确认配置文件里有 camera_matrix');
      return;
    }
    busy = true; refreshButtons();
    setText('cal-status', '正在读取云台安装矩阵…');
    let r_g2i;
    try {
      const config = await request('params/real/backend');
      r_g2i = config.current?.R_gimbal2imubody;
      if (!r_g2i) throw new Error('配置文件缺少 R_gimbal2imubody');
    } catch (error) {
      setText('cal-status', `读取安装矩阵失败：${error.message}，按单位矩阵继续`);
      r_g2i = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    }
    setText('cal-status', `正在求解外参（内参取${intrinsics ? '本次求解结果' : '配置文件'}）…`);
    try {
      handeye = await post('calibration/handeye', {
        camera_matrix: matrix, distort_coeffs: distortion, R_gimbal2imubody: r_g2i,
      });
      const off = handeye.offset_deg ?? {};
      setText('cal-status', `外参求解完成：偏航 ${off.yaw?.toFixed(2)}° 俯仰 ${off.pitch?.toFixed(2)}° 滚转 ${off.roll?.toFixed(2)}°`);
      await loadState();
    } catch (error) {
      setText('cal-status', `外参求解失败：${error.message}`);
    }
    busy = false; refreshButtons();
  }

  // ---- 棋盘格预览：开了才轮询检测，关掉立即停止计算 ----
  function drawBoardCorners() {
    const base = find('cal-live'), overlay = find('cal-live-overlay');
    if (!base || !overlay) return;
    const rect = base.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = devicePixelRatio;
    overlay.width = Math.round(rect.width * ratio);
    overlay.height = Math.round(rect.height * ratio);
    overlay.style.width = `${rect.width}px`;
    overlay.style.height = `${rect.height}px`;
    const ctx = overlay.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    if (!boardCorners.length) return;
    ctx.strokeStyle = '#14b06a'; ctx.fillStyle = '#14b06a'; ctx.lineWidth = 1;
    ctx.beginPath();
    boardCorners.forEach(([x, y], index) => {
      const px = x * rect.width, py = y * rect.height;
      if (index) ctx.lineTo(px, py); else ctx.moveTo(px, py);
    });
    ctx.stroke();
    for (const [x, y] of boardCorners) {
      ctx.fillRect(x * rect.width - 1.5, y * rect.height - 1.5, 3, 3);
    }
  }

  // 检测用页面上的规格：输入框改过但还没抓拍时，服务端存的还是上一次的规格
  async function pollBoard() {
    const {cols, rows} = pattern();
    try {
      const data = await request(`calibration/detect?cols=${cols}&rows=${rows}`);
      boardCorners = data.ok ? data.corners ?? [] : [];
      detected = !!data.ok;
      drawBoardCorners();
      setText('cal-status', detected
        ? `检测到棋盘格（${boardCorners.length} 个角点），可以抓拍`
        : '未检测到棋盘格');
    } catch {
      boardCorners = []; detected = false; drawBoardCorners();
    }
    refreshButtons();
  }

  function toggleBoardPreview(on) {
    clearInterval(boardTimer); boardTimer = null;
    const button = find('cal-board-preview');
    if (button) {
      button.setAttribute('aria-pressed', String(on));
      button.textContent = on ? '停止预览' : '开始预览';
    }
    if (on) {
      pollBoard();
      boardTimer = setInterval(pollBoard, 400);
    } else {
      boardCorners = []; detected = false; drawBoardCorners();
      setText('cal-status', '');
    }
  }

  if (find('cal-board-preview')) {
    find('cal-board-preview').onclick = () => {
      toggleBoardPreview(find('cal-board-preview').getAttribute('aria-pressed') !== 'true');
      refreshButtons();
    };
  }
  if (find('cal-capture')) find('cal-capture').onclick = capture;
  if (find('cal-calibrate')) find('cal-calibrate').onclick = calibrate;
  if (find('cal-handeye')) find('cal-handeye').onclick = solveHandeye;
  if (find('cal-clear')) find('cal-clear').onclick = clearViews;

  // 矩阵格子先建好，loadState 再往里填当前配置文件的值
  for (const name of Object.keys(MATRIX_CELLS)) buildMatrix(name);
  renderCounts();
  refreshButtons();

  let loaded = false;
  return {
    // 页头参数栏的「应用到内存」调用这里
    apply: applyMatrices,
    dirty: () => matricesPending() > 0,
    pending: matricesPending,
    show(source) {
      if (!source) return;
      if (!loaded) { loaded = true; loadState(); }
      refreshButtons();
    },
  };
}
