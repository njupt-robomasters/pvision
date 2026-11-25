import { request, post } from './workbench.js';

const endpoint = 'profile/aim';
// [分组 id, 标题, 车端出处, 字段：[名称, 标签, 单位, 说明]]
const groups = [
  ['tracker', '跟踪器', 'Tracker · tracker.cpp:21', [
    ['min_detect_count', '确认帧数', '帧', '连续识别到同一目标多少帧后从 detecting 进入 tracking'],
    ['max_temp_lost_count', '暂失保留', '帧', 'tracking 中丢失后继续预测的帧数，超过后回到 lost'],
    ['outpost_max_temp_lost_count', '前哨站暂失保留', '帧', '目标为前哨站时的暂失保留帧数'],
  ]],
  ['select', '选板', 'Aimer · aimer.cpp:226', [
    ['min_spin_speed', '小陀螺判定', 'rad/s', '|ω| 不超过此值按平动选板（偏角 60° 内锁定），超过按来板/离板角选板'],
    ['comming_angle', '来板角', '°', '小陀螺时，装甲板偏离「车心—云台」连线不超过此角才可选'],
    ['leaving_angle', '离板角', '°', '沿转向越过连线此角度后放弃当前板，转打下一块'],
  ]],
  ['offset', '瞄准补偿', 'Aimer · aimer.cpp:45', [
    ['yaw_offset', '偏航补偿', '°', '加到指令偏航，左正'],
    ['pitch_offset_near_m', '近点距离', 'm', '俯仰补偿按水平距离在近、远两点间线性插值，范围外取端点'],
    ['pitch_offset_near_deg', '近点俯仰补偿', '°', '正值抬高枪口；近远两点相同时保存为标量'],
    ['pitch_offset_far_m', '远点距离', 'm', '须大于近点距离'],
    ['pitch_offset_far_deg', '远点俯仰补偿', '°', '正值抬高枪口'],
  ]],
  ['delay', '延迟补偿', 'Aimer · aimer.cpp:105', [
    ['apparent_speed_threshold', '高速判定', 'rad/s', '视在角速度 = 车心平移方位角速度 + |自旋|，超过即用高速延迟'],
    ['high_speed_delay_time', '高速延迟', 's', '目标预测外推的额外时间（另含固定 5 ms 处理耗时与弹丸飞行时间）'],
    ['low_speed_delay_time', '低速延迟', 's', '视在角速度不超过阈值时的外推时间'],
  ]],
  ['shooter', '开火判定', 'Shooter · shooter.cpp:19', [
    ['auto_fire', '自瞄控制开火', '', '关闭后 Shooter 永不发出开火指令'],
    ['first_tolerance', '近距离容差', '°', '目标水平距离不超过分界时的容差'],
    ['second_tolerance', '远距离容差', '°', '目标水平距离超过分界时的容差'],
    ['judge_distance', '远近分界', 'm', '按 EKF 车心水平距离选择容差'],
    ['bullet_speed_default', '备用弹速', 'm/s', '下位机上报弹速 ≤ 0 时使用（sentry_minipc.cpp:92）'],
  ]],
  ['rig', '虚拟云台', '仅仿真 · web/sim/rig_step.cpp', [
    ['rig_delay_s', '指令延迟', 's', '自瞄指令进入云台模型前的纯延迟'],
    ['rig_accel_rad_s2', '最大角加速度', 'rad/s²', '两轴共用'],
    ['rig_yaw_hz', '偏航固有频率', 'Hz', '二阶响应；对匀速目标的稳态滞后约 2ζ / (2πf) 秒'],
    ['rig_yaw_damping', '偏航阻尼比', '', ''],
    ['rig_pitch_hz', '俯仰固有频率', 'Hz', ''],
    ['rig_pitch_damping', '俯仰阻尼比', '', ''],
  ]],
];

export function setupAimProfile(form) {
  const find = id => form.querySelector(`#${id}`);
  const status = find('aim-profile-status');
  const buttons = ['aim-apply', 'aim-save', 'aim-reload', 'aim-import'].map(find);
  const inputs = new Map(), summaries = [];
  let busy = false, applied = {}, loaded = false;

  const read = input => input.type === 'checkbox' ? input.checked : input.valueAsNumber;
  const write = (values) => { for (const [name, input] of inputs) input[input.type === 'checkbox' ? 'checked' : 'value'] = values[name]; markDirty(); };
  function markDirty() {
    for (const [summary, names, title] of summaries) {
      const dirty = names.filter(name => read(inputs.get(name)) !== applied[name]);
      for (const name of names) inputs.get(name).closest('label').classList.toggle('dirty', dirty.includes(name));
      summary.dataset.dirty = dirty.length ? `${dirty.length} 项待应用` : '';
      summary.title = title;
    }
  }
  function build(fields) {
    const container = find('aim-groups');
    for (const [id, title, origin, items] of groups) {
      const details = document.createElement('details');
      details.id = `aim-${id}`; details.open = id !== 'rig';
      const summary = document.createElement('summary');
      summary.innerHTML = `<span>${title}</span><small>${origin}</small>`;
      const box = document.createElement('div'); box.className = 'fields';
      for (const [name, text, unit, hint] of items) {
        const [minimum, maximum, kind] = fields[name];
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.name = name;
        if (kind === 'bool') {
          input.type = 'checkbox'; label.className = 'check-field';
          label.append(input, ` ${text}`);
        } else {
          Object.assign(input, {type: 'number', min: minimum, max: maximum, step: kind === 'int' ? '1' : 'any', required: true});
          label.append(`${text}${unit ? ` (${unit})` : ''}`, input);
        }
        if (name === 'yaw_offset') label.classList.add('wide');
        label.title = `${name}${hint ? ' · ' + hint : ''}`;
        inputs.set(name, input); box.append(label);
      }
      details.append(summary, box); container.append(details);
      summaries.push([summary, items.map(item => item[0]), origin]);
    }
  }
  function refreshControls() {
    for (const button of buttons) button.disabled = busy || !loaded;
    for (const input of inputs.values()) input.disabled = busy;
  }
  async function loadProfile() {
    busy = true; refreshControls();
    try {
      const data = await request(endpoint);
      build(data.fields);
      find('aim-file-name').textContent = `参数文件 ${data.path}`;
      applied = data.current; write(applied); loaded = true;
      status.textContent = '';
    } catch (error) { status.textContent = `参数读取失败：${error.message}`; }
    finally { busy = false; refreshControls(); }
  }
  async function edit(action) {
    if (busy || !loaded || form.hidden) return;
    const payload = {action};
    if (action === 'apply') {
      const invalid = [...inputs.values()].find(input => !input.validity.valid);
      if (invalid) {
        invalid.closest('details').open = true;
        status.textContent = `${invalid.closest('label').textContent.trim()}：请输入 ${invalid.min} 至 ${invalid.max} 的${invalid.step === '1' ? '整数' : '数值'}`;
        invalid.reportValidity(); return;
      }
      payload.values = Object.fromEntries([...inputs].map(([name, input]) => [name, read(input)]));
    }
    busy = true; refreshControls();
    try {
      const data = await post(endpoint, payload);
      if (data.draft) {
        write(data.draft);
        status.textContent = `${action === 'import' ? '已导入车端 sentry.yaml 的自瞄参数' : '已重新读取参数文件'} · 标黄字段待应用`;
      } else if (data.current) {
        applied = data.current; write(applied);
        status.textContent = '已应用到仿真火控';
      } else status.textContent = '已把当前应用值写入参数文件';
    } catch (error) {
      status.textContent = `操作失败：${error.message}`;
    } finally { busy = false; refreshControls(); }
  }
  form.oninput = event => { if (event.target.name) { markDirty(); status.textContent = '草稿待应用'; } };
  form.onsubmit = event => { event.preventDefault(); edit('apply'); };
  find('aim-save').onclick = () => edit('save');
  find('aim-reload').onclick = () => edit('reload');
  find('aim-import').onclick = () => edit('import');
  return show => {
    const wasHidden = form.hidden;
    form.hidden = !show;
    if (show && wasHidden && !loaded && !busy) loadProfile();
  };
}
