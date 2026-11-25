#ifndef WEB__SIM__CAMERA_AXIS_HPP
#define WEB__SIM__CAMERA_AXIS_HPP

#include <algorithm>

namespace sim
{
inline void advance_axis(
  double & angle, double & velocity, double target, double frequency, double damping,
  double max_acceleration, double dt)
{
  const double acceleration =
    frequency * frequency * (target - angle) - 2.0 * damping * frequency * velocity;
  velocity += std::clamp(acceleration, -max_acceleration, max_acceleration) * dt;
  angle += velocity * dt;
}
}  // namespace sim

#endif
