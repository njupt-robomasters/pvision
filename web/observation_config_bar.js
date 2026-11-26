import { request, post } from './workbench.js';

// 页头共用的参数文件栏：选择文件、应用到内存、保存到文件、重新加载、设为默认
// 实车页用 configs/real/ 下的文件，仿真页用 configs/sim/ 下的文件，下拉每次展开都重扫磁盘

export function setupConfigBar({source, handlers, onChanged}) {
  const find = id => document.getElementById(id);
  const bar = find('config-bar');
  if (!bar) return {refresh() {}, setPage() {}};
  const select = find('config-select');
  const buttons = {apply: find('config-apply'), save: find('config-save'),
                   reload: find('config-reload'), default: find('config-default')};
  const status = find('config-status');
  let busy = false, page = null, sourceName = null, path = null;

  const endpoint = () => `params/${source()}`;
  const label = value => String(value).replace(/^configs\//, '').replace(/\.yaml$/, '');

  function setStatus(text) { if (status) status.textContent = text; }
  function refreshButtons() {
    for (const key of ['save', 'reload', 'default']) buttons[key].disabled = busy || !path;
    buttons.apply.disabled = busy || !path || !handlers[page];
    if (select) select.disabled = busy;
  }

  async function load() {
    const name = source();
    if (name !== sourceName) { sourceName = name; }
    busy = true; refreshButtons();
    try {
      const meta = await request(endpoint());
      path = meta.path;
      if (select) {
        select.replaceChildren();
        for (const file of meta.configs ?? []) {
          const option = document.createElement('option');
          option.value = file; option.textContent = label(file);
          if (file === meta.path) option.selected = true;
          select.append(option);
        }
        if (!(meta.configs ?? []).length) {
          const option = document.createElement('option');
          option.textContent = '该目录没有可用配置';
          select.append(option);
        }
      }
      bar.title = `${meta.path} · 默认 ${meta.default ?? '—'}`;
      setStatus(meta.dirty ? '有未保存的改动' : '');
    } catch (error) {
      setStatus(`读取失败：${error.message}`);
    }
    busy = false; refreshButtons();
  }

  async function select_(value) {
    if (busy || !value || value === path) return;
    busy = true; refreshButtons();
    try {
      await post(endpoint(), {action: 'select', path: value});
      path = value;
      setStatus(`已切换到 ${label(value)}`);
      await onChanged?.();
    } catch (error) {
      setStatus(`切换失败：${error.message}`);
      if (select) select.value = path ?? '';
    }
    busy = false; refreshButtons();
  }

  async function fileAction(action, text) {
    if (busy || !path) return;
    busy = true; refreshButtons();
    try {
      await post(endpoint(), {action});
      setStatus(text);
      await onChanged?.();
    } catch (error) {
      setStatus(`操作失败：${error.message}`);
    }
    busy = false; refreshButtons();
  }

  if (select) {
    // 每次展开或点击都重扫磁盘，新增的文件立刻可见
    select.onpointerdown = () => { if (!busy) load(); };
    select.onfocus = () => { if (!busy) load(); };
    select.onchange = () => select_(select.value);
  }
  buttons.apply.onclick = () => {
    const handler = handlers[page];
    if (!handler) { setStatus('当前页没有可应用的参数'); return; }
    setStatus('');
    handler.apply?.();
  };
  buttons.save.onclick = () => fileAction('save', '已保存到文件（同时生效）');
  buttons.reload.onclick = () => fileAction('reload', '已从文件重新加载');
  buttons.default.onclick = () => fileAction('set-default', '已设为该数据源的默认配置');

  return {
    refresh: load,
    setPage(next) {
      page = next;
      refreshButtons();
    },
  };
}
