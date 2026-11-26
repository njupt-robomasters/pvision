import { request, post } from './workbench.js';

// 识别参数侧栏：detector / ROI / camera 分组
// 车端源 → /api/params/real/frontend；仿真源 → /api/params/sim/frontend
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
      details.open = true;
      const summary = document.createElement('summary');
      summary.innerHTML = `<span>${group.title}</span><small>${group.origin}</small>`;
      const box = document.createElement('div'); box.className = 'fields';
      // 勾选项排在分组最后一行、单独占满整行：夹在一堆数值中间既不像开关，也打乱栅格对齐
      const ordered = [...group.fields.filter(field => field.kind !== 'bool'),
                       ...group.fields.filter(field => field.kind === 'bool')];
      for (const field of ordered) {
        const label = document.createElement('label');
        label.title = `${field.name}${field.hint ? ' · ' + field.hint : ''}`;
        let input;
        if (field.kind === 'bool') {
          input = document.createElement('input');
          input.type = 'checkbox'; input.name = field.name;
          label.className = 'check-field';
          label.append(input, ` ${field.label}`);
        } else if (field.kind === 'choice') {
          input = document.createElement('select'); input.name = field.name;
          for (const option of field.options ?? []) {
            const item = document.createElement('option');
            item.value = option;
            // 模型只显示文件名，路径放 title，避免下拉过宽
            item.textContent = field.name === 'model_path'
              ? option.split('/').pop().replace('.xml', '') : option;
            item.title = option;
            input.append(item);
          }
          label.append(`${field.label}${field.unit ? ` (${field.unit})` : ''}`, input);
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
    for (const input of inputs.values()) input.disabled = busy;
  }

  // ROI 裁剪项只在勾选「启用 ROI 裁剪」后显示
  function syncRoi() {
    const toggle = inputs.get('use_roi');
    const enabled = !toggle || toggle.checked;
    for (const name of ['roi_x', 'roi_y', 'roi_width', 'roi_height']) {
      const input = inputs.get(name);
      if (input) input.closest('label').hidden = !enabled;
    }
  }

  async function loadProfile() {
    busy = true; refreshButtons();
    const statusEl = find('fe-status');
    try {
      // frontend 参数
      const data = await request(endpoint('frontend'));
      buildGroups(data.fields);
      applied = data.current; writeAll(applied); loaded = true;
      syncRoi();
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
      throw error;  // 页头参数栏据此提示，不能报成功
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
  const roiToggle = inputs.get('use_roi');
  if (roiToggle) roiToggle.onchange = syncRoi;

  const pending = () => [...inputs].filter(([name, input]) => readInput(input) !== applied[name]).length;
  const dirty = () => pending() > 0;

  // ROI：页面据此在识别画面上画出裁剪框，并显示真正送进网络的裁剪结果
  function roi() {
    const enabled = Boolean(inputs.get('use_roi')?.checked);
    const value = name => { const input = inputs.get(name); return input ? input.valueAsNumber : NaN; };
    return {enabled, x: value('roi_x'), y: value('roi_y'), width: value('roi_width'), height: value('roi_height')};
  }


  return {
    dirty, pending,
    roi,
    sync: syncRoi,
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
