#include "backend.hpp"

#include <yaml-cpp/yaml.h>

#include <cmath>
#include <stdexcept>

#include "tools/math_tools.hpp"

namespace auto_aim
{
namespace
{
nlohmann::json vector_json(const Eigen::VectorXd & values)
{
  auto result = nlohmann::json::array();
  for (int i = 0; i < values.size(); i++) result.push_back(values[i]);
  return result;
}

const char * select_mode_name(Aimer::SelectMode mode)
{
  switch (mode) {
    case Aimer::SelectMode::straight:
      return "straight";
    case Aimer::SelectMode::spin:
      return "spin";
    default:
      return "none";
  }
}
}  // namespace

Backend::Backend(const std::string & config_path) { configure(config_path, true); }

void Backend::configure(const std::string & config_path, bool rebuild_tracker)
{
  // 先在临时对象里构造，任一模块抛异常都不影响正在运行的旧模块
  auto solver = std::make_unique<Solver>(config_path);
  auto aimer = std::make_unique<Aimer>(config_path);
  auto shooter = std::make_unique<Shooter>(config_path);
  const auto yaml = YAML::LoadFile(config_path);
  std::unique_ptr<Planner> planner;
  if (yaml["use_mpc"].as<bool>()) planner = std::make_unique<Planner>(config_path);
  const double decision_speed = yaml["decision_speed"].as<double>();
  const bool create_tracker = rebuild_tracker || !tracker_;
  if (create_tracker) Tracker probe(config_path, *solver);  // 只校验跟踪参数

  config_path_ = config_path;
  if (solver_) {
    *solver_ = *solver;  // Tracker 持有 Solver 引用，原地替换内容
  } else {
    solver_ = std::move(solver);
  }
  if (create_tracker) {
    tracker_ = std::make_unique<Tracker>(config_path, *solver_);
    previous_.reset();
    last_command_yaw_.reset();
  }
  aimer_ = std::move(aimer);
  shooter_ = std::move(shooter);
  planner_ = std::move(planner);
  bullet_speed_default_ = yaml["bullet_speed_default"].as<double>();
  bullet_speed_min_ = yaml["bullet_speed_min"].as<double>();
  bullet_speed_max_ = yaml["bullet_speed_max"].as<double>();
  if (!(bullet_speed_min_ > 0 && bullet_speed_min_ < bullet_speed_max_) ||
      bullet_speed_default_ < bullet_speed_min_ || bullet_speed_default_ > bullet_speed_max_) {
    throw std::invalid_argument(
      "need 0 < bullet_speed_min < bullet_speed_max and bullet_speed_default within the range");
  }
  apparent_speed_threshold_ = yaml["apparent_speed_threshold"]
                                ? yaml["apparent_speed_threshold"].as<double>()
                                : decision_speed;
  high_speed_delay_time_ = yaml["high_speed_delay_time"].as<double>();
  low_speed_delay_time_ = yaml["low_speed_delay_time"].as<double>();
  first_tolerance_ = yaml["first_tolerance"].as<double>();
  second_tolerance_ = yaml["second_tolerance"].as<double>();
  judge_distance_ = yaml["judge_distance"].as<double>();
}

void Backend::reset() { configure(config_path_, true); }

io::Command Backend::step(
  std::list<Armor> armors, std::chrono::steady_clock::time_point t, const Eigen::Quaterniond & q,
  double bullet_speed, Color enemy_color, bool to_now)
{
  solver_->set_R_gimbal2world(q.normalized());
  const Eigen::Vector3d gimbal = tools::eulers(solver_->R_gimbal2world(), 2, 1, 0);
  tracker_->set_enemy_color(enemy_color);

  // 运动预测曲线用「本帧更新前」的预测：上一帧目标外推到本帧时刻
  std::optional<Eigen::VectorXd> prediction;
  if (previous_) {
    auto predicted = *previous_;
    predicted.predict(t);
    prediction = predicted.ekf_x();
  }

  // 展示用：逐块 PnP（Tracker 内部只解算它用到的装甲，不影响跟踪状态）
  auto observed = nlohmann::json::array();
  for (auto armor : armors) {
    if (armor.color != enemy_color) continue;
    solver_->solve(armor);
    observed.push_back(
      {{"xyz", vector_json(armor.xyz_in_world)}, {"yaw", armor.ypr_in_world[0]}});
  }

  auto targets = tracker_->track(armors, t);
  // 上报弹速不在有效区间（未上报、裁判系统异常值）时改用备用弹速
  const double reported_speed = bullet_speed;
  const bool speed_valid = bullet_speed >= bullet_speed_min_ && bullet_speed <= bullet_speed_max_;
  if (!speed_valid) bullet_speed = bullet_speed_default_;

  io::Command command;
  std::optional<Eigen::Vector4d> aim_point;
  std::string select_mode = "none";
  if (planner_) {
    std::optional<Target> target;
    if (!targets.empty()) target = targets.front();
    const auto plan = planner_->plan(target, to_now ? std::chrono::steady_clock::now() : t, bullet_speed);
    command = {plan.control, plan.fire, plan.control ? plan.yaw : 0.0, plan.control ? plan.pitch : 0.0};
    if (plan.control) aim_point = planner_->debug_xyza;
    if (!targets.empty()) select_mode = "mpc";
  } else {
    command = aimer_->aim(targets, t, bullet_speed, to_now);
    command.shoot = shooter_->shoot(command, *aimer_, targets, gimbal);
    if (!targets.empty() && aimer_->debug_aim_point.valid) aim_point = aimer_->debug_aim_point.xyza;
    if (!targets.empty()) select_mode = select_mode_name(aimer_->select_mode);
  }
  command = io::sanitize(command);

  debug_ = {
    {"state", tracker_->state()},
    {"select_mode", select_mode},
    {"mpc", planner_ != nullptr},
    {"gimbal", {gimbal[0], gimbal[1]}},
    {"bullet_speed", bullet_speed},
    {"bullet_speed_reported", reported_speed},
    {"bullet_speed_valid", speed_valid},
    {"observed", observed},
    {"command",
     {{"control", command.control},
      {"shoot", command.shoot},
      {"yaw", command.yaw},
      {"pitch", command.pitch}}},
  };
  debug_["prediction"] = prediction ? vector_json(*prediction) : nlohmann::json(nullptr);
  debug_["aim_point"] = aim_point ? vector_json(*aim_point) : nlohmann::json(nullptr);

  if (targets.empty()) {
    debug_["target"] = nullptr;
  } else {
    auto & target = targets.front();
    const auto x = target.ekf_x();
    const double r2 = x[0] * x[0] + x[2] * x[2];
    // 视在角速度 = 车心平移引起的方位角速度 + |自旋|（与 Aimer 的高/低速延迟判定一致）
    const double omega_apparent =
      (r2 > 1e-6 ? std::abs((x[0] * x[3] - x[2] * x[1]) / r2) : 0.0) + std::abs(x[7]);
    const double distance = std::sqrt(r2);
    const double tolerance = distance > judge_distance_ ? second_tolerance_ : first_tolerance_;
    auto armors_json = nlohmann::json::array();
    for (const auto & xyza : target.armor_xyza_list()) armors_json.push_back(vector_json(xyza));
    debug_["target"] = {
      {"x", vector_json(x)},
      {"name", ARMOR_NAMES[target.name]},
      {"jumped", target.jumped},
      {"converged", target.convergened()},
      {"armors", armors_json},
      {"omega_apparent", omega_apparent},
      {"threshold", apparent_speed_threshold_},
      {"delay_s",
       omega_apparent > apparent_speed_threshold_ ? high_speed_delay_time_ : low_speed_delay_time_},
      {"distance_m", distance},
      {"tolerance_deg", tolerance},
    };
    // Shooter 的判定量：当前云台偏航与上一帧指令之差（shooter.cpp）
    if (last_command_yaw_) {
      debug_["target"]["yaw_error_deg"] =
        std::abs(tools::limit_rad(gimbal[0] - *last_command_yaw_)) * 57.29577951308232;
    }
  }
  previous_.reset();
  if (!targets.empty()) previous_ = targets.front();
  last_command_yaw_.reset();
  if (!targets.empty()) last_command_yaw_ = command.yaw;
  return command;
}

}  // namespace auto_aim
