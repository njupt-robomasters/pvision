const EDGE = 8;

// 浮窗拖动：位置只在本次页面内有效，刷新回到 CSS 默认位置（浏览器无状态）
export function movablePanel(panel, handle) {
  let position = null, drag = null;

  function place() {
    if (!panel.classList.contains('floating') || !position) return;
    const width = panel.offsetWidth;
    const fit = (value, extent, size) => Math.max(EDGE, Math.min(value, extent - size - EDGE));
    panel.style.left = `${fit(position.left, window.innerWidth, width)}px`;
    panel.style.top = `${fit(position.top, window.innerHeight, panel.offsetHeight)}px`;
    panel.style.right = 'auto'; panel.style.bottom = 'auto';
  }
  function move(left, top) {
    position = {left, top}; place();
    const actual = panel.getBoundingClientRect();
    position = {left: actual.left, top: actual.top};
  }
  handle.onpointerdown = (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    const bounds = panel.getBoundingClientRect();
    drag = {id: event.pointerId, dx: event.clientX - bounds.left, dy: event.clientY - bounds.top};
    handle.setPointerCapture(event.pointerId);
  };
  handle.onpointermove = (event) => {
    if (drag?.id === event.pointerId) move(event.clientX - drag.dx, event.clientY - drag.dy);
  };
  handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = (event) => {
    if (drag?.id !== event.pointerId) return;
    drag = null;
  };
  handle.onkeydown = (event) => {
    const direction = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[event.key];
    if (!direction) return;
    event.preventDefault();
    const bounds = panel.getBoundingClientRect();
    move(bounds.left + direction[0] * 24, bounds.top + direction[1] * 24);
  };
  new ResizeObserver(place).observe(panel);
  window.addEventListener('resize', place);
  return place;
}
