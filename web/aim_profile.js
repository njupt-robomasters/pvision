import { request, post } from './workbench.js';

// 字段配置从服务端 /api/params/{source}/backend 返回的 schema 动态构建，
// groups 只提供本地的显示顺序和分组标签（与 web/params.py 的 BACKEND_GROUPS 对应）
const GROUP_ORDER = ['tracker', 'select', 'offset', 'delay', 'shooter', 'bullet', 'mpc'];

export function setupAimProfile(form, source = 'sim', prefix = 'aim') {
  if (!form) return () => {};
  const ENDPOINT = `params/${source}/backend`;
  const find = id => form.querySelector(`#${prefix}-${id}`);
  const status = find('profile-status');
  const setStatus = text => { if (status) status.textContent = text; };
  const buttons = ['apply', 'save', 'reload', 'import'].map(find);
  const inputs = new Map();
  let busy = false, applied = {}, loaded = false, schemaGroups = [];

  const readInput = input => input.type === 'checkbox' ? input.checked : input.valueAsNumber;
  const writeInput = (input, value) => input.type === 'checkbox' ? input.checked = value : input.value = value;
  function writeAll(values) {
    for (const [name, input] of inputs) {
      if (name in values) writeInput(input, values[name]);
    }
    markDirty();
  }
  function markDirty() {
    for (const details of form.querySelectorAll('details')) {
      const dirty = [...details.querySelectorAll('[name]')].filter(input => readInput(input) !== applied[input.name]);
      details.querySelectorAll('label').forEach(label => label.classList.toggle('dirty', dirty.some(input => input.closest('label') === label)));
      const summary = details.querySelector('summary');
      if (summary) summary.dataset.dirty = dirty.length ? `${dirty.length} 项待应用` : '';
    }
  }

  function buildGroups(schemaData) {
    const container = find('groups');
    container.replaceChildren();
    schemaGroups = [];
    // 按 GROUP_ORDER 排列，服务端返回里没有的分组跳过
    for (const groupId of GROUP_ORDER) {
      const group = schemaData.find(g => g.id === groupId);
      if (!group) continue;
      const details = document.createElement('details');
      details.id = `aim-${groupId}`; details.open = true;
      const summary = document.createElement('summary');
      summary.innerHTML = `<span>${group.title}</span><small>${group.origin}</small>`;
      const box = document.createElement('div'); box.className = 'fields';
      for (const field of group.fields) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.name = field.name;
        if (field.kind === 'bool') {
          input.type = 'checkbox'; label.className = 'check-field';
          label.append(input, ` ${field.label}`);
        } else {
          Object.assign(input, {type: 'number', step: field.kind === 'int' ? '1' : 'any', required: true});
          if (field.min !== null) input.min = field.min;
          if (field.max !== null) input.max = field.max;
          label.append(`${field.label}${field.unit ? ` (${field.unit})` : ''}`, input);
        }
        label.title = `${field.name}${field.hint ? ' · ' + field.hint : ''}`;
        inputs.set(field.name, input); box.append(label);
      }
      details.append(summary, box); container.append(details);
      schemaGroups.push(group);
    }
  }

  function refreshControls() {
    for (const button of buttons) if (button) button.disabled = busy || !loaded;
    for (const input of inputs.values()) input.disabled = busy;
  }

  async function loadProfile() {
    busy = true; refreshControls();
    try {
      const data = await request(ENDPOINT);
      buildGroups(data.fields);
      applied = data.current; writeAll(applied); loaded = true;
      setStatus('');
    } catch (error) { setStatus(`参数读取失败：${error.message}`); }
    finally { busy = false; refreshControls(); }
  }

  async function edit(action) {
    if (busy || !loaded || form.hidden) return;
    const payload = {action};
    if (action === 'apply') {
      const invalid = [...inputs.values()].find(input => !input.validity.valid);
      if (invalid) {
        invalid.closest('details').open = true;
        setStatus(`${invalid.closest('label').textContent.trim()}：请输入有效数值`);
        invalid.reportValidity(); return;
      }
      payload.values = Object.fromEntries([...inputs].map(([name, input]) => [name, readInput(input)]));
    }
    busy = true; refreshControls();
    try {
      const data = await post(ENDPOINT, payload);
      if (data.file && action === 'reload') {
        // 整份重载已清掉内存改动，表单直接回到文件值，不再标黄
        applied = data.file; writeAll(applied);
        setStatus('已重新读取参数文件');
      } else if (data.current) {
        applied = data.current; writeAll(applied);
        setStatus(action === 'apply' ? '已应用到仿真火控' : '已把当前应用值写入参数文件');
      } else if (action === 'import') {
        // import：从 car 配置文件读取 backend 参数作为草稿
        const car = await request('params/real/backend');
        writeAll(car.current); setStatus('已导入车端配置的自瞄参数 · 标黄字段待应用');
      } else {
        setStatus('已完成');
      }
    } catch (error) {
      setStatus(`操作失败：${error.message}`);
      throw error;  // 页头参数栏据此提示，不能报成功
    } finally { busy = false; refreshControls(); }
  }

  form.oninput = event => { if (event.target.name) { markDirty(); setStatus('草稿待应用'); } };
  // 页内按钮自己吞掉异常：错误已写在本页状态栏，不再冒泡成未处理拒绝
  const run = action => edit(action).catch(() => {});
  if (form.tagName === 'FORM') form.onsubmit = event => { event.preventDefault(); run('apply'); };
  if (find('apply')) find('apply').onclick = () => run('apply');
  if (find('save')) find('save').onclick = () => run('save');
  if (find('reload')) find('reload').onclick = () => run('reload');
  if (find('import')) find('import').onclick = () => run('import');

  // 页内按钮与页头共用配置文件栏走同一套动作
  const pending = () => [...inputs].filter(([name, input]) => readInput(input) !== applied[name]).length;
  const dirty = () => pending() > 0;

  return {
    dirty, pending,
    apply: () => edit('apply'),
    save: () => edit('save'),
    reload: () => edit('reload'),
    show(show) {
      const wasHidden = form.hidden;
      form.hidden = !show;
      if (show && wasHidden && !loaded && !busy) loadProfile();
    },
  };
}
