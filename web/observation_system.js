import { request, post } from './workbench.js';

// 系统设置选项卡：参数配置（model/device/serial）+ 系统状态 + 维护操作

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

  // ---- 参数 ----
  const inputs = new Map();
  let applied = {}, loaded = false, paramBusy = false;

  function readInput(input) {
    if (input.type === 'checkbox') return input.checked;
    return input.tagName === 'SELECT' ? input.value : input.value;
  }
  function writeInput(input, value) {
    if (input.type === 'checkbox') input.checked = value;
    else input.value = value;
  }
  function writeAll(values) {
    for (const [name, input] of inputs) {
      if (name in values) writeInput(input, values[name]);
    }
    markDirty();
  }
  function markDirty() {
    for (const [name, input] of inputs) {
      const label = input.closest('label');
      if (label) label.classList.toggle('dirty', readInput(input) !== applied[name]);
    }
  }

  function buildParamFields(schemaGroups) {
    const container = find('sys-params-groups');
    if (!container) return;
    container.replaceChildren();
    for (const group of schemaGroups) {
      const details = document.createElement('details');
      details.open = false;
      const summary = document.createElement('summary');
      summary.innerHTML = `<span>${group.title}</span><small>${group.origin}</small>`;
      const box = document.createElement('div'); box.className = 'fields';
      for (const field of group.fields) {
        const label = document.createElement('label');
        label.title = `${field.name}${field.hint ? ' · ' + field.hint : ''}`;
        let input;
        if (field.kind === 'bool') {
          input = document.createElement('input');
          input.type = 'checkbox'; input.name = field.name;
          label.className = 'check-field';
          label.append(input, ` ${field.label}`);
        } else if (field.kind === 'choice') {
          input = document.createElement('select');
          input.name = field.name;
          for (const opt of (field.options ?? [])) {
            const option = document.createElement('option');
            option.value = opt;
            // model_path: 只显示文件名
            option.textContent = field.name === 'model_path' ? opt.split('/').pop().replace('.xml', '') : opt;
            option.title = opt;
            input.append(option);
          }
          label.append(`${field.label}${field.unit ? ` (${field.unit})` : ''}`, input);
        } else if (field.kind === 'text') {
          input = document.createElement('input');
          Object.assign(input, { type: 'text', name: field.name, spellcheck: false, required: true });
          label.append(`${field.label}${field.hint ? '' : ''}`, input);
        } else {
          input = document.createElement('input');
          Object.assign(input, { type: 'number', name: field.name, step: 'any', required: true });
          if (field.min !== null) input.min = field.min;
          if (field.max !== null) input.max = field.max;
          label.append(`${field.label}${field.unit ? ` (${field.unit})` : ''}`, input);
        }
        inputs.set(field.name, input);
        box.append(label);
      }
      details.append(summary, box);
      container.append(details);
    }
  }

  function refreshParamButtons() {
    for (const id of ['sys-apply', 'sys-save', 'sys-reload']) {
      const btn = find(id); if (btn) btn.disabled = paramBusy || !loaded;
    }
    for (const input of inputs.values()) input.disabled = paramBusy;
  }

  async function loadParams() {
    paramBusy = true; refreshParamButtons();
    const statusEl = find('sys-params-status');
    try {
      const data = await request('params/car/system');
      setText('sys-config-path', data.path ?? '—');
      buildParamFields(data.fields);
      applied = data.current; writeAll(applied); loaded = true;
      if (statusEl) statusEl.textContent = '';
    } catch (error) {
      if (statusEl) statusEl.textContent = `读取失败：${error.message}`;
    }
    paramBusy = false; refreshParamButtons();
  }

  async function editParams(action) {
    if (paramBusy || !loaded) return;
    const payload = { action };
    if (action === 'apply') {
      payload.values = Object.fromEntries([...inputs].map(([name, input]) => [name, readInput(input)]));
    }
    paramBusy = true; refreshParamButtons();
    const statusEl = find('sys-params-status');
    try {
      const data = await post('params/car/system', payload);
      if (data.current) { applied = data.current; writeAll(applied); }
      if (statusEl) statusEl.textContent = {
        apply: '已应用（串口/模型更改需重启自瞄服务）',
        save: '已写入配置文件',
        reload: '已从文件重新读取',
      }[action] ?? '已完成';
    } catch (error) {
      if (statusEl) statusEl.textContent = `操作失败：${error.message}`;
    }
    paramBusy = false; refreshParamButtons();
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
  const paramsForm = find('sys-params-form');
  if (paramsForm) {
    paramsForm.oninput = event => { if (event.target.name) markDirty(); };
    paramsForm.onsubmit = event => { event.preventDefault(); editParams('apply'); };
  }
  if (find('sys-save')) find('sys-save').onclick = () => editParams('save');
  if (find('sys-reload')) find('sys-reload').onclick = () => editParams('reload');
  for (const action of ['restart', 'reboot']) {
    const btn = find(`sys-${action}`);
    if (btn) btn.onclick = () => runAction(action);
  }

  let showing = false;
  return {
    apply: () => editParams('apply'),
    save: () => editParams('save'),
    reload: () => editParams('reload'),
    show(show) {
      showing = show;
      section.hidden = !show;
      if (show) {
        loadStatus();
        if (!loaded) loadParams();
        if (!statusTimer) statusTimer = setInterval(loadStatus, 10000);
      } else {
        clearInterval(statusTimer); statusTimer = null;
      }
    },
  };
}
