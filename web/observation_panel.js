const KEY = 'potential.observation.panel.v1';
const EDGE = 8;

export function movablePanel(panel, handle, reset) {
  const grip = panel.querySelector('#resize-sim');
  let position = null, drag = null, size = null, resizing = null;
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    if (Number.isFinite(saved?.left) && Number.isFinite(saved?.top)) position = {left: saved.left, top: saved.top};
    if (Number.isFinite(saved?.width) && Number.isFinite(saved?.height)) size = {width: saved.width, height: saved.height};
  } catch { position = null; }

  function place() {
    if (panel.hidden) return;
    if (size) {
      panel.style.width = `${Math.min(Math.max(300, size.width), document.documentElement.clientWidth - EDGE * 2)}px`;
      panel.style.height = `${Math.min(Math.max(340, size.height), innerHeight - EDGE * 2)}px`;
      panel.classList.add('sized');
    }
    if (!position) return;
    const fit = (value, extent, size) => Math.max(EDGE, Math.min(value, extent - size - EDGE));
    panel.style.left = `${fit(position.left, document.documentElement.clientWidth, panel.offsetWidth)}px`;
    panel.style.top = `${fit(position.top, window.innerHeight, panel.offsetHeight)}px`;
    panel.style.right = 'auto'; panel.style.bottom = 'auto';
  }
  function persist() {
    try {
      if (position || size) localStorage.setItem(KEY, JSON.stringify({...position, ...size}));
      else localStorage.removeItem(KEY);
    } catch { return; }
  }
  function move(left, top) {
    position = { left, top }; place();
    const actual = panel.getBoundingClientRect();
    position = { left: actual.left, top: actual.top };
  }
  handle.onpointerdown = (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    const bounds = panel.getBoundingClientRect();
    drag = { id: event.pointerId, dx: event.clientX - bounds.left, dy: event.clientY - bounds.top };
    handle.setPointerCapture(event.pointerId);
  };
  handle.onpointermove = (event) => {
    if (drag?.id === event.pointerId) move(event.clientX - drag.dx, event.clientY - drag.dy);
  };
  handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = (event) => {
    if (drag?.id !== event.pointerId) return;
    drag = null; persist();
  };
  handle.onkeydown = (event) => {
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!direction) return;
    event.preventDefault();
    const bounds = panel.getBoundingClientRect();
    move(bounds.left + direction[0] * 24, bounds.top + direction[1] * 24); persist();
  };
  function resize(width, height, anchor) {
    position = {left: anchor.left, top: anchor.top};
    size = {width, height}; place();
  }
  grip.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    resizing = {bounds: panel.getBoundingClientRect(), x: event.clientX, y: event.clientY};
    grip.setPointerCapture(event.pointerId);
  };
  grip.onpointermove = event => {
    if (!resizing || !grip.hasPointerCapture(event.pointerId)) return;
    const {bounds, x, y} = resizing;
    resize(bounds.width + event.clientX - x, bounds.height + event.clientY - y, bounds);
  };
  grip.onlostpointercapture = () => { resizing = null; persist(); };
  grip.onkeydown = event => {
    const delta = {ArrowLeft: [-24, 0], ArrowRight: [24, 0], ArrowDown: [0, 24], ArrowUp: [0, -24]}[event.key];
    if (!delta) return;
    event.preventDefault(); const bounds = panel.getBoundingClientRect();
    resize(bounds.width + delta[0], bounds.height + delta[1], bounds); persist();
  };
  reset.onclick = () => {
    position = size = null; panel.classList.remove('sized');
    for (const property of ['left', 'top', 'right', 'bottom', 'width', 'height']) panel.style.removeProperty(property);
    persist();
  };
  new ResizeObserver(place).observe(panel);
  window.addEventListener('resize', place);
  return place;
}
