const KEY = 'potential.observation.panel.v1';
const EDGE = 8;

export function movablePanel(panel, handle, reset) {
  let position = null, drag = null;
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    if (Number.isFinite(saved?.left) && Number.isFinite(saved?.top)) position = saved;
  } catch { position = null; }

  function place() {
    if (panel.hidden || !position) return;
    const fit = (value, extent, size) => Math.max(EDGE, Math.min(value, extent - size - EDGE));
    panel.style.left = `${fit(position.left, document.documentElement.clientWidth, panel.offsetWidth)}px`;
    panel.style.top = `${fit(position.top, window.innerHeight, panel.offsetHeight)}px`;
    panel.style.right = 'auto'; panel.style.bottom = 'auto';
  }
  function persist() {
    try {
      if (position) localStorage.setItem(KEY, JSON.stringify(position));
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
  reset.onclick = () => {
    position = null;
    for (const property of ['left', 'top', 'right', 'bottom']) panel.style.removeProperty(property);
    persist();
  };
  new ResizeObserver(place).observe(panel);
  window.addEventListener('resize', place);
  return place;
}
