#ifndef AUTO_AIM__BACKEND_HPP
#define AUTO_AIM__BACKEND_HPP

#include <Eigen/Geometry>
#include <chrono>
#include <list>
#include <memory>
#include <nlohmann/json.hpp>
#include <optional>
#include <string>

#include "io/command.hpp"
#include "tasks/auto_aim/aimer.hpp"
#include "tasks/auto_aim/armor.hpp"
#include "tasks/auto_aim/planner/planner.hpp"
#include "tasks/auto_aim/shooter.hpp"
#include "tasks/auto_aim/solver.hpp"
#include "tasks/auto_aim/tracker.hpp"

namespace auto_aim
{
// 火控后端：Solver -> Tracker -> Aimer/Planner -> Shooter，车端 sentry_minipc 与网页仿真共用。
// 世界系原点在云台中心，x 前、y 左、z 上；角度 rad，pitch 向下为正（与 io::Command 一致）。
class Backend
{
public:
  explicit Backend(const std::string & config_path);

  // 按 yaml 重建各模块；任一模块构造失败时抛异常并保留旧模块。
  // rebuild_tracker 为 false 时保留跟踪状态（只改 Aimer/Shooter/Planner 参数时）。
  void configure(const std::string & config_path, bool rebuild_tracker);
  void reset();  // 清空跟踪状态与开火判定的上一帧指令

  // to_now=true：车端按墙钟外推；false：仿真时钟，Aimer 按固定处理耗时外推
  io::Command step(
    std::list<Armor> armors, std::chrono::steady_clock::time_point t, const Eigen::Quaterniond & q,
    double bullet_speed, Color enemy_color, bool to_now);

  // 最近一帧的诊断量，字段见 backend.cpp
  const nlohmann::json & debug() const { return debug_; }
  const Solver & solver() const { return *solver_; }
  const std::string & config_path() const { return config_path_; }
  bool use_mpc() const { return planner_ != nullptr; }

private:
  std::string config_path_;
  std::unique_ptr<Solver> solver_;
  std::unique_ptr<Tracker> tracker_;
  std::unique_ptr<Aimer> aimer_;
  std::unique_ptr<Shooter> shooter_;
  std::unique_ptr<Planner> planner_;
  double bullet_speed_default_ = 20, bullet_speed_min_ = 0, bullet_speed_max_ = 0;
  double apparent_speed_threshold_ = 0;
  double high_speed_delay_time_ = 0, low_speed_delay_time_ = 0;
  double first_tolerance_ = 0, second_tolerance_ = 0, judge_distance_ = 0;
  std::optional<Target> previous_;
  std::optional<double> last_command_yaw_;
  nlohmann::json debug_;
};

}  // namespace auto_aim

#endif  // AUTO_AIM__BACKEND_HPP
