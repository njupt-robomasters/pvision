import { request, post } from './workbench.js';

// 系统设置选项卡：系统状态、画面推流、日志、诊断文件；参数已并入各业务页，这里不再放参数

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
      // 服务由 pvision.sh install 注册成 systemd 的 pvision；这里说明是否被托管、当前是否在跑
      const aimState = d.services?.pvision;
      setText('sys-service-state', aimState === 'no-systemd' || aimState == null ? '未托管（手动运行）'
        : `已托管 · ${serviceLabel(aimState)}`);
      const aim = find('sys-service-state');
      if (aim) aim.dataset.state = d.services?.pvision ?? '';
      if (d.memory_mb?.MemTotal) {
        const used = d.memory_mb.MemTotal - (d.memory_mb.MemAvailable ?? 0);
        setText('sys-memory', `${used} / ${d.memory_mb.MemTotal} MB`);
      }
      if (d.disk?.total_gb) {
        setText('sys-disk', `已用 ${(d.disk.total_gb - d.disk.free_gb).toFixed(1)} / 共 ${d.disk.total_gb} GB`);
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
      if (d.log_files) setText('sys-logs', `日志 ${d.log_files.count} 份 · ${d.log_files.mb} MB`);
      fillPrefs(d.prefs);
    } catch {}
  }
  function setText(id, text) { const el = find(id); if (el) el.textContent = text; }

  // ---- 画面 / 日志 / 诊断包三张卡各自的「应用」----
  const PREF_FIELDS = [['fps', 'pref-fps'], ['scale', 'pref-scale'], ['bitrate', 'pref-bitrate'],
                       ['level', 'pref-level'], ['max_mb', 'pref-max']];
  let prefsFilled = false;

  function fillPrefs(prefs) {
    if (!prefs || prefsFilled) return;
    prefsFilled = true;
    const values = {...prefs.stream, ...prefs.log};
    for (const [key, id] of PREF_FIELDS) {
      const el = find(id);
      if (!el) continue;
      // 文件里存了不在下拉选项里的值（手改过）时补一个同名选项，避免下拉显示空白
      const value = String(values[key]);
      if (![...el.options].some(option => option.value === value)) el.add(new Option(value, value));
      el.value = value;
    }
    const exportMax = find('pref-export-max');
    if (exportMax) {
      const value = String(prefs.export?.max_mb ?? 200);
      if (![...exportMax.options].some(option => option.value === value)) exportMax.add(new Option(value, value));
      exportMax.value = value;
    }
  }

  const number = id => Number(find(id)?.value);

  // 三张卡各管一组：只提交自己那组，其余沿用文件里的值
  const PREF_GROUPS = {
    stream: {
      button: 'sys-stream-apply', status: 'sys-stream-status',
      payload: () => ({stream: {fps: number('pref-fps'), scale: number('pref-scale'), bitrate: number('pref-bitrate')}}),
    },
    log: {
      button: 'sys-log-apply', status: 'sys-log-status',
      payload: () => ({log: {level: find('pref-level').value, max_mb: number('pref-max')}}),
    },
    export: {
      button: 'sys-export-apply', status: 'sys-export-status',
      // 诊断包固定带画面帧，接口仍保留 images 字段
      payload: () => ({export: {max_mb: number('pref-export-max'), images: true}}),
    },
  };

  async function applyPrefs(group) {
    const spec = PREF_GROUPS[group];
    if (!spec) return;
    const button = find(spec.button);
    const statusEl = find(spec.status);
    if (button) button.disabled = true;
    if (statusEl) statusEl.textContent = '正在应用…';
    try {
      const result = await post('system/prefs', spec.payload());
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
  for (const group of Object.keys(PREF_GROUPS)) {
    const btn = find(PREF_GROUPS[group].button);
    if (btn) btn.onclick = () => applyPrefs(group);
  }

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
