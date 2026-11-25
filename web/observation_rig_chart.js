function feedback(rig, axis) {
  const angle = rig?.pose_rad?.[axis] ?? rig?.imu_angles_rad?.[axis];
  if (Number.isFinite(angle)) return angle;
  if (!rig?.imu) return;
  const [scalar, roll, pitch, yaw] = rig.imu.q_wxyz;
  return axis === 0 ? Math.atan2(2 * (scalar * yaw + roll * pitch), 1 - 2 * (pitch ** 2 + yaw ** 2))
    : Math.asin(Math.max(-1, Math.min(1, 2 * (scalar * pitch - yaw * roll))));
}

export function rigChannels(axis) {
  return [['setpoint', '设定值', '#985113', rig => rig?.setpoint_rad?.[axis]],
    ['feedback', '实际反馈', '#1766a1', rig => feedback(rig, axis)]].map(([key, label, color, read]) => ({
    key, label, color, unit: '°', digits: 2, initial: true, missing: '无数据',
    read(frame) { const angle = read(frame?.rig); if (Number.isFinite(angle)) return angle * 180 / Math.PI; },
  }));
}
