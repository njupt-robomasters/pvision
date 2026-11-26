// 空状态三档：ok 绿（正常等待）、warn 黄（缺数据或要用户操作）、error 红（链路断开或出错）
// 各页面只关心当前属于哪一档，配色与图标由 app.css 统一处理
export function setEmpty(el, state, title, hint) {
  if (!el) return;
  el.dataset.state = state;
  const label = el.querySelector('b');
  if (title && label && label.textContent !== title) label.textContent = title;
  if (hint === undefined) return;
  const note = el.querySelector('p');
  if (note) note.textContent = hint;
  else if (hint) {
    const line = document.createElement('p');
    line.textContent = hint;
    el.append(line);
  }
}
