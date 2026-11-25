// 开火诊断：Shooter 的判定量（当前云台偏航与上一帧指令之差、按距离选的容差）、
// Aimer 的延迟补偿依据（视在角速度与阈值）以及仿真弹丸的结果
const aim = frame => frame?.aim;
const flag = value => value == null ? undefined : Number(value);

export const fireChannels = [
  ['yaw_error', '瞄准误差', '°', '#b4532a', frame => aim(frame)?.yaw_error_deg, true],
  ['tolerance', '开火容差', '°', '#7b8c84', frame => aim(frame)?.tolerance_deg, true, [5, 3]],
  ['shoot', '开火指令', '开关', '#ae4051', frame => flag(aim(frame)?.shoot), true],
  ['omega', '视在角速度', 'rad/s', '#1766a1', frame => aim(frame)?.omega_apparent_rad_s, false],
  ['threshold', '高速阈值', 'rad/s', '#7b8c84', frame => aim(frame)?.threshold_rad_s, false, [5, 3]],
  ['delay', '延迟补偿', 's', '#8240a0', frame => aim(frame)?.delay_s, false],
  ['miss', '脱靶距离', 'm', '#985113', frame => frame?.shots?.misses.length ? Math.min(...frame.shots.misses) : undefined, true],
  ['hit', '命中', '发', '#13755b', frame => frame?.shots?.hits.length || undefined, true],
].map(([key, label, unit, color, read, initial, dash = []]) => ({key, label, unit, color, read, initial, dash,
  digits: unit === '开关' || unit === '发' ? 0 : unit === 's' ? 3 : 2, missing: '—'}));
