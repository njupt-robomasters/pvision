#include <algorithm>
#include <iomanip>
#include <iostream>
#include <sstream>
#include <string>

#include "tools/extended_kalman_filter.hpp"
#include "tools/math_tools.hpp"

namespace observation
{
constexpr double POSITION_SIGMA_M = 0.035;
constexpr double HEADING_SIGMA_RAD = 0.05;

Eigen::VectorXd add_state(const Eigen::VectorXd & state, const Eigen::VectorXd & delta)
{
  Eigen::VectorXd result = state + delta;
  result[6] = tools::limit_rad(result[6]);
  return result;
}

Eigen::VectorXd observation_delta(
  const Eigen::VectorXd & observed, const Eigen::VectorXd & expected)
{
  Eigen::VectorXd delta = observed - expected;
  delta[3] = tools::limit_rad(delta[3]);
  return delta;
}
}  // namespace observation

int main()
{
  using namespace observation;
  Eigen::Matrix<double, 8, 8> transition = Eigen::Matrix<double, 8, 8>::Identity();
  Eigen::Matrix<double, 4, 8> observe = Eigen::Matrix<double, 4, 8>::Zero();
  for (int index = 0; index < 4; ++index) {
    observe(index, 2 * index) = 1;
  }
  const Eigen::Matrix<double, 8, 8> process_noise = 0.001 * Eigen::Matrix<double, 8, 8>::Identity();
  tools::ExtendedKalmanFilter filter;
  bool initialized = false;
  std::cout << std::setprecision(9);
  for (std::string line; std::getline(std::cin, line);) {
    if (line == "reset") {
      initialized = false;
      std::cout << "null" << std::endl;
      continue;
    }
    std::istringstream input(line);
    double dt;
    int detected;
    if (!(input >> dt >> detected) || !std::isfinite(dt) || dt <= 0) return 1;
    for (int index = 0; index < 4; ++index) transition(2 * index, 2 * index + 1) = dt;
    Eigen::Vector4d measurement;
    if (
      detected &&
      !(input >> measurement[0] >> measurement[1] >> measurement[2] >> measurement[3])) {
      return 1;
    }
    std::cout << "{\"prediction\":";
    if (initialized) {
      filter.predict(transition, process_noise);
      std::cout << "{\"x_m\":" << filter.x[0] << ",\"y_m\":" << filter.x[2]
                << ",\"z_m\":" << filter.x[4] << ",\"vx_m_s\":" << filter.x[1]
                << ",\"vy_m_s\":" << filter.x[3] << ",\"spin_rad_s\":" << filter.x[7] << '}';
    } else {
      std::cout << "null";
    }
    std::cout << ",\"estimate\":";
    if (detected) {
      if (!initialized) {
        filter = tools::ExtendedKalmanFilter(
          observe.transpose() * measurement, Eigen::Matrix<double, 8, 8>::Identity() * 0.1,
          add_state);
        initialized = true;
      } else {
        constexpr double variance = POSITION_SIGMA_M * POSITION_SIGMA_M;
        const Eigen::Matrix4d measurement_noise =
          Eigen::Vector4d{variance, variance, variance, HEADING_SIGMA_RAD * HEADING_SIGMA_RAD}
            .asDiagonal();
        filter.update(measurement, observe, measurement_noise, observation_delta);
      }
    }
    if (initialized) {
      const Eigen::Vector4d pose = observe * filter.x;
      std::cout << '[' << pose[0] << ',' << pose[1] << ',' << pose[2] << ',' << pose[3] << ']';
    } else {
      std::cout << "null";
    }
    std::cout << ",\"position_sigma_m\":" << POSITION_SIGMA_M
              << ",\"heading_sigma_rad\":" << HEADING_SIGMA_RAD << '}' << std::endl;
  }
}
