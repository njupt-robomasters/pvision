#include "web/sim/camera_axis.hpp"

extern "C" void rig_step(double * state, double yaw, double pitch, double limit, double duration)
{
  constexpr double MAX_DT = 0.001;
  constexpr double TAU = 6.283185307179586;
  while (duration > 0.0) {
    const double dt = std::min(duration, MAX_DT);
    sim::advance_axis(state[0], state[2], yaw, TAU * 1.2, 0.55, limit, dt);
    sim::advance_axis(state[1], state[3], pitch, TAU * 0.8, 0.8, limit, dt);
    duration -= dt;
  }
}
