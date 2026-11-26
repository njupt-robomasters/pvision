export const vehicleKeys = { KeyW: [0, 1], KeyS: [0, -1], KeyA: [1, 1], KeyD: [1, -1], KeyQ: [2, 1], KeyE: [2, -1] };
export const cameraKeys = { ArrowUp: [0, 1], ArrowDown: [0, -1], ArrowLeft: [1, 1], ArrowRight: [1, -1] };

export function createDrive(pad, bindings, canDrive, turns = []) {
  const knob = pad.querySelector('i');
  pad.tabIndex = 0;
  const keys = new Set();
  const pressed = new Map();
  let pointer = null;
  let stick = [0, 0];

  function axes() {
    const values = [...stick, 0];
    for (const key of keys) {
      const [index, value] = bindings[key];
      if (pointer === null || index === 2) values[index] += value;
    }
    for (const value of pressed.values()) values[2] += value;
    return values.map((value) => Math.max(-1, Math.min(1, value)));
  }

  function paint() {
    const [forward, left] = axes();
    knob.style.top = `${50 - 35 * forward}%`;
    knob.style.left = `${50 - 35 * left}%`;
  }

  function clear() {
    keys.clear();
    pressed.clear();
    pointer = null;
    stick = [0, 0];
    paint();
  }

  function drag(event) {
    if (pointer !== event.pointerId) return;
    const rect = pad.getBoundingClientRect();
    const forward = (0.5 - (event.clientY - rect.top) / rect.height) / 0.35;
    const left = (0.5 - (event.clientX - rect.left) / rect.width) / 0.35;
    const limit = Math.max(1, Math.hypot(forward, left));
    stick = [forward / limit, left / limit];
    paint();
  }

  pad.onpointerdown = (event) => {
    if (!canDrive() || event.button !== 0 || pointer !== null) return;
    event.preventDefault();
    pad.focus({preventScroll: true});
    pointer = event.pointerId;
    pad.setPointerCapture(pointer);
    drag(event);
  };
  pad.onpointermove = drag;
  pad.onpointerup = pad.onpointercancel = pad.onlostpointercapture = (event) => {
    if (pointer !== event.pointerId) return;
    pointer = null;
    stick = [0, 0];
    paint();
  };
  for (const button of turns) {
    button.onpointerdown = (event) => {
      if (!canDrive() || event.button !== 0) return;
      button.setPointerCapture(event.pointerId);
      pressed.set(event.pointerId, Number(button.dataset.turn));
    };
    button.onpointerup = button.onpointercancel = button.onlostpointercapture = (event) => pressed.delete(event.pointerId);
  }
  addEventListener("keydown", (event) => {
    if (event.defaultPrevented || !Object.hasOwn(bindings, event.code) || !canDrive() || event.ctrlKey || event.metaKey || event.altKey ||
        event.target.closest?.("input, select, textarea, [contenteditable], [role=tab]")) return;
    event.preventDefault();
    if (!event.repeat) keys.add(event.code);
    paint();
  });
  addEventListener("keyup", (event) => { if (keys.delete(event.code)) paint(); });
  addEventListener("blur", clear);
  document.addEventListener("visibilitychange", () => { if (document.hidden) clear(); });
  return { axes, clear };
}
