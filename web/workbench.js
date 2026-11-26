// API 路由：仿真用 /api/sim/，实车用 /api/live/，共用用 /api/
const TIMEOUT = 5000;

// 实时命令（仿真会话、实车命令）走 pvision_stream.js 的 WebSocket；参数文件、标定、系统仍走 HTTP
let realtime = null;
export const useRealtime = link => { realtime = link; };

async function api(url, options) {
  const response = await fetch(url, {...options, signal: AbortSignal.timeout(TIMEOUT)});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export const request = (path, options) => api(`/api/${path}`, options);
export const post = (path, data) => realtime && (path === 'sim/session' || path.startsWith('live/'))
  ? realtime.command(path, data)
  : api(`/api/${path}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});

export function tabs(list, onChange) {
  const buttons = [...list.querySelectorAll('[role=tab]')];
  function select(id, focus = false) {
    for (const button of buttons) {
      const selected = button.id === id;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
      document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
      if (selected && focus) button.focus({preventScroll: true});
    }
    onChange(id);
  }
  for (const button of buttons) button.onclick = () => {
    select(button.id);
    document.getElementById(button.getAttribute('aria-controls')).focus({preventScroll: true});
  };
  list.onkeydown = event => {
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    const offsets = {ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: buttons.length - 1};
    if (!Object.hasOwn(offsets, event.key)) return;
    event.preventDefault();
    select(buttons[(offsets[event.key] + buttons.length) % buttons.length].id, true);
  };
  return select;
}
