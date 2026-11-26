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
  const pendingOut = find('config-pending');
  let busy = false, page = null, path = null, appliedCount = 0, files = null;

  const endpoint = () => `params/${source()}`;
  const label = value => String(value);

  function setStatus(text) { if (status) status.textContent = text; }
  // 两件事分开计数：表单改了没点「应用到内存」算待应用；内存里有未落盘的改动算待保存
  // 待应用只数当前页（别的页没挂载表单），待保存是整份文件，任何一页的改动都算数
  const pendingForm = () => {
    const handler = handlers[page];
    return Number(handler?.pending?.() ?? (handler?.dirty?.() ? 1 : 0));
  };
  function refreshPending() {
    if (!pendingOut) return;
    const form = pendingForm();
    const parts = [];
    if (form) parts.push(`${form} 项待应用`);
    if (appliedCount) parts.push(`${appliedCount} 项待保存`);
    pendingOut.textContent = parts.join(' · ');
    pendingOut.hidden = !parts.length;
    pendingOut.dataset.state = form ? 'apply' : 'save';
    pendingOut.title = form ? '当前页有改动还没点「应用到内存」' : '内存里的改动还没写进参数文件';
  }
  // 两个按钮各管各的：有表单改动才能「应用到内存」，内存里有未落盘的改动才能「保存到文件」
  function refreshButtons() {
    const handler = handlers[page];
    buttons.reload.disabled = busy || !path;
    buttons.default.disabled = busy || !path;
    buttons.save.disabled = busy || !path || !appliedCount;
    buttons.apply.disabled = busy || !path || !handler || !handler.dirty?.();
    if (select) select.disabled = busy;
    refreshPending();
  }

  // 选项只在文件集合变化时重建：replaceChildren 会关掉已经展开的原生下拉
  // 列出的都是完整配置（识别模型、内外参、仿真环境参数俱全），实车与仿真都能直接用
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
      const meta = await request(endpoint());
      renderOptions(meta);
      appliedCount = Number(meta.pending ?? 0);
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
      appliedCount = Number(meta.pending ?? 0);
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
      setStatus(`已切换到 ${label(value)}`.replace(/\s+/g, ' '));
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
