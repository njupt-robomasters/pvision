#include "web/sim/camera_axis.hpp"

// 两轴虚拟云台：各轴二阶响应（固有频率 Hz、阻尼比），角加速度共用上限 rad/s²，内部 1 ms 步长
extern "C" void rig_step(
  double * state, double yaw, double pitch, double limit, double duration, double yaw_hz,
  double yaw_damping, double pitch_hz, double pitch_damping)
{
  constexpr double MAX_DT = 0.001;
  constexpr double TAU = 6.283185307179586;
  while (duration > 0.0) {
    const double dt = std::min(duration, MAX_DT);
    sim::advance_axis(state[0], state[2], yaw, TAU * yaw_hz, yaw_damping, limit, dt);
    sim::advance_axis(state[1], state[3], pitch, TAU * pitch_hz, pitch_damping, limit, dt);
    duration -= dt;
  }
}
