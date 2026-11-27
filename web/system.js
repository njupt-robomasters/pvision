import { request, post } from './workbench.js';

// 系统设置选项卡：画面、诊断文件、日志三组一起应用，下面是运行状态与重启

export function setupSystem(section) {
  if (!section) return () => {};
  const find = id => section.querySelector(`#${id}`);

  let statusTimer = null;
  let prefsFilled = false;

  const SERVICE_LABEL = { active: '运行中', inactive: '已停止', failed: '异常', unknown: '未知' };
  function formatUptime(s) {
    if (s == null) return '—';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return d ? `${d} 天 ${h} 时 ${m} 分` : `${h} 时 ${m} 分`;
  }
  const setText = (id, text) => { const el = find(id); if (el) el.textContent = text; };

  // ---- 运行状态 ----
  async function loadStatus() {
    try {
      const d = await request('system');
      setText('sys-hostname', d.hostname || '—');
      setText('sys-cpu', d.cpu || '—');
      setText('sys-gpu', d.gpu?.name || '未识别');
      // 只给「在跑 / 没跑」，systemd 这类名词留给命令行
      const state = d.services?.pvision;
      const badge = find('sys-service-state');
      if (badge) {
        badge.textContent = state === 'no-systemd' ? '未注册开机自启'
          : SERVICE_LABEL[state] ?? state ?? '—';
        badge.dataset.state = state ?? '';
      }
      if (d.memory_mb?.MemTotal) {
        const used = d.memory_mb.MemTotal - (d.memory_mb.MemAvailable ?? 0);
        setText('sys-memory', `${used} / ${d.memory_mb.MemTotal} MB`);
      }
      if (d.disk?.total_gb) {
        setText('sys-disk', `已用 ${(d.disk.total_gb - d.disk.free_gb).toFixed(1)} / 共 ${d.disk.total_gb} GB`);
      }
      setText('sys-uptime', formatUptime(d.uptime_s));
      setText('sys-service-uptime', formatUptime(d.service_uptime_s));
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

  // ---- 画面 / 诊断文件 / 日志：一张卡、一个「应用」----
  const PREF_FIELDS = [['fps', 'pref-fps'], ['scale', 'pref-scale'], ['bitrate', 'pref-bitrate'],
                       ['level', 'pref-level'], ['max_mb', 'pref-max']];

  function fillPrefs(prefs) {
    if (!prefs || prefsFilled) return;
    prefsFilled = true;
    const values = {...prefs.stream, ...prefs.log};
    for (const [key, id] of PREF_FIELDS) {
      const el = find(id);
      if (!el) continue;
      const value = String(values[key]);
      if (el.tagName === 'SELECT') {
        // 文件里存了不在选项里的值（手改过）时补一个同名选项，避免下拉显示空白
        if (![...el.options].some(option => option.value === value)) el.add(new Option(value, value));
      }
      el.value = value;
    }
    const exportMax = find('pref-export-max');
    if (exportMax) exportMax.value = String(prefs.export?.max_mb ?? 100);
  }

  const number = id => Number(find(id)?.value);

  async function applyPrefs() {
    const button = find('sys-apply');
    const statusEl = find('sys-prefs-status');
    if (button) button.disabled = true;
    if (statusEl) statusEl.textContent = '正在应用…';
    try {
      const result = await post('system/prefs', {
        stream: {fps: number('pref-fps'), scale: number('pref-scale'), bitrate: number('pref-bitrate')},
        log: {level: find('pref-level').value, max_mb: number('pref-max')},
        // 诊断包固定带画面帧，接口仍保留 images 字段
        export: {max_mb: number('pref-export-max'), images: true},
      });
      if (statusEl) statusEl.textContent = `已应用${result?.removed ? `，回收 ${result.removed} 份旧日志` : ''}`;
      loadStatus();
    } catch (error) {
      if (statusEl) statusEl.textContent = `失败：${error.message}`;
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function clearLogs() {
    const button = find('sys-log-clear');
    const statusEl = find('sys-prefs-status');
    if (!confirm('清空 logs/ 下的日志文件？当前运行不受影响，正在写的日志从空文件继续。')) return;
    if (button) button.disabled = true;
    if (statusEl) statusEl.textContent = '正在删除日志…';
    try {
      const data = await post('system/logs/clear', {});
      if (statusEl) {
        statusEl.textContent = data.removed
          ? `已清空 ${data.removed} 份日志 · ${data.mb} MB` : '没有可删的日志';
      }
      loadStatus();
    } catch (error) {
      if (statusEl) statusEl.textContent = `删除失败：${error.message}`;
    } finally {
      if (button) button.disabled = false;
    }
  }

  // ---- 重启：两个按钮都要二次确认 ----
  const CONFIRM = {
    restart: '重启自瞄与调试台服务？画面会中断约 3 秒，参数从配置文件重新加载。',
    reboot: '重启这台小电脑？自瞄会停止约 30 秒，期间网页断开。',
  };

  async function runAction(action) {
    if (!confirm(CONFIRM[action])) return;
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

  for (const action of ['restart', 'reboot']) {
    const btn = find(`sys-${action}`);
    if (btn) btn.onclick = () => runAction(action);
  }
  find('sys-apply')?.addEventListener('click', applyPrefs);
  find('sys-prefs-form')?.addEventListener('submit', event => { event.preventDefault(); applyPrefs(); });
  find('sys-log-clear')?.addEventListener('click', clearLogs);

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
