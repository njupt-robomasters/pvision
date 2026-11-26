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
  let busy = false, page = null, path = null, fileDirty = false, files = null, simSource = null;

  const endpoint = () => `params/${source()}`;
  const label = value => String(value);

  function setStatus(text) { if (status) status.textContent = text; }
  // 两个按钮各管各的：有表单改动才能「应用到内存」，内存里有未落盘的改动才能「保存到文件」
  // 保存的状态由服务端给出，整份文件算一套，任何一页的改动都算数
  function refreshButtons() {
    const handler = handlers[page];
    buttons.reload.disabled = busy || !path;
    buttons.default.disabled = busy || !path;
    buttons.save.disabled = busy || !path || !fileDirty;
    buttons.apply.disabled = busy || !path || !handler || !handler.dirty?.();
    if (select) select.disabled = busy;
  }

  // 选项只在文件集合变化时重建：replaceChildren 会关掉已经展开的原生下拉
  // 仿真源用不了不带仿真参数的文件，这类选项标灰并从名称上说明
  function renderOptions(meta) {
    if (!select) return;
    const list = meta.configs ?? [];
    const capable = new Set(meta.sim_files ?? []);
    const sim = source() === 'sim';
    const changed = !files || files.length !== list.length || files.some((file, index) => file !== list[index]) || sim !== simSource;
    files = list; simSource = sim;
    if (changed) {
      select.replaceChildren();
      for (const file of list) {
        const option = document.createElement('option');
        option.value = file; option.textContent = label(file);
        if (sim && !capable.has(file)) { option.disabled = true; option.textContent = `${file}（无仿真参数）`; }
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
      const meta = await request(endpoint());
      renderOptions(meta);
      fileDirty = Boolean(meta.dirty);
      refreshButtons();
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
    await load();
  }

  if (select) {
    // 每次展开或点击都重扫磁盘，新增的文件立刻可见；选项没变就不动 DOM
    select.onpointerdown = rescan;
    select.onfocus = rescan;
    select.onchange = () => select_(select.value);
  }
  buttons.apply.onclick = async () => {
    const handler = handlers[page];
    if (!handler?.apply) { setStatus('当前页没有可应用的参数'); return; }
    busy = true; refreshButtons();
    try {
      await handler.apply();
      setStatus('已应用到内存');
    } catch (error) {
      setStatus(`应用失败：${error.message}`);
    }
    await load();
  };
  // 保存与重载都是整份文件，不分页；仿真参数一起写、一起读回
  buttons.save.onclick = () => fileAction('save', '已保存到文件（同时生效）');
  buttons.reload.onclick = () => fileAction('reload', '已从文件重新加载');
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
