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
  let busy = false, page = null, path = null, fileDirty = false, files = null;

  const endpoint = () => `params/${source()}`;
  const label = value => String(value);

  function setStatus(text) { if (status) status.textContent = text; }
  // 有未应用的改动才能「应用到内存」；页内 handler 自带应用/保存/重载时按它自己的状态
  function refreshButtons() {
    const handler = handlers[page];
    buttons.reload.disabled = busy || !path;
    buttons.default.disabled = busy || !path;
    buttons.save.disabled = busy || !path || (handler ? false : !fileDirty);
    buttons.apply.disabled = busy || !path || !handler || !handler.dirty?.();
    if (select) select.disabled = busy;
  }

  // 选项只在文件集合变化时重建：replaceChildren 会关掉已经展开的原生下拉
  function renderOptions(meta) {
    if (!select) return;
    const list = meta.configs ?? [];
    const changed = !files || files.length !== list.length || files.some((file, index) => file !== list[index]);
    files = list;
    if (changed) {
      select.replaceChildren();
      for (const file of list) {
        const option = document.createElement('option');
        option.value = file; option.textContent = label(file);
        select.append(option);
      }
      if (!list.length) {
        const option = document.createElement('option');
        option.textContent = '该目录没有可用配置';
        select.append(option);
      }
    }
    if (select.value !== (meta.path ?? '')) select.value = meta.path ?? '';
  }

  // 展开下拉前重扫磁盘：不进 busy、不禁用控件，选项没变就不动 DOM
  async function rescan() {
    if (busy) return;
    try {
      renderOptions(await request(endpoint()));
    } catch (error) {
      setStatus(`读取失败：${error.message}`);
    }
  }

  async function load() {
    busy = true; refreshButtons();
    try {
      const meta = await request(endpoint());
      path = meta.path;
      renderOptions(meta);
      bar.title = `${meta.path} · 默认 ${meta.default ?? '—'}`;
      fileDirty = Boolean(meta.dirty);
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
    await load();
  }

  // 页内 handler 自己的保存/重载：成功后重读页头状态，失败只提示
  async function runHandler(name, text) {
    if (busy) return;
    busy = true; refreshButtons();
    try {
      await handlers[page][name]();
      setStatus(text);
      await onChanged?.();
    } catch (error) {
      setStatus(`操作失败：${error.message}`);
    }
    busy = false; refreshButtons();
    await load();
  }

  if (select) {
    // 每次展开或点击都重扫磁盘，新增的文件立刻可见；选项没变就不动 DOM
    select.onpointerdown = rescan;
    select.onfocus = rescan;
    select.onchange = () => select_(select.value);
  }
  buttons.apply.onclick = () => {
    const handler = handlers[page];
    if (!handler?.apply) { setStatus('当前页没有可应用的参数'); return; }
    setStatus('');
    Promise.resolve(handler.apply()).then(() => { setStatus('已应用到内存'); return load(true); });
  };
  // 页内 handler 自带保存/重载时优先用它（仿真参数），否则走通用的整文件操作
  buttons.save.onclick = () => {
    const handler = handlers[page];
    return handler?.save ? runHandler('save', '已保存到文件') : fileAction('save', '已保存到文件（同时生效）');
  };
  buttons.reload.onclick = () => {
    const handler = handlers[page];
    return handler?.reload ? runHandler('reload', '已从文件重新加载') : fileAction('reload', '已从文件重新加载');
  };
  buttons.default.onclick = () => fileAction('set-default', '已设为该数据源的默认配置');

  return {
    refresh: load,
    // 表单输入后重算按钮状态：不重新拉接口，只按当前内存与表单差异判断
    sync: refreshButtons,
    setPage(next) {
      page = next;
      refreshButtons();
    },
  };
}
