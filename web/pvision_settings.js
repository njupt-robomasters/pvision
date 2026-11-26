const groups = {
  speeds: { manual_m_s: '平移速度 (m/s)', manual_rad_s: '旋转速度 (rad/s)' },
  'auto-speeds': { travel_m_s: '平移速度 (m/s)', spin_rad_s: '旋转速度 (rad/s)', travel_m: '单侧行程 (m)' },
  'rig-speed': { rig_manual_rad_s: '转动速度 (rad/s)' },
  'shooter-quick': { bullet_speed_m_s: '上报弹速 (m/s)', fire_rate_hz: '拨弹频率 (发/s)' },
  'camera-fields': { camera_width_px: '输出宽度 (px)', camera_height_px: '输出高度 (px)', camera_hfov_deg: '水平视场角 (°)', source_hz: '采样帧率 (fps)' },
  'camera-noise-fields': { corner_noise_px: '角点噪声 σ (px，0 关闭)' },
  'camera-mount-fields': { camera_x_m: '光心前向偏移 (m)', camera_y_m: '光心左向偏移 (m)', camera_z_m: '光心上向偏移 (m)', camera_yaw_deg: '光轴偏航 (°，左正)', camera_pitch_deg: '光轴俯仰 (°，下正)', camera_roll_deg: '绕光轴滚转 (°)' },
  'rig-fields': { imu_sigma_rad: '姿态噪声 σ (rad，0 关闭)' },
  'shooter-fields': { muzzle_speed_m_s: '出膛速度均值 (m/s，0 随上报)', bullet_speed_sigma_m_s: '弹速散布 σ (m/s)', shot_spread_deg: '方向散布 σ (°)', muzzle_yaw_bias_deg: '枪管偏航偏差 (°，左正)', muzzle_pitch_bias_deg: '枪管俯仰偏差 (°，下正)' },
  'bullet-physics-fields': { bullet_mass_g: '弹丸质量 (g)', bullet_diameter_mm: '弹丸直径 (mm)', drag_coefficient: '阻力系数 Cd（0 不计）', air_density_kg_m3: '空气密度 (kg/m³)' },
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
  const result = {};
  for (const input of form.querySelectorAll('[name]')) {
    result[input.name] = input.type === 'checkbox' ? input.checked : Number(input.value);
  }
  return result;
}

export function setSettings(form, values) {
  for (const input of form.querySelectorAll('[name]')) {
    if (input.type === 'checkbox') input.checked = Boolean(values[input.name]);
    else input.value = values[input.name];
  }
  form.dispatchEvent(new Event('input'));
}

export function setupSettings({fields, defaults, current}) {
  for (const [group, labels] of Object.entries(groups)) {
    for (const [name, text] of Object.entries(labels)) {
      const [minimum, maximum] = fields[name];
      const quick = ['speeds', 'auto-speeds', 'rig-speed', 'shooter-quick'].includes(group);
      const label = document.createElement('label'); label.textContent = quick ? text : `${text} · 默认 ${defaults[name]}`;
      if (quick) label.title = `${text} · 默认 ${defaults[name]}`;
      const input = document.createElement('input');
      Object.assign(input, { name, type: 'number', value: current[name], step: ['camera_width_px', 'camera_height_px'].includes(name) ? '1' : 'any', required: true });
      if (minimum !== null) input.min = minimum;
      if (maximum !== null) input.max = maximum;
      if (quick && name !== 'travel_m') speedSteps(input);
      label.append(input);
      const host = document.getElementById(group);
      if (host) host.append(label);
    }
  }
  const canvas = document.getElementById('mount-plan');
  if (!canvas) return;
  const mountDiv = document.getElementById('mount-inner');
  const form = mountDiv ?? document.getElementById('settings');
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
    const color = document.getElementById('team-color').value === 'blue' ? '#246bc1' : '#b93940';
    ctx.fillStyle = color;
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
      ctx.fillStyle = color; ctx.fillRect(column - 10, row - 2, 20, 3);
      ctx.fillStyle = '#38564b'; ctx.fillText(`${Math.round(height * 1000)} mm`, column - 20, row - 8); ctx.fillText(title, column - 17, 151);
    }
  };
  form.addEventListener('input', draw);
  document.getElementById('team-color')?.addEventListener('input', draw);
  // 车体与安装已并入“相机安装与车体”分组，展开时重绘
  document.getElementById('camera-mount-settings')?.addEventListener('toggle', draw);
  document.getElementById('installation')?.addEventListener('toggle', draw);
  new ResizeObserver(draw).observe(canvas);
}
