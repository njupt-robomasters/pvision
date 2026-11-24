import { drawArena, drawCamera, drawModel } from "./observation_scene.js";
import { chartIndex, drawChart } from "./observation_chart.js";
import { createDrive } from "./observation_drive.js";

const get = (id) => document.getElementById(id);
const form = get("settings");
const view = { azimuth: .85, elevation: .62, zoom: 1 };
const names = { travel_m: "自动横移摆幅 (m)", spin_deg_s: "自动自旋速度 (°/s)", noise_m: "观测噪声 (m)", dropout_s: "丢失时长 (s)" };
const metricUnits = { position_error: "m", heading_error: "°", speed: "m/s", spin: "°/s", detections: "块" };
let state;
let frames = [];
let selected = null;
let telemetry;
let defaults;
let ready = false;
let busy = false;
let lastCommand = "0,0,0";
let lastDrive = 0;
let pointer;
let polling;

const sourceIsSim = () => get("source").value === "sim";
const canDrive = () => sourceIsSim() && !document.hidden && state?.running && state.mode === "manual" && selected === null && !busy;
const turnButtons = [...document.querySelectorAll("[data-turn]")];
const drive = createDrive(get("pad"), get("knob"), turnButtons, canDrive);

async function request(path, options) {
  const response = await fetch(`/api/observation/${path}`, { ...options, signal: AbortSignal.timeout(3000) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function post(path, data) {
  return request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
}

function displayModel(model, status) {
  get("model-state").textContent = status;
  get("model-data").textContent = model
    ? `中心 ${model.slice(0, 3).map((value) => value.toFixed(2)).join(" / ")} m · 朝向 ${model[3].toFixed(1)}° · 半径 ${model[4].toFixed(2)} / ${(model[4] + model[5]).toFixed(2)} m`
    : "—";
  drawModel(get("model"), model);
}

function simFrame() {
  if (!frames.length) return null;
  return selected === null ? frames.at(-1) : frames[selected - frames[0].id];
}

function displayArena() {
  const sample = sourceIsSim() ? simFrame() : telemetry?.status === "live" ? telemetry : {};
  if (sample) drawArena(get("arena"), sample, view, sourceIsSim() ? state.camera : null, state?.arena);
}

function display() {
  if (!sourceIsSim()) {
    const sample = telemetry?.status === "live" ? telemetry : {};
    const statuses = { disabled: "服务启动时未启用 UDP 遥测", waiting: "正在等待 UDP 遥测", stale: "超过 1 s 未收到遥测", live: "正在接收 UDP 遥测" };
    get("status").textContent = statuses[telemetry?.status] ?? "正在连接遥测";
    get("detections").textContent = sample.armor_num == null ? "—" : `${sample.armor_num} 块装甲板`;
    get("telemetry").textContent = [sample.state,
      sample.armor && `装甲板 ${sample.armor.map((value) => value.toFixed(2)).join(" / ")} m`,
      sample.spin_rpm != null && `自旋 ${sample.spin_rpm.toFixed(1)} rpm`,
    ].filter(Boolean).join(" · ") || get("status").textContent;
    displayArena();
    displayModel(sample.model, sample.model ? "遥测状态" : "等待完整状态");
    return;
  }
  const sample = simFrame();
  if (!sample) return;
  get("status").textContent = state.error || (selected !== null
    ? `回看中 · ${state.running ? "仿真仍在运行" : "仿真已暂停"}`
    : state.running ? `实时仿真 · ${state.fps} Hz` : "已暂停 · 可开始仿真或拖动时间轴");
  get("detections").textContent = `${sample.detections.length} 块装甲板 · 合成标注`;
  drawCamera(get("camera"), state.camera, sample, state.arena);
  displayArena();
  displayModel(sample.model, sample.updated ? "有观测更新" : "观测缺失 · 仅预测");
  const metric = get("metric").value;
  drawChart(get("chart"), frames, sample, metric);
  get("metric-value").textContent = Number.isFinite(sample.metrics[metric]) ? `${sample.metrics[metric].toFixed(3)} ${metricUnits[metric]} · ${sample.time.toFixed(2)} s` : "当前时刻无样本";
  get("motion").textContent = `${sample.metrics.speed.toFixed(2)} m/s · ${sample.metrics.spin.toFixed(1)} °/s`;
  get("timeline").min = frames[0].id;
  get("timeline").max = frames.at(-1).id;
  get("timeline").value = sample.id;
  get("time").textContent = `${sample.time.toFixed(2)} / ${frames.at(-1).time.toFixed(2)} s`;
  get("return-live").disabled = selected === null || busy;
  get("timeline").disabled = busy || frames.length < 2;
  get("start").textContent = state.running ? "暂停仿真" : "开始仿真";
  get("manual").hidden = state.mode !== "manual";
  get("automatic").hidden = state.mode !== "auto";
  get("mode").value = state.mode;
  get("translate").checked = state.translate;
  get("rotate").checked = state.rotate;
  get("pad").setAttribute("aria-disabled", String(!canDrive()));
  for (const button of turnButtons) button.disabled = !canDrive();
}

async function sync() {
  const epoch = state?.epoch ?? -1;
  const since = frames.at(-1)?.id ?? -1;
  const next = await request(`session?epoch=${epoch}&since=${since}`);
  if (state?.epoch !== next.epoch) { frames = []; selected = null; }
  frames.push(...next.frames);
  const limit = next.history_s * next.fps + 1;
  if (frames.length > limit) frames.splice(0, frames.length - limit);
  if (selected !== null) selected = Math.max(selected, frames[0].id);
  state = next;
}

async function poll() {
  try {
    if (!busy && sourceIsSim()) {
      const axes = canDrive() ? drive.axes() : [0, 0, 0];
      const key = axes.join(",");
      if (key !== lastCommand || (key !== "0,0,0" && performance.now() - lastDrive >= 100)) {
        await post("session", { action: "drive", axes });
        lastCommand = key;
        lastDrive = performance.now();
      }
      if (!busy) await sync();
    } else if (!busy) {
      const sample = await request("telemetry");
      if (!sourceIsSim()) telemetry = sample;
    }
    if (!busy) display();
  } catch (error) {
    drive.clear();
    get("status").textContent = `连接异常（${error.message}）`;
  }
}

async function refresh() {
  polling = poll();
  await polling;
  setTimeout(refresh, sourceIsSim() ? 40 : 200);
}

function setBusy(value) {
  busy = value;
  for (const id of ["start", "reset", "mode", "translate", "rotate", "apply", "save", "defaults", "source"]) get(id).disabled = busy || !ready;
  get("timeline").disabled = value || frames.length < 2;
  get("return-live").disabled = value || selected === null;
  for (const button of turnButtons) button.disabled = !canDrive();
}

async function change(action, options = {}) {
  if (busy || !ready) return;
  drive.clear();
  setBusy(true);
  let failure;
  try {
    await polling;
    const result = await post("session", { action, ...options });
    if (action === "reset") {
      state = { ...state, epoch: result.epoch };
      frames = [];
      selected = null;
    }
    if (action === "start") selected = null;
    await sync();
  } catch (error) {
    failure = error;
  } finally {
    setBusy(false);
    display();
    if (failure) get("status").textContent = `操作失败（${failure.message}）`;
  }
}

get("source").onchange = () => {
  drive.clear();
  const sim = sourceIsSim();
  for (const id of ["camera", "driver", "controls", "transport", "diagnostics"]) get(id).hidden = !sim;
  for (const id of ["camera-empty", "live-data"]) get(id).hidden = sim;
  telemetry = null;
  display();
};
get("start").onclick = () => change(state.running ? "pause" : "start");
get("reset").onclick = () => change("reset");
get("return-live").onclick = () => { selected = null; display(); };
function seek(id) {
  drive.clear();
  selected = id;
  display();
}
get("timeline").oninput = (event) => seek(Number(event.target.value));
get("chart").onclick = (event) => {
  if (frames.length > 1 && !busy) seek(frames[chartIndex(event.currentTarget, event.clientX, frames.length)].id);
};
get("metric").onchange = display;
const changeMode = () => change("mode", { mode: get("mode").value, translate: get("translate").checked, rotate: get("rotate").checked });
for (const id of ["mode", "translate", "rotate"]) get(id).onchange = changeMode;

const arena = get("arena");
arena.onpointerdown = (event) => {
  if (!event.isPrimary || event.button !== 0) return;
  arena.setPointerCapture(event.pointerId);
  pointer = [event.clientX, event.clientY];
};
arena.onpointermove = (event) => {
  if (!pointer || !arena.hasPointerCapture(event.pointerId)) return;
  view.azimuth += (event.clientX - pointer[0]) * .012;
  view.elevation = Math.max(.16, Math.min(1.38, view.elevation + (event.clientY - pointer[1]) * .01));
  pointer = [event.clientX, event.clientY];
  displayArena();
};
arena.onpointerup = arena.onpointercancel = arena.onlostpointercapture = () => { pointer = null; };
arena.addEventListener("wheel", (event) => {
  event.preventDefault();
  view.zoom = Math.max(.6, Math.min(2.4, view.zoom * Math.exp(-event.deltaY * .001)));
  displayArena();
}, { passive: false });
get("orbit-left").onclick = () => { view.azimuth -= .25; displayArena(); };
get("orbit-right").onclick = () => { view.azimuth += .25; displayArena(); };
get("orbit-reset").onclick = () => { Object.assign(view, { azimuth: .85, elevation: .62, zoom: 1 }); displayArena(); };
const observer = new ResizeObserver(display);
for (const id of ["camera", "arena", "model", "chart"]) observer.observe(get(id));

async function apply(save) {
  if (!form.reportValidity() || busy) return;
  const values = Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, Number(value)]));
  setBusy(true);
  try {
    await post("session", { action: "settings", values });
    get("saved").textContent = "已应用 · 未保存";
    if (save) {
      await post("settings", values);
      get("saved").textContent = "已保存";
    }
  } catch (error) {
    get("saved").textContent = `失败：${error.message}`;
  } finally {
    setBusy(false);
  }
}

form.onsubmit = (event) => { event.preventDefault(); apply(false); };
form.oninput = () => { get("saved").textContent = "参数待应用"; };
get("save").onclick = () => apply(true);
get("defaults").onclick = () => {
  for (const [name, value] of Object.entries(defaults)) form.elements[name].value = value;
  get("saved").textContent = "默认值待应用";
};

try {
  const settings = await request("settings");
  defaults = settings.defaults;
  for (const [name, [min, max]] of Object.entries(settings.fields)) {
    const label = document.createElement("label");
    label.textContent = names[name];
    const input = document.createElement("input");
    Object.assign(input, { name, type: "number", min, max, value: settings.values[name], step: "any", required: true });
    label.append(input);
    get("fields").append(label);
  }
  get("saved").textContent = settings.saved ? "已读取保存配置" : "默认配置";
  await sync();
  ready = true;
  setBusy(false);
  display();
  refresh();
} catch (error) {
  get("status").textContent = `无法启动（${error.message}）`;
}
