#ifndef AUTO_AIM__AIMER_HPP
#define AUTO_AIM__AIMER_HPP

#include <Eigen/Dense>
#include <chrono>
#include <list>

#include <optional>
#include <string>

#include "io/command.hpp"
#include "target.hpp"

namespace auto_aim
{

struct AimPoint
{
  bool valid;
  Eigen::Vector4d xyza;
};

class Aimer
{
public:
  enum class SelectMode { none, straight, spin };
  AimPoint debug_aim_point;
  SelectMode select_mode = SelectMode::none;  // 最近一次选板策略
  explicit Aimer(const std::string & config_path);
  io::Command aim(
    std::list<Target> targets, std::chrono::steady_clock::time_point timestamp, double bullet_speed,
    bool to_now = true);

  double yaw_offset(double distance) const;   // rad，按水平距离插值，左正
  double pitch_offset(double distance) const;  // rad，按水平距离插值，正值抬高枪口

private:
  struct OffsetPoint
  {
    double distance;  // m
    double offset;    // rad
  };

  OffsetPoint near_yaw_offset_;
  OffsetPoint far_yaw_offset_;
  OffsetPoint near_pitch_offset_;
  OffsetPoint far_pitch_offset_;
  double comming_angle_;
  double leaving_angle_;
  double lock_id_ = -1;
  double high_speed_delay_time_;
  double low_speed_delay_time_;
  double image_delay_s_;
  double decision_speed_;
  double apparent_speed_threshold_;
  double min_spin_speed_;

  AimPoint choose_aim_point(const Target & target);
};

}  // namespace auto_aim

#endif  // AUTO_AIM__AIMER_HPP