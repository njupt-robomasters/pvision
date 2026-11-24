#include <cmath>
#include <iomanip>
#include <iostream>

#include "tools/math_tools.hpp"

constexpr double DT = 0.001;
constexpr double RAD_PER_DEG = M_PI / 180.0;
constexpr int STEP_START = 500;
constexpr int END_STEP = 5000;
constexpr int SAMPLE_INTERVAL = 20;

struct Axis
{
  double step_rad;
  double natural_frequency;
  double damping_ratio;
  double angle = 0.0;
  double velocity = 0.0;

  void advance(double reference)
  {
    double acceleration = natural_frequency * natural_frequency * (reference - angle) -
                          2.0 * damping_ratio * natural_frequency * velocity;
    velocity += acceleration * DT;
    angle += velocity * DT;
  }
};

Axis read_axis(char ** values)
{
  return {
    std::stod(values[0]) * RAD_PER_DEG, 2.0 * M_PI * std::stod(values[1]), std::stod(values[2])};
}

int main(int argc, char ** argv)
{
  if (argc != 7) return 1;
  Axis yaw = read_axis(argv + 1);
  Axis pitch = read_axis(argv + 4);
  std::cout << std::setprecision(9) << "{\"dt_ms\":20,\"frames\":[";
  for (int step = 0; step <= END_STEP; ++step) {
    double yaw_ref = step >= STEP_START ? yaw.step_rad : 0.0;
    double pitch_ref = step >= STEP_START ? pitch.step_rad : 0.0;
    if (step % SAMPLE_INTERVAL == 0) {
      const auto rotation = tools::rotation_matrix({yaw.angle, pitch.angle, 0.0});
      if (step > 0) std::cout << ',';
      std::cout << '[' << yaw_ref / RAD_PER_DEG << ',' << pitch_ref / RAD_PER_DEG << ','
                << yaw.angle / RAD_PER_DEG << ',' << pitch.angle / RAD_PER_DEG;
      for (int row = 0; row < 3; ++row) {
        for (int column = 0; column < 3; ++column) std::cout << ',' << rotation(row, column);
      }
      std::cout << ']';
    }
    yaw.advance(yaw_ref);
    pitch.advance(pitch_ref);
  }
  std::cout << "]}\n";
}
