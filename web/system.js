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
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return `${h} 时 ${m} 分`;
  }

  async function loadStatus() {
    try {
      const d = await request('system');
      setText('sys-hostname', d.hostname || '—');
      setText('sys-aim-state', serviceLabel(d.services?.aim));
      const aim = find('sys-aim-state');
      if (aim) aim.dataset.state = d.services?.aim ?? '';
      if (d.memory_mb?.MemTotal) {
        const used = d.memory_mb.MemTotal - (d.memory_mb.MemAvailable ?? 0);
        setText('sys-memory', `${used} / ${d.memory_mb.MemTotal} MB`);
      }
      if (d.uptime_s != null) setText('sys-uptime', formatUptime(d.uptime_s));
      // 三个数字分别是 1 / 5 / 15 分钟平均负载，除以核数才是占用率
      if (d.load) {
        const cores = d.cores ?? navigator.hardwareConcurrency;
        setText('sys-load', `${d.load.map(v => v.toFixed(2)).join(' · ')}（1/5/15 分钟 · ${cores} 核）`);
      }
      setText('sys-time', d.time || '');
    } catch {}
  }
  function setText(id, text) { const el = find(id); if (el) el.textContent = text; }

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
