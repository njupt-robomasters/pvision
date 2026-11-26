import { request, post } from './workbench.js';

// 系统设置选项卡：系统状态与维护操作；参数已并入各业务页，这里不再放参数

export function setupSystem(section) {
  if (!section) return () => {};
  const find = id => section.querySelector(`#${id}`);

  // ---- 系统状态 ----
  let statusTimer = null;

  const SERVICE_LABEL = {
    active: '运行中', inactive: '已停止', failed: '异常',
    'no-systemd': '非 systemd', unknown: '未知',
  };
  function serviceLabel(state) { return SERVICE_LABEL[state] ?? state ?? '—'; }
  function formatUptime(s) {
    if (s == null) return '—';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return d ? `${d} 天 ${h} 时 ${m} 分` : `${h} 时 ${m} 分`;
  }

  async function loadStatus() {
    try {
      const d = await request('system');
      setText('sys-hostname', d.hostname || '—');
      setText('sys-cpu', d.cpu || '—');
      setText('sys-gpu', d.gpu?.name || '未识别');
      setText('sys-gpu-load', d.gpu?.utilization != null
        ? `${d.gpu.utilization.toFixed(0)} %${d.gpu.memory ? ` · 显存 ${d.gpu.memory}` : ''}` : '不可读');
      // 服务由 pvision.sh install 注册成 systemd 的 aim；这里说明是否被托管、当前是否在跑
      const aimState = d.services?.aim;
      setText('sys-aim-state', aimState === 'no-systemd' || aimState == null ? '未托管（手动运行）'
        : `已托管 · ${serviceLabel(aimState)}`);
      const aim = find('sys-aim-state');
      if (aim) aim.dataset.state = d.services?.aim ?? '';
      if (d.memory_mb?.MemTotal) {
        const used = d.memory_mb.MemTotal - (d.memory_mb.MemAvailable ?? 0);
        setText('sys-memory', `${used} / ${d.memory_mb.MemTotal} MB`);
      }
      if (d.disk?.total_gb) {
        setText('sys-disk', `剩余 ${d.disk.free_gb} / 共 ${d.disk.total_gb} GB`);
      }
      setText('sys-uptime', formatUptime(d.uptime_s));
      setText('sys-service-uptime', formatUptime(d.service_uptime_s));
      // CPU 与 GPU 统一显示占用百分比，括号里给原始读数
      if (d.load) {
        const cores = d.cores ?? navigator.hardwareConcurrency;
        const used = Math.min(100, d.load[0] / cores * 100);
        setText('sys-load', `${used.toFixed(0)} %（1/5/15 分钟 ${d.load.map(v => v.toFixed(2)).join(' · ')} · ${cores} 核）`);
      }
      setText('sys-time', d.time || '');
      if (d.disk?.total_gb) {
        setText('sys-disk', `已用 ${(d.disk.total_gb - d.disk.free_gb).toFixed(1)} / 共 ${d.disk.total_gb} GB`);
      }
      if (d.log_files) setText('sys-logs', `日志 ${d.log_files.count} 份 · ${d.log_files.mb} MB`);
      fillPrefs(d.prefs);
    } catch {}
  }
  function setText(id, text) { const el = find(id); if (el) el.textContent = text; }

  // ---- 画面与日志 ----
  const PREF_FIELDS = [['fps', 'pref-fps'], ['scale', 'pref-scale'], ['quality', 'pref-quality'],
                       ['level', 'pref-level'], ['keep_days', 'pref-keep'], ['max_mb', 'pref-max'],
                       ['keep_files', 'pref-keep-files']];
  let prefsFilled = false;

  function fillPrefs(prefs) {
    if (!prefs || prefsFilled) return;
    prefsFilled = true;
    const values = {...prefs.stream, ...prefs.log, ...prefs.export};
    for (const [key, id] of PREF_FIELDS) {
      const el = find(id);
      if (!el) continue;
      // 文件里存了不在下拉选项里的值（手改过）时补一个同名选项，避免下拉显示空白
      const value = String(values[key]);
      if (![...el.options].some(option => option.value === value)) el.add(new Option(value, value));
      el.value = value;
    }
  }

  async function applyPrefs() {
    const button = find('sys-prefs-apply');
    const statusEl = find('sys-prefs-status');
    const number = id => Number(find(id)?.value);
    if (button) button.disabled = true;
    if (statusEl) statusEl.textContent = '正在应用…';
    try {
      const result = await post('system/prefs', {
        stream: {fps: number('pref-fps'), scale: number('pref-scale'), quality: number('pref-quality')},
        log: {level: find('pref-level').value, keep_days: number('pref-keep'), max_mb: number('pref-max')},
        export: {seconds: Number(document.querySelector('#diag-seconds')?.value ?? 60),
                 keep_files: number('pref-keep-files')},
      });
      if (statusEl) statusEl.textContent = `已应用${result?.removed ? `，回收 ${result.removed} 份旧日志` : ''}`;
      loadStatus();
    } catch (error) {
      if (statusEl) statusEl.textContent = `失败：${error.message}`;
    } finally {
      if (button) button.disabled = false;
    }
  }

  // ---- 维护操作 ----
  async function runAction(action) {
    const btn = find(`sys-${action}`);
    const statusEl = find('sys-action-status');
    if (statusEl) statusEl.textContent = '正在执行…';
    if (btn) btn.disabled = true;
    try {
      await post('system/action', { action });
      if (statusEl) {
        statusEl.textContent = action === 'reboot'
          ? '重启指令已发送，小电脑即将重启'
          : '重启指令已发送，等待服务恢复…';
      }
      setTimeout(loadStatus, 4000);
    } catch (error) {
      if (statusEl) statusEl.textContent = `失败：${error.message}`;
      if (btn) btn.disabled = false;
    }
  }

  // ---- 事件绑定 ----
  for (const action of ['restart', 'reboot']) {
    const btn = find(`sys-${action}`);
    if (btn) btn.onclick = () => runAction(action);
  }
  const applyBtn = find('sys-prefs-apply');
  if (applyBtn) applyBtn.onclick = applyPrefs;

  return {
    show(show) {
      section.hidden = !show;
      if (show) {
        loadStatus();
        if (!statusTimer) statusTimer = setInterval(loadStatus, 10000);
      } else {
        clearInterval(statusTimer); statusTimer = null;
      }
    },
  };
}
