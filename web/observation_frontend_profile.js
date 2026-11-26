import { request, post } from './workbench.js';

// 识别参数侧栏：detector / ROI / camera 分组
// 车端源 → /api/params/car/frontend；仿真源 → /api/params/sim/frontend
// 配置文件选择 → GET/POST /api/params/{source}

export function setupFrontendProfile(container) {
  if (!container) return () => {};
  const find = id => container.querySelector(`#${id}`);

  const inputs = new Map();
  let applied = {}, loaded = false, busy = false, currentSource = null;

  function readInput(input) {
    if (input.type === 'checkbox') return input.checked;
    if (input.tagName === 'SELECT') return input.value;
    return input.type === 'number' ? input.valueAsNumber : input.value;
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

  function buildGroups(schemaGroups) {
    const container2 = find('fe-groups');
    if (!container2) return;
    container2.replaceChildren();
    inputs.clear();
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
        } else {
          input = document.createElement('input');
          Object.assign(input, {
            type: 'number', name: field.name,
            step: field.kind === 'int' ? '1' : 'any', required: true,
          });
          if (field.min !== null) input.min = field.min;
          if (field.max !== null) input.max = field.max;
          label.append(`${field.label}${field.unit ? ` (${field.unit})` : ''}`, input);
        }
        inputs.set(field.name, input);
        box.append(label);
      }
      details.append(summary, box);
      container2.append(details);
    }
  }

  function endpoint(section) {
    return `params/${currentSource}/${section}`;
  }

  function refreshButtons() {
    for (const id of ['fe-apply', 'fe-save', 'fe-reload']) {
      const btn = find(id); if (btn) btn.disabled = busy || !loaded;
    }
    for (const input of inputs.values()) input.disabled = busy;
    const sel = find('fe-config-select');
    if (sel) sel.disabled = busy;
    for (const id of ['fe-config-set-default']) {
      const btn = find(id); if (btn) btn.disabled = busy;
    }
  }

  async function loadProfile() {
    busy = true; refreshButtons();
    const statusEl = find('fe-status');
    try {
      // 配置文件列表
      const meta = await request(endpoint('').replace('/frontend', ''));
      const sel = find('fe-config-select');
      if (sel) {
        sel.replaceChildren();
        for (const cfg of meta.configs ?? []) {
          const opt = document.createElement('option');
          opt.value = cfg; opt.textContent = cfg.replace('configs/', '').replace('.yaml', '');
          if (cfg === meta.path) opt.selected = true;
          sel.append(opt);
        }
      }
      const defaultLabel = find('fe-config-default');
      if (defaultLabel) defaultLabel.textContent = `默认：${meta.default ?? '—'}`;

      // frontend 参数
      const data = await request(endpoint('frontend'));
      buildGroups(data.fields);
      applied = data.current; writeAll(applied); loaded = true;
      if (statusEl) statusEl.textContent = '';
    } catch (error) {
      if (statusEl) statusEl.textContent = `读取失败：${error.message}`;
    }
    busy = false; refreshButtons();
  }

  async function editParams(action) {
    if (busy || !loaded) return;
    const payload = { action };
    if (action === 'apply') {
      const invalid = [...inputs.values()].find(input => !input.validity.valid);
      if (invalid) { invalid.reportValidity(); return; }
      payload.values = Object.fromEntries([...inputs].map(([name, input]) => [name, readInput(input)]));
    }
    busy = true; refreshButtons();
    const statusEl = find('fe-status');
    try {
      const data = await post(endpoint('frontend'), payload);
      if (data.current) { applied = data.current; writeAll(applied); }
      if (statusEl) statusEl.textContent = {
        apply: '已应用（相机参数约 1 s 生效）',
        save: '已写入配置文件',
        reload: '已从文件重新读取',
      }[action] ?? '已完成';
    } catch (error) {
      if (statusEl) statusEl.textContent = `操作失败：${error.message}`;
    }
    busy = false; refreshButtons();
  }

  async function selectConfig(path) {
    busy = true; refreshButtons();
    const statusEl = find('fe-status');
    try {
      await post(endpoint('').replace('/frontend', ''), { action: 'select', path });
      // 重新加载 frontend 参数
      const data = await request(endpoint('frontend'));
      buildGroups(data.fields);
      applied = data.current; writeAll(applied);
      if (statusEl) statusEl.textContent = `已切换到 ${path.replace('configs/', '')}`;
    } catch (error) {
      if (statusEl) statusEl.textContent = `切换失败：${error.message}`;
    }
    busy = false; refreshButtons();
  }

  async function setDefault() {
    busy = true; refreshButtons();
    const statusEl = find('fe-status');
    try {
      await post(endpoint('').replace('/frontend', ''), { action: 'set-default' });
      const meta = await request(endpoint('').replace('/frontend', ''));
      const defaultLabel = find('fe-config-default');
      if (defaultLabel) defaultLabel.textContent = `默认：${meta.default ?? '—'}`;
      if (statusEl) statusEl.textContent = '已更新默认配置';
    } catch (error) {
      if (statusEl) statusEl.textContent = `操作失败：${error.message}`;
    }
    busy = false; refreshButtons();
  }

  // 事件绑定
  const form = find('fe-form');
  if (form) {
    form.oninput = event => { if (event.target.name) markDirty(); };
    form.onsubmit = event => { event.preventDefault(); editParams('apply'); };
  }
  if (find('fe-save')) find('fe-save').onclick = () => editParams('save');
  if (find('fe-reload')) find('fe-reload').onclick = () => editParams('reload');
  const sel = find('fe-config-select');
  if (sel) sel.onchange = () => { if (sel.value) selectConfig(sel.value); };
  if (find('fe-config-set-default')) find('fe-config-set-default').onclick = setDefault;

  return {
    apply: () => editParams('apply'),
    save: () => editParams('save'),
    reload: () => editParams('reload'),
    show(source) {
      // source: 'sim' | 'live' | null（隐藏）
      container.hidden = !source;
      if (!source) return;
      if (source !== currentSource) {
        currentSource = source;
        loaded = false;
        inputs.clear();
        const g = find('fe-groups'); if (g) g.replaceChildren();
      }
      if (!loaded && !busy) loadProfile();
    },
  };
}
