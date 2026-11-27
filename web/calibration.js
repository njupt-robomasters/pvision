import { request, post } from './workbench.js';

// 相机标定页：棋盘格抓拍 → 内参 → 手眼，结果与当前配置并排显示，写入前先看差多少
// 抓拍来自车端 /api/live/capture（PNG）；抓拍只存在服务端内存里，不落盘

export function setupCalibration({ready}) {
  const find = id => document.getElementById(id);

  let views = [], quality = {}, intrinsics = null, handeye = null, current = {};
  let busy = false, selectedView = null, boardCorners = [], boardTimer = null, currentPath = '';

  const setText = (id, text) => { const el = find(id); if (el && el.textContent !== text) el.textContent = text; };
  const fmt = (value, digits) => Number.isFinite(value) ? value.toFixed(digits) : '—';

  // ---- 加载当前状态 ----
  async function loadState() {
    try {
      const data = await request('calibration');
      views = data.views ?? [];
      quality = data.quality ?? {};
      intrinsics = data.intrinsics ?? null;
      handeye = data.handeye ?? null;
      current = data.current ?? {};
      currentPath = data.path ?? '';
      const ptn = data.pattern ?? {};
      if (find('cal-cols')) find('cal-cols').value = ptn.cols ?? 8;
      if (find('cal-rows')) find('cal-rows').value = ptn.rows ?? 11;
      if (find('cal-square')) find('cal-square').value = ptn.square_mm ?? 30;
      fillMatrices();
      renderViews();
      renderIntrinsics();
      renderHandeye();
    } catch (error) {
      setText('cal-status', `读取失败：${error.message}`);
    }
  }

  // ---- 内参 / 外参矩阵：每个数一个格子，默认取当前配置文件，求解结果也填到这里 ----
  const MATRIX_CELLS = {camera_matrix: 9, distort_coeffs: 5, R_camera2gimbal: 9, t_camera2gimbal: 3};

  function gridHost(name) {
    return document.querySelector(`[data-matrix="${name}"]`);
  }

  // 每格的短标签：用人话写清楚这个数是干什么的，不用 fx / k1 这类符号
  const ROWS = ['行1', '行2', '行3'], COLS = ['列1', '列2', '列3'];
  const MATRIX_TAGS = {
    camera_matrix: ['fx 横向焦距', '0 固定', 'cx 光心横', '0 固定', 'fy 纵向焦距', 'cy 光心纵', '0 固定', '0 固定', '1 固定'],
    distort_coeffs: ['径向 1', '径向 2', '切向 1', '切向 2', '径向 3'],
    R_camera2gimbal: ROWS.flatMap(row => COLS.map(col => `${row}·${col}`)),
    t_camera2gimbal: ['前向 x (m)', '左向 y (m)', '向上 z (m)'],
  };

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

  function fillMatrix(name, values) {
    const host = gridHost(name);
    if (!host) return;
    const cells = [...host.querySelectorAll('input')];
    const list = Array.isArray(values) ? values : [];
    // 显示时截到 6 位小数：1799.7907393538478 这种长度在格子里读不了，6 位对像素级参数足够
    cells.forEach((input, index) => {
      input.value = Number.isFinite(list[index]) ? Number(list[index].toFixed(6)) : '';
    });
  }

  function readMatrix(name) {
    const cells = [...(gridHost(name)?.querySelectorAll('input') ?? [])];
    const values = cells.map(input => input.valueAsNumber);
    return values.every(Number.isFinite) ? values : null;
  }

  function fillMatrices() {
    for (const name of Object.keys(MATRIX_CELLS)) fillMatrix(name, current[name]);
    setText('cal-intrinsics-source', current.camera_matrix ? `来自 ${currentPath}` : '配置文件里没有内参');
    setText('cal-handeye-source', current.R_camera2gimbal ? `来自 ${currentPath}` : '配置文件里没有外参');
  }

  // 页头「应用到内存」调用：把四组数一起下发，格式与配置文件一致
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

  // 与配置文件不同的格子数：页头据此显示「N 项待应用」
  function matricesPending() {
    let count = 0;
    for (const name of Object.keys(MATRIX_CELLS)) {
      const cells = [...(gridHost(name)?.querySelectorAll('input') ?? [])];
      const list = Array.isArray(current[name]) ? current[name] : [];
      count += cells.filter((input, index) => input.value !== '' && input.valueAsNumber !== list[index]).length;
    }
    return count;
  }
  const matricesDirty = () => matricesPending() > 0;

  // 当前配置里的内外参，作为「旧值」列
  function currentIntrinsics() {
    const m = current.camera_matrix, d = current.distort_coeffs;
    if (!Array.isArray(m) || m.length < 9) return null;
    return {fx: m[0], fy: m[4], cx: m[2], cy: m[5], dist: Array.isArray(d) ? d : null};
  }

  function currentHandeye() {
    return Array.isArray(current.t_camera2gimbal) ? current.t_camera2gimbal : null;
  }

  // ---- 抓拍列表 ----
  function renderViews() {
    const list = find('cal-views');
    if (!list) return;
    const ok = views.filter(view => view.ok).length;
    const badge = find('cal-count-badge');
    if (badge) {
      badge.hidden = !views.length;
      badge.textContent = `${views.length} 张 · 有效 ${ok}`;
    }
    const parts = [];
    if (quality.mean_px != null) parts.push(`平均 ${quality.mean_px.toFixed(2)} px`);
    if (quality.worst_px != null) parts.push(`最差 ${quality.worst_px.toFixed(2)} px`);
    if (quality.spread != null) parts.push(`板心覆盖半径 ${(quality.spread * 100).toFixed(0)}%`);
    if (quality.angle_spread != null) parts.push(`姿态覆盖 ${quality.angle_spread.toFixed(0)}°`);
    setText('cal-view-count', views.length ? parts.join(' · ') : '');
    if (!views.length) {
      const hint = document.createElement('span');
      hint.className = 'cal-empty';
      hint.textContent = '暂无抓拍：车端在线后点「从实车抓拍」';
      list.replaceChildren(hint);
      const image = find('cal-review-image');
      if (image) image.hidden = true;
      const empty = find('cal-review-empty');
      if (empty) empty.hidden = false;
      refreshButtons();
      return;
    }
    list.replaceChildren();
    for (const view of views) {
      const item = document.createElement('span');
      item.dataset.index = String(view.index);
      item.className = `cal-view-item ${view.ok ? 'ok' : 'fail'}${view.index === selectedView ? ' selected' : ''}`;
      item.title = view.ok
        ? (view.error_px != null ? `重投影误差 ${view.error_px.toFixed(2)} px，点击回看` : '已检测到角点，点击回看')
        : '未检测到角点';
      item.onclick = () => selectView(view.index);
      const label = document.createElement('span');
      label.textContent = view.ok && view.error_px != null ? `#${view.index} ${view.error_px.toFixed(2)} px` : `#${view.index}`;
      const remove = document.createElement('button');
      remove.type = 'button'; remove.textContent = '×'; remove.title = '删除这一张';
      remove.onclick = event => { event.stopPropagation(); removeView(view.index); };
      item.append(label, remove);
      list.append(item);
    }
    refreshButtons();
  }

  // 回看：点列表某一项，在右栏看画好角点的照片
  function selectView(index) {
    selectedView = index;
    const image = find('cal-review-image');
    const empty = find('cal-review-empty');
    if (image) {
      image.hidden = false;
      image.src = `api/calibration/view/${index}?t=${Date.now()}`;
    }
    if (empty) empty.hidden = true;
    setText('cal-review-caption', `回看 #${index}：叉号是检测到的角点`);
    for (const item of find('cal-views')?.children ?? []) {
      item.classList?.toggle('selected', item.dataset.index === String(index));
    }
  }

  // ---- 内参结果 ----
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

  // ---- 手眼结果 ----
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
    // 抓拍要车端在线：没连上车端时抓不到图，按钮直接置灰
    const ok = views.filter(view => view.ok).length;
    if (find('cal-capture')) find('cal-capture').disabled = busy || !ready();
    if (find('cal-board-preview')) {
      find('cal-board-preview').disabled = busy || !ready();
      if (!ready()) toggleBoardPreview(false);
    }
    if (find('cal-calibrate')) find('cal-calibrate').disabled = busy || ok < 6;
    if (find('cal-clear')) find('cal-clear').disabled = busy || !views.length;
    if (find('cal-handeye')) find('cal-handeye').disabled = busy || !intrinsics;
    if (find('cal-apply-intrinsics')) find('cal-apply-intrinsics').disabled = busy || !intrinsics;
    if (find('cal-apply-handeye')) find('cal-apply-handeye').disabled = busy || !handeye;
    if (find('cal-reset-intrinsics')) find('cal-reset-intrinsics').disabled = busy || !intrinsics;
    if (find('cal-reset-handeye')) find('cal-reset-handeye').disabled = busy || !handeye;
  }

  async function errorMessage(response) {
    const text = await response.text();
    try { return JSON.parse(text).error ?? text; } catch { return text; }
  }

  // ---- 抓拍 ----
  async function capture() {
    busy = true; refreshButtons();
    const statusEl = find('cal-status');
    if (statusEl) statusEl.textContent = '正在抓拍…';
    try {
      const pattern = {
        cols: parseInt(find('cal-cols')?.value ?? 8),
        rows: parseInt(find('cal-rows')?.value ?? 11),
        square_mm: parseFloat(find('cal-square')?.value ?? 30),
      };
      await post('calibration/pattern', pattern);
    } catch {}
    try {
      const response = await fetch('api/live/capture');
      if (!response.ok) throw new Error(await errorMessage(response));
      const png = await response.arrayBuffer();
      const quaternion = response.headers.get('X-Quaternion') ?? '1,0,0,0';
      const addResponse = await fetch('api/calibration/add', {
        method: 'POST',
        headers: {'Content-Type': 'image/png', 'Content-Length': png.byteLength, 'X-Quaternion': quaternion},
        body: png,
      });
      if (!addResponse.ok) throw new Error(await errorMessage(addResponse));
      const result = JSON.parse(addResponse.headers.get('X-Result') ?? '{}');
      await addResponse.blob();  // 预览图随响应返回，回看走列表接口
      await loadState();
      selectView(result.index);
      if (statusEl) statusEl.textContent = `#${result.index} 已抓拍`;
    } catch (error) {
      if (statusEl) statusEl.textContent = `抓拍失败：${error.message}`;
    }
    busy = false; refreshButtons();
  }

  async function removeView(index) {
    try {
      await post('calibration/remove', {index});
      await loadState();
    } catch (error) {
      setText('cal-status', `删除失败：${error.message}`);
    }
  }

  // ---- 内参标定 ----
  async function calibrate() {
    busy = true; refreshButtons();
    setText('cal-status', '正在标定内参…');
    try {
      intrinsics = await post('calibration/calibrate', {});
      renderIntrinsics();
      setText('cal-status', `内参标定完成，RMS ${intrinsics.rms_px.toFixed(3)} px`);
      // 标定会重算每张的误差，列表要跟着刷新
      await loadState();
    } catch (error) {
      setText('cal-status', `标定失败：${error.message}`);
    }
    busy = false; refreshButtons();
  }

  // ---- 手眼标定 ----
  async function solveHandeye() {
    if (!intrinsics) return;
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
    setText('cal-status', '正在求解手眼外参…');
    try {
      handeye = await post('calibration/handeye', {
        camera_matrix: intrinsics.camera_matrix,
        distort_coeffs: intrinsics.distort_coeffs,
        R_gimbal2imubody: r_g2i,
      });
      renderHandeye();
      const off = handeye.offset_deg ?? {};
      setText('cal-status', `手眼标定完成：偏航 ${off.yaw?.toFixed(2)}° 俯仰 ${off.pitch?.toFixed(2)}° 滚转 ${off.roll?.toFixed(2)}°`);
    } catch (error) {
      setText('cal-status', `手眼标定失败：${error.message}`);
    }
    busy = false; refreshButtons();
  }

  // ---- 清空：服务端也一起清，否则刷新页面又回来 ----
  async function clearViews() {
    busy = true; refreshButtons();
    setText('cal-status', '正在清空…');
    try {
      await post('calibration/clear', {});
      intrinsics = null; handeye = null;
      const preview = find('cal-preview');
      if (preview) { preview.src = ''; }
      const figure = find('cal-preview-figure');
      if (figure) figure.hidden = true;
      await loadState();
      setText('cal-status', '已清空抓拍');
    } catch (error) {
      setText('cal-status', `清空失败：${error.message}`);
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

  async function pollBoard() {
    try {
      const data = await request('calibration/detect');
      boardCorners = data.ok ? data.corners ?? [] : [];
      drawBoardCorners();
      setText('cal-status', data.ok ? `检测到棋盘格（${boardCorners.length} 个角点），可以抓拍` : '未检测到棋盘格');
    } catch {
      boardCorners = [];
      drawBoardCorners();
    }
  }

  function toggleBoardPreview(on) {
    clearInterval(boardTimer); boardTimer = null;
    const button = find('cal-board-preview');
    if (button) {
      button.setAttribute('aria-pressed', String(on));
      button.textContent = on ? '停止预览' : '开始预览';
    }
    if (on) { pollBoard(); boardTimer = setInterval(pollBoard, 400); }
    else { boardCorners = []; drawBoardCorners(); setText('cal-status', ''); }
  }

  if (find('cal-board-preview')) {
    find('cal-board-preview').onclick = () =>
      toggleBoardPreview(find('cal-board-preview').getAttribute('aria-pressed') !== 'true');
  }

  if (find('cal-capture')) find('cal-capture').onclick = capture;
  if (find('cal-calibrate')) find('cal-calibrate').onclick = calibrate;
  if (find('cal-handeye')) find('cal-handeye').onclick = solveHandeye;
  if (find('cal-clear')) find('cal-clear').onclick = clearViews;

  // 矩阵格子先建好，loadState 再往里填当前配置文件的值
  for (const name of Object.keys(MATRIX_CELLS)) buildMatrix(name);

  let loaded = false;
  return {
    // 页头参数栏的「应用到内存」调用这里
    apply: applyMatrices,
    dirty: matricesDirty,
    pending: matricesPending,
    show(source) {
      if (!source) return;
      if (!loaded) { loaded = true; loadState(); }
      if (find('cal-capture')) find('cal-capture').disabled = source !== 'live' || busy;
    },
  };
}
