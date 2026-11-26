function feedback(rig, axis) {
  const angle = rig?.pose_rad?.[axis] ?? rig?.imu_angles_rad?.[axis];
  if (Number.isFinite(angle)) return angle;
  if (!rig?.imu) return;
  const [scalar, roll, pitch, yaw] = rig.imu.q_wxyz;
  return axis === 0 ? Math.atan2(2 * (scalar * yaw + roll * pitch), 1 - 2 * (pitch ** 2 + yaw ** 2))
    : Math.asin(Math.max(-1, Math.min(1, 2 * (scalar * pitch - yaw * roll))));
}

// 两条互斥通道：偏航追踪、俯仰追踪，每条画「反馈 + 设定」两条线，默认偏航
export const rigChannels = [['yaw', '偏航', '#985113', '#1766a1'], ['pitch', '俯仰', '#8240a0', '#13755b']]
  .flatMap(([axis, name, targetColor, feedbackColor], index) => [
    ['feedback', '反馈', feedbackColor, rig => feedback(rig, index)],
    ['setpoint', '设定', targetColor, rig => rig?.setpoint_rad?.[index]],
  ].map(([channel, label, color, read]) => ({
    key: `${axis}_${channel}`, label: `${name}${label}`, group: axis,
    groupLabel: `${name}追踪`, color, dash: channel === 'setpoint' ? [5, 3] : [],
    unit: '°', digits: 2, initial: axis === 'yaw', missing: '无数据',
    read(frame) { const angle = read(frame?.rig); if (Number.isFinite(angle)) return angle * 180 / Math.PI; },
  })));
