export const rigChannels = [
  ['target-yaw', '目标偏航', 'target_rad', 0, '#1766a1'],
  ['desired-yaw', '期望偏航', 'aim_rad', 0, '#985113'],
  ['target-pitch', '目标俯仰', 'target_rad', 1, '#8240a0'],
  ['desired-pitch', '期望俯仰', 'aim_rad', 1, '#147460'],
].map(([key, label, field, axis, color]) => ({
  key, label, color, unit: '°', digits: 2, initial: true,
  read(frame) {
    const angle = frame?.rig?.[field]?.[axis];
    if (Number.isFinite(angle)) return angle * 180 / Math.PI;
  },
}));
