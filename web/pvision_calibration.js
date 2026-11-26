import { request, post } from './workbench.js';

// 标定选项卡：棋盘格抓拍 → 内参标定 → 手眼标定 → 写入配置文件
// 抓拍来自实车 /api/live/capture（PNG），仿真源不支持

export function setupCalibration() {
  // 标定卡片在「相机标定」页内，按 id 全局查找
  const find = id => document.getElementById(id);

  let views = [], quality = {}, intrinsics = null, handeye = null;
  let busy = false;

  const setText = (id, text) => { const el = find(id); if (el) el.textContent = text; };

  // ---- 加载当前状态 ----
  async function loadState() {
    try {
      const d = await request('calibration');
      views = d.views ?? [];
      quality = d.quality ?? {};
      intrinsics = d.intrinsics ?? null;
      handeye = d.handeye ?? null;
      const ptn = d.pattern ?? {};
      if (find('cal-cols')) find('cal-cols').value = ptn.cols ?? 8;
      if (find('cal-rows')) find('cal-rows').value = ptn.rows ?? 11;
      if (find('cal-square')) find('cal-square').value = ptn.square_mm ?? 30;
      if (d.directory) setText('cal-directory', `保存目录：${d.directory}`);
      renderViews();
      renderIntrinsics();
      renderHandeye();
    } catch (error) {
      setText('cal-status', `读取失败：${error.message}`);
    }
  }

  // ---- 抓拍列表 ----
  function renderViews() {
    const list = find('cal-views');
    if (!list) return;
    const ok = views.filter(v => v.ok).length;
    const mean = quality.mean_px != null ? ` · 平均 ${quality.mean_px.toFixed(2)} px` : '';
    const worst = quality.worst_px != null ? ` · 最差 ${quality.worst_px.toFixed(2)} px` : '';
    const spread = quality.spread != null ? ` · 覆盖半径 ${(quality.spread * 100).toFixed(0)}%` : '';
    setText('cal-view-count', views.length ? `共 ${views.length} 张 · 有效 ${ok} 张${mean}${worst}${spread}` : '暂无抓拍');
    if (!views.length) { list.textContent = '暂无抓拍'; return; }
    list.replaceChildren();
    for (const view of views) {
      const item = document.createElement('span');
      item.className = `cal-view-item ${view.ok ? 'ok' : 'fail'}`;
      item.title = view.ok
        ? (view.error_px != null ? `重投影误差 ${view.error_px.toFixed(2)} px` : '已检测到角点，配置里没有内参，暂时算不出误差')
        : '未检测到角点';
      const label = document.createElement('span');
      label.textContent = view.ok && view.error_px != null ? `#${view.index} ${view.error_px.toFixed(2)} px` : `#${view.index}`;
      const remove = document.createElement('button');
      remove.type = 'button'; remove.textContent = '×'; remove.title = '删除这一张';
      remove.onclick = () => removeView(view.index);
      item.append(label, remove);
      list.append(item);
    }

    if (find('cal-calibrate')) find('cal-calibrate').disabled = busy || ok < 6;
  }

  // ---- 内参结果 ----
  function renderIntrinsics() {
    const box = find('cal-intrinsics-result');
    if (!box) return;
    if (!intrinsics) { box.hidden = true; return; }
    box.hidden = false;
    setText('cal-rms', `重投影误差 RMS：${intrinsics.rms_px.toFixed(3)} px（${intrinsics.views} 张有效）`);
    const m = intrinsics.camera_matrix;
    setText('cal-fx', m[0].toFixed(2)); setText('cal-fy', m[4].toFixed(2));
    setText('cal-cx', m[2].toFixed(2)); setText('cal-cy', m[5].toFixed(2));
    const d = intrinsics.distort_coeffs;
    setText('cal-dist', d.map(v => v.toFixed(5)).join('  '));
    if (find('cal-write-intrinsics')) find('cal-write-intrinsics').disabled = busy;
    if (find('cal-handeye')) find('cal-handeye').disabled = busy || intrinsics === null;
  }

  // ---- 手眼结果 ----
  function renderHandeye() {
    const box = find('cal-handeye-result');
    if (!box) return;
    if (!handeye) { box.hidden = true; return; }
    box.hidden = false;
    const off = handeye.offset_deg ?? {};
    setText('cal-offset-yaw', (off.yaw ?? 0).toFixed(2));
    setText('cal-offset-pitch', (off.pitch ?? 0).toFixed(2));
    setText('cal-offset-roll', (off.roll ?? 0).toFixed(2));
    setText('cal-handeye-views', `${handeye.views} 张有效抓拍`);
    if (find('cal-write-handeye')) find('cal-write-handeye').disabled = busy;
  }

  function refreshButtons() {
    const ok = views.filter(v => v.ok).length;
    if (find('cal-capture')) find('cal-capture').disabled = busy;
    if (find('cal-calibrate')) find('cal-calibrate').disabled = busy || ok < 6;
    if (find('cal-clear')) find('cal-clear').disabled = busy || !views.length;
    if (find('cal-handeye')) find('cal-handeye').disabled = busy || !intrinsics;
    if (find('cal-write-intrinsics')) find('cal-write-intrinsics').disabled = busy || !intrinsics;
    if (find('cal-write-handeye')) find('cal-write-handeye').disabled = busy || !handeye;
  }

  // ---- 抓拍 ----
  async function capture() {
    busy = true; refreshButtons();
    const previewEl = find('cal-preview');
    const statusEl = find('cal-status');
    if (statusEl) statusEl.textContent = '正在抓拍…';
    // 先把棋盘格参数同步到服务端
    try {
      const ptn = {
        cols: parseInt(find('cal-cols')?.value ?? 8),
        rows: parseInt(find('cal-rows')?.value ?? 11),
        square_mm: parseFloat(find('cal-square')?.value ?? 30),
      };
      await post('calibration/pattern', ptn);
    } catch {}
    try {
      const response = await fetch('api/live/capture');
      if (!response.ok) throw new Error(await response.text());
      const png = await response.arrayBuffer();
      const resultHeader = response.headers.get('X-Result');
      const result = resultHeader ? JSON.parse(resultHeader) : {};

      // 把 PNG 送到标定端
      const q_header = response.headers.get('X-Quaternion') ?? '1,0,0,0';
      const addResp = await fetch('api/calibration/add', {
        method: 'POST',
        headers: { 'Content-Type': 'image/png', 'Content-Length': png.byteLength, 'X-Quaternion': q_header },
        body: png,
      });
      if (!addResp.ok) throw new Error(await addResp.text());
      const addResult = JSON.parse(addResp.headers.get('X-Result') ?? '{}');
      const previewBlob = await addResp.blob();

      if (previewEl) {
        const url = URL.createObjectURL(previewBlob);
        previewEl.onload = () => URL.revokeObjectURL(url);
        previewEl.src = url; previewEl.hidden = false;
      }
      views.push(addResult);
      renderViews();
      // 抓完补一次状态：质量统计与每张的误差都由服务端算
      loadState();
      if (statusEl) statusEl.textContent = addResult.ok ? `#${addResult.index} 检测到角点` : `#${addResult.index} 未检测到角点，建议正对棋盘格`;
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
      renderIntrinsics(); renderViews();
      setText('cal-status', `内参标定完成，RMS ${intrinsics.rms_px.toFixed(3)} px`);
    } catch (error) {
      setText('cal-status', `标定失败：${error.message}`);
    }
    busy = false; refreshButtons();
  }

  // ---- 手眼标定 ----
  async function solveHandeye() {
    if (!intrinsics) return;
    // 需要 R_gimbal2imubody，从当前车端配置文件读
    busy = true; refreshButtons();
    setText('cal-status', '正在读取云台安装矩阵…');
    let r_g2i;
    try {
      const cfg = await request('params/car/backend');
      r_g2i = cfg.current?.R_gimbal2imubody;
      if (!r_g2i) throw new Error('配置文件缺少 R_gimbal2imubody（需先完成手眼标定写入）');
    } catch (error) {
      setText('cal-status', `读取失败：${error.message}（如首次标定请直接使用单位矩阵）`);
      // 允许使用单位矩阵继续
      r_g2i = [1,0,0, 0,1,0, 0,0,1];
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

  // ---- 写入配置 ----
  async function writeValues(values, label) {
    busy = true; refreshButtons();
    setText('cal-status', `正在写入${label}…`);
    try {
      await post('calibration/write', { source: 'car', values });
      setText('cal-status', `${label}已写入车端配置文件`);
    } catch (error) {
      setText('cal-status', `写入失败：${error.message}`);
    }
    busy = false; refreshButtons();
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

  // ---- 清空 ----
  async function clearViews() {
    busy = true; refreshButtons();
    try {
      // 客户端清空（服务端 reset 由 describe 在重启后处理）
      views = []; intrinsics = null; handeye = null;
      const previewEl = find('cal-preview');
      if (previewEl) { previewEl.src = ''; previewEl.hidden = true; }
      const list = find('cal-views'); if (list) list.textContent = '暂无抓拍';
      setText('cal-view-count', '');
      const ib = find('cal-intrinsics-result'); if (ib) ib.hidden = true;
      const hb = find('cal-handeye-result'); if (hb) hb.hidden = true;
      setText('cal-status', '已清空本次会话的抓拍记录（磁盘文件保留）');
    } catch {}
    busy = false; refreshButtons();
  }

  // ---- 事件绑定 ----
  if (find('cal-capture')) find('cal-capture').onclick = capture;
  if (find('cal-calibrate')) find('cal-calibrate').onclick = calibrate;
  if (find('cal-handeye')) find('cal-handeye').onclick = solveHandeye;
  if (find('cal-write-intrinsics')) find('cal-write-intrinsics').onclick = writeIntrinsics;
  if (find('cal-write-handeye')) find('cal-write-handeye').onclick = writeHandeye;
  if (find('cal-clear')) find('cal-clear').onclick = clearViews;

  let loaded = false;
  return (source) => {
    if (!source) return;
    if (!loaded) { loaded = true; loadState(); }
    // 实车源才能抓拍
    if (find('cal-capture')) find('cal-capture').disabled = source !== 'live' || busy;
    const note = find('cal-capture-note');
    if (note) note.hidden = source === 'live';
  };
}
