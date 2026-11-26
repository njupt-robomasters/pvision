import { request, post } from './workbench.js';

// 相机标定页：棋盘格抓拍 → 内参 → 手眼，结果与当前配置并排显示，写入前先看差多少
// 抓拍来自车端 /api/live/capture（PNG）；抓拍只存在服务端内存里，不落盘

export function setupCalibration({ready}) {
  const find = id => document.getElementById(id);

  let views = [], quality = {}, intrinsics = null, handeye = null, current = {};
  let busy = false;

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
      const ptn = data.pattern ?? {};
      if (find('cal-cols')) find('cal-cols').value = ptn.cols ?? 8;
      if (find('cal-rows')) find('cal-rows').value = ptn.rows ?? 11;
      if (find('cal-square')) find('cal-square').value = ptn.square_mm ?? 30;
      fillManual();
      renderViews();
      renderIntrinsics();
      renderHandeye();
    } catch (error) {
      setText('cal-status', `读取失败：${error.message}`);
    }
  }

  // ---- 手动填写：粘贴一组现成值，不求解也能直接录入 ----
  const numbers = text => (text.match(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi) ?? []).map(Number);

  function fillManual() {
    const put = (id, values) => { const el = find(id); if (el) el.value = Array.isArray(values) ? values.join(' ') : ''; };
    put('cal-manual-matrix', current.camera_matrix);
    put('cal-manual-dist', current.distort_coeffs);
    put('cal-manual-rotation', current.R_camera2gimbal);
    put('cal-manual-translation', current.t_camera2gimbal);
  }

  async function applyManual(kind) {
    const [count, label] = kind === 'intrinsics' ? [9, '内参矩阵'] : [9, '旋转矩阵'];
    const values = {};
    if (kind === 'intrinsics') {
      const matrix = numbers(find('cal-manual-matrix')?.value ?? '');
      const dist = numbers(find('cal-manual-dist')?.value ?? '');
      if (matrix.length !== count) { setText('cal-status', `内参矩阵要 9 个数，现在 ${matrix.length} 个`); return; }
      if (dist.length !== 4 && dist.length !== 5) { setText('cal-status', '畸变系数要 4 个（k1 k2 p1 p2）或 5 个（再加 k3）'); return; }
      values.camera_matrix = matrix;
      values.distort_coeffs = dist;
    } else {
      const rotation = numbers(find('cal-manual-rotation')?.value ?? '');
      const translation = numbers(find('cal-manual-translation')?.value ?? '');
      if (rotation.length !== 9) { setText('cal-status', `旋转矩阵要 ${count} 个数，现在 ${rotation.length} 个`); return; }
      if (translation.length !== 3) { setText('cal-status', `平移要 3 个数，现在 ${translation.length} 个`); return; }
      values.R_camera2gimbal = rotation;
      values.t_camera2gimbal = translation;
    }
    if (!Number.isFinite(values[Object.keys(values)[0]].reduce((a, b) => a + b, 0))) {
      setText('cal-status', `${label}里有无法识别的数字`); return;
    }
    await writeValues(values, kind === 'intrinsics' ? '相机内参' : '手眼外参');
  }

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
    setText('cal-count-badge', views.length ? `${views.length} 张 · 有效 ${ok}` : '暂无抓拍');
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
      refreshButtons();
      return;
    }
    list.replaceChildren();
    for (const view of views) {
      const item = document.createElement('span');
      item.className = `cal-view-item ${view.ok ? 'ok' : 'fail'}`;
      item.title = view.ok
        ? (view.error_px != null ? `重投影误差 ${view.error_px.toFixed(2)} px` : '已检测到角点，配置里没有内参，暂时算不出误差')
        : '未检测到角点';
      const label = document.createElement('span');
      label.textContent = view.ok && view.error_px != null ? `#${view.index} ${view.error_px.toFixed(2)} px` : `#${view.index}`;
      const preview = document.createElement('button');
      preview.type = 'button'; preview.textContent = '预览'; preview.title = '查看这张棋盘格照片与检测到的角点';
      preview.onclick = () => openView(view.index);
      const remove = document.createElement('button');
      remove.type = 'button'; remove.textContent = '×'; remove.title = '删除这一张';
      remove.onclick = () => removeView(view.index);
      item.append(label, preview, remove);
      list.append(item);
    }
    refreshButtons();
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
    if (find('cal-calibrate')) find('cal-calibrate').disabled = busy || ok < 6;
    if (find('cal-clear')) find('cal-clear').disabled = busy || !views.length;
    if (find('cal-handeye')) find('cal-handeye').disabled = busy || !intrinsics;
    if (find('cal-apply-intrinsics')) find('cal-apply-intrinsics').disabled = busy || !intrinsics;
    if (find('cal-apply-handeye')) find('cal-apply-handeye').disabled = busy || !handeye;
    if (find('cal-reset-intrinsics')) find('cal-reset-intrinsics').disabled = busy || !intrinsics;
    if (find('cal-reset-handeye')) find('cal-reset-handeye').disabled = busy || !handeye;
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
      if (!response.ok) throw new Error(await response.text());
      const png = await response.arrayBuffer();
      const quaternion = response.headers.get('X-Quaternion') ?? '1,0,0,0';
      const addResponse = await fetch('api/calibration/add', {
        method: 'POST',
        headers: {'Content-Type': 'image/png', 'Content-Length': png.byteLength, 'X-Quaternion': quaternion},
        body: png,
      });
      if (!addResponse.ok) throw new Error(await addResponse.text());
      const result = JSON.parse(addResponse.headers.get('X-Result') ?? '{}');
      const previewBlob = await addResponse.blob();

      const previewEl = find('cal-preview');
      if (previewEl) {
        const url = URL.createObjectURL(previewBlob);
        previewEl.onload = () => URL.revokeObjectURL(url);
        previewEl.src = url;
        const figure = find('cal-preview-figure');
        if (figure) figure.hidden = false;
      }
      await loadState();
      if (statusEl) statusEl.textContent = result.ok ? `#${result.index} 检测到角点` : `#${result.index} 未检测到角点，建议正对棋盘格`;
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

  // ---- 应用到内存：结果先进内存，页头「保存到文件」才落盘 ----
  async function writeValues(values, label) {
    busy = true; refreshButtons();
    setText('cal-status', `正在应用${label}…`);
    try {
      await post('calibration/apply', {values});
      setText('cal-status', `${label}已应用到内存，确认无误后在上方参数栏保存到文件`);
      await loadState();
    } catch (error) {
      setText('cal-status', `应用失败：${error.message}`);
    }
    busy = false; refreshButtons();
  }

  // 恢复：丢掉这次求解的结果，页面回到当前配置值
  function resetResult(kind) {
    if (kind === 'intrinsics') intrinsics = null; else handeye = null;
    renderIntrinsics(); renderHandeye();
    setText('cal-status', '已放弃本次求解结果，仍使用当前配置');
  }

  async function writeIntrinsics() {
    if (!intrinsics) return;
    await writeValues({
      camera_matrix: intrinsics.camera_matrix,
      distort_coeffs: intrinsics.distort_coeffs,
      image_width: intrinsics.image_size[0],
      image_height: intrinsics.image_size[1],
    }, '相机内参');
  }

  async function writeHandeye() {
    if (!handeye) return;
    await writeValues({
      R_camera2gimbal: handeye.R_camera2gimbal,
      t_camera2gimbal: handeye.t_camera2gimbal,
    }, '手眼外参');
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

  // ---- 单张抓拍预览：服务端保存了画好角点的半分辨率图 ----
  function openView(index) {
    const dialog = find('cal-view-dialog');
    const image = find('cal-view-image');
    if (!dialog || !image) return;
    setText('cal-view-title', `#${index} 棋盘格角点`);
    image.src = `api/calibration/view/${index}?t=${Date.now()}`;
    if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
  }

  const viewDialog = find('cal-view-dialog');
  if (viewDialog) {
    const close = find('cal-view-close');
    if (close) close.onclick = () => viewDialog.close();
    // 点黑色遮罩关闭；点图片和标题栏不关
    viewDialog.addEventListener('click', event => { if (event.target === viewDialog) viewDialog.close(); });
  }

  if (find('cal-capture')) find('cal-capture').onclick = capture;
  if (find('cal-calibrate')) find('cal-calibrate').onclick = calibrate;
  if (find('cal-handeye')) find('cal-handeye').onclick = solveHandeye;
  if (find('cal-apply-intrinsics')) find('cal-apply-intrinsics').onclick = writeIntrinsics;
  if (find('cal-apply-handeye')) find('cal-apply-handeye').onclick = writeHandeye;
  if (find('cal-reset-intrinsics')) find('cal-reset-intrinsics').onclick = () => resetResult('intrinsics');
  if (find('cal-reset-handeye')) find('cal-reset-handeye').onclick = () => resetResult('handeye');
  if (find('cal-clear')) find('cal-clear').onclick = clearViews;
  if (find('cal-manual-intrinsics')) find('cal-manual-intrinsics').onclick = () => applyManual('intrinsics');
  if (find('cal-manual-handeye')) find('cal-manual-handeye').onclick = () => applyManual('handeye');

  let loaded = false;
  return (source) => {
    if (!source) return;
    if (!loaded) { loaded = true; loadState(); }
    if (find('cal-capture')) find('cal-capture').disabled = source !== 'live' || busy;
  };
}
