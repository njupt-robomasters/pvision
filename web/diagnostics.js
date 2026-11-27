// 诊断导出：把车端最近一段遥测连同参数写成 logs/diag-*.jsonl，下载给分析；文件在车端可删。
// 自瞄后端页负责保存，系统设置页负责查看、下载与清理，两边共用同一份列表。

import { request, post } from './workbench.js';

const fmt = info => `${info.name} · ${info.mb} MB`;

export function setupDiagnostics({ seconds, save, download, status, files, refresh, context = () => ({}) }) {
  // seconds() 返回要导出的秒数，取当前曲线窗口
  const state = { files: [], prefs: { seconds: 60, keep_files: 10 }, busy: false };

  function render() {
    const box = files();
    if (!box) return;
    box.replaceChildren(...state.files.map(info => {
      const row = document.createElement('div');
      row.className = 'diag-file';
      const name = document.createElement('span');
      name.textContent = fmt(info);
      const time = document.createElement('span');
      time.className = 'muted';
      time.textContent = info.time;
      const link = document.createElement('a');
      link.href = `api/diagnostics/${encodeURIComponent(info.name)}`;
      link.textContent = '下载';
      const drop = document.createElement('button');
      drop.type = 'button';
      drop.textContent = '删除';
      drop.onclick = () => remove(info.name);
      row.append(name, time, link, drop);
      return row;
    }));
    if (!state.files.length) {
      const empty = document.createElement('p');
      empty.className = 'field-note';
      empty.textContent = '还没有导出过诊断数据。在「自瞄后端」页点「保存诊断」。';
      box.append(empty);
    }
  }

  async function load() {
    try {
      const data = await request('diagnostics');
      state.files = data.files ?? [];
      state.prefs = data.prefs ?? state.prefs;
      const button = save();
      if (button) button.disabled = false;
      const link = download();
      if (link) link.disabled = !state.files.length;
      render();
    } catch {}
  }

  async function run() {
    if (state.busy) return undefined;
    state.busy = true;
    const output = status();
    const button = save();
    if (button) button.disabled = true;
    if (output) output.textContent = '正在导出…';
    try {
      const info = await post('diagnostics/save', {seconds: seconds(), context: context()});
      if (output) {
        // 存好就能直接下载：链接跟着状态文字走，不用去系统页找
        output.replaceChildren(`${fmt(info)} · ${info.frames ?? '—'} 帧 · `);
        const link = document.createElement('a');
        link.href = `api/diagnostics/${encodeURIComponent(info.name)}`;
        link.textContent = '下载';
        output.append(link);
      }
      await load();
      return info;
    } catch (error) {
      if (output) output.textContent = `导出失败：${error.message}`;
    } finally {
      state.busy = false;
      if (button) button.disabled = false;
    }
    return undefined;
  }

  async function remove(name) {
    try {
      await post('diagnostics/remove', {name});
      await load();
    } catch (error) {
      const output = status();
      if (output) output.textContent = `删除失败：${error.message}`;
    }
  }

  save()?.addEventListener('click', run);
  // 存好再下载：一次点击拿到这一段的诊断包，不用先去系统页列表里找
  download()?.addEventListener('click', async () => {
    const info = await run();
    if (info?.name) location.href = `api/diagnostics/${encodeURIComponent(info.name)}`;
  });
  refresh()?.addEventListener('click', load);
  document.getElementById('diag-clear')?.addEventListener('click', async () => {
    if (!state.files.length || state.busy) return;
    state.busy = true;
    try {
      const data = await post('diagnostics/clear', {});
      const output = status();
      if (output) output.textContent = data.removed ? `已删除 ${data.removed} 份 · ${data.mb} MB` : '没有可删的诊断包';
      await load();
    } catch (error) {
      const output = status();
      if (output) output.textContent = `删除失败：${error.message}`;
    } finally {
      state.busy = false;
    }
  });
  load();

  return {load, render};
}
