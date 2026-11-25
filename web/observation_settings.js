const groups = {
  speeds: { manual_m_s: '最大平移速度 (m/s)', manual_rad_s: '最大车体角速度 (rad/s)', manual_turn_rad_s: 'Q/E 请求转速 (rad/s)' },
  'auto-speeds': { travel_m_s: '往复速度 (m/s)', travel_m: '单侧行程 (m)', spin_rad_s: '自动自旋 (rad/s)' },
  'source-fields': { source_hz: '数据频率 (Hz)', corner_noise_px: '检测角点噪声 σ (px)' },
  'camera-fields': { camera_width_px: '输出宽度 (px)', camera_height_px: '输出高度 (px)', camera_hfov_deg: '水平视场角 (°)' },
  'rig-fields': { rig_manual_deg_s: '键盘转速 (°/s)', rig_accel_rad_s2: '最大角加速度 (rad/s²)', rig_delay_s: '响应延迟 (s)', imu_sigma_rad: '输出姿态噪声 σ (rad)' },
  'mount-fields': { body_length_m: '车体总长 (m)', body_width_m: '车体总宽 (m)', radius_x_m: '前后板半径 (m)', radius_y_m: '左右板半径 (m)', offset_y_m: '前后板向左偏移 (m)', offset_x_m: '左右板向前偏移 (m)', edge_x_m: '前后板下边缘高度 (m)', edge_y_m: '左右板下边缘高度 (m)' },
};

function speedSteps(input) {
  function adjust(direction) {
    const value = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : 0;
    const incremented = Number((value + direction * .1).toFixed(10));
    input.value = input.min === '' ? incremented : Math.max(Number(input.min), incremented);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  input.onkeydown = (event) => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault(); adjust(event.key === 'ArrowUp' ? 1 : -1);
  };
  input.addEventListener('wheel', (event) => {
    if (!event.deltaY || event.ctrlKey) return;
    event.preventDefault(); adjust(event.deltaY < 0 ? 1 : -1);
  }, { passive: false });
}

export function readSettings(form) {
  return {...Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, form.elements[name].type === 'number' ? Number(value) : value])), imu_noise_enabled: form.elements.imu_noise_enabled.checked};
}

export function setSettings(form, values) {
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === 'boolean') form.elements[name].checked = value;
    else form.elements[name].value = value;
  }
  form.dispatchEvent(new Event('input'));
  for (const input of document.querySelectorAll('[data-mirror]')) input.value = form.elements[input.dataset.mirror].value;
}

export function setupSettings(form, {fields, defaults}, current) {
  form.elements.team_color.value = current.team_color;
  form.elements.imu_noise_enabled.checked = current.imu_noise_enabled;
  for (const [group, labels] of Object.entries(groups)) {
    for (const [name, text] of Object.entries(labels)) {
      const [minimum, maximum] = fields[name];
      const label = document.createElement('label'); label.textContent = `${text} · 默认 ${defaults[name]}`;
      const input = document.createElement('input');
      Object.assign(input, { name, type: 'number', value: current[name], step: name === 'source_hz' || name.endsWith('_px') && group === 'camera-fields' ? '1' : 'any', required: true });
      if (minimum !== null) input.min = minimum;
      if (maximum !== null) input.max = maximum;
      if (['speeds', 'auto-speeds'].includes(group) && name !== 'travel_m') speedSteps(input);
      label.append(input); document.getElementById(group).append(label);
      if (group === 'speeds') {
        const twin = label.cloneNode(true), mirror = twin.querySelector('input');
        mirror.removeAttribute('name'); mirror.dataset.mirror = name;
        speedSteps(mirror);
        input.addEventListener('input', () => { mirror.value = input.value; });
        mirror.addEventListener('input', () => { input.value = mirror.value; input.dispatchEvent(new Event('input', {bubbles: true})); });
        document.getElementById('quick-fields').append(twin);
      }
    }
  }
  const canvas = document.getElementById('mount-plan');
  if (!canvas) return;
  const draw = () => {
    if (!canvas.clientWidth) return;
    const values = readSettings(form);
    const ctx = canvas.getContext('2d');
    const scale = 162;
    const x = 112, y = 82;
    const length = values.body_length_m * scale, width = values.body_width_m * scale;
    ctx.fillStyle = '#eaf1ec'; ctx.fillRect(0, 0, 360, 170);
    ctx.fillStyle = '#c6d7cf'; ctx.strokeStyle = '#4d6a5e';
    ctx.fillRect(x - width / 2, y - length / 2, width, length);
    ctx.strokeRect(x - width / 2, y - length / 2, width, length);
    ctx.beginPath(); ctx.moveTo(x - 7, y); ctx.lineTo(x + 7, y); ctx.moveTo(x, y - 7); ctx.lineTo(x, y + 7); ctx.stroke();
    ctx.fillStyle = values.team_color === 'blue' ? '#246bc1' : '#b93940';
    for (const sign of [-1, 1]) {
      ctx.fillRect(x - values.offset_y_m * scale - 9, y + sign * values.radius_x_m * scale - 2, 18, 4);
      ctx.fillRect(x + sign * values.radius_y_m * scale - 2, y - values.offset_x_m * scale - 9, 4, 18);
    }
    ctx.font = '12px sans-serif'; ctx.fillStyle = '#38564b'; ctx.fillText('↑ 前 X', 8, 22); ctx.fillText('← 左 Y', 8, 40);
    ctx.fillText('俯视 · 模块中心', 65, 161);
    ctx.fillText('下边缘离地高度', 225, 28);
    const ground = 131;
    ctx.strokeStyle = '#789085'; ctx.beginPath(); ctx.moveTo(212, ground); ctx.lineTo(343, ground); ctx.stroke();
    for (const [column, height, title] of [[241, values.edge_x_m, '前后板'], [305, values.edge_y_m, '左右板']]) {
      const row = ground - scale * height;
      ctx.fillStyle = '#c6d7cf'; ctx.fillRect(column - 2, row, 4, ground - row);
      ctx.fillStyle = values.team_color === 'blue' ? '#246bc1' : '#b93940'; ctx.fillRect(column - 10, row - 2, 20, 3);
      ctx.fillStyle = '#38564b'; ctx.fillText(`${Math.round(height * 1000)} mm`, column - 20, row - 8); ctx.fillText(title, column - 17, 151);
    }
  };
  form.addEventListener('input', draw);
  document.getElementById('installation').addEventListener('toggle', draw);
  new ResizeObserver(draw).observe(canvas);
}
