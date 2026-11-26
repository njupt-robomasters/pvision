#include "aimer.hpp"

#include <yaml-cpp/yaml.h>

#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <string>
#include <vector>

#include "tools/logger.hpp"
#include "tools/math_tools.hpp"
#include "tools/trajectory.hpp"

namespace auto_aim
{
namespace
{
constexpr double DEGREE_TO_RADIAN = 1.0 / 57.3;

struct ConfigOffsetPoint
{
  double distance;  // 水平距离，单位 m
  double offset;    // 补偿，单位 rad
};

ConfigOffsetPoint read_offset_point(const YAML::Node & node, const std::string & key)
{
  if (!node.IsMap() || !node["distance"].IsDefined() || !node["offset"].IsDefined()) {
    throw std::invalid_argument(key + " point must contain distance and offset");
  }

  try {
    return {node["distance"].as<double>(), node["offset"].as<double>() * DEGREE_TO_RADIAN};
  } catch (const YAML::Exception &) {
    throw std::invalid_argument(key + " distance and offset must be numbers");
  }
}

// yaw_offset / pitch_offset 都支持标量（°，全距离一致）或 near/far 两点（distance m, offset °），
// 按目标水平距离线性插值，超出范围取端点值
std::pair<ConfigOffsetPoint, ConfigOffsetPoint> read_two_point_offset(
  const YAML::Node & yaml, const std::string & key)
{
  const auto node = yaml[key];
  if (node.IsScalar()) {
    double offset;
    try {
      offset = node.as<double>() * DEGREE_TO_RADIAN;
    } catch (const YAML::Exception &) {
      throw std::invalid_argument(key + " must be a number or a near/far mapping");
    }
    if (!std::isfinite(offset)) throw std::invalid_argument(key + " must be finite");
    return {{0.0, offset}, {1.0, offset}};
  }
  if (!node.IsMap()) throw std::invalid_argument(key + " must be a number or a near/far mapping");
  const auto near = read_offset_point(node["near"], key);
  const auto far = read_offset_point(node["far"], key);
  if (
    !std::isfinite(near.distance) || near.distance < 0.0 || !std::isfinite(far.distance) ||
    far.distance <= near.distance || !std::isfinite(near.offset) || !std::isfinite(far.offset)) {
    throw std::invalid_argument(
      key + " distances and offsets must be finite, with 0 <= near.distance < far.distance");
  }
  return {near, far};
}

double interpolate_offset(const ConfigOffsetPoint & near, const ConfigOffsetPoint & far, double distance)
{
  const double ratio = std::clamp(
    (distance - near.distance) / (far.distance - near.distance), 0.0, 1.0);
  return near.offset + ratio * (far.offset - near.offset);
}
}  // namespace

Aimer::Aimer(const std::string & config_path)
{
  auto yaml = YAML::LoadFile(config_path);
  // 偏航与俯仰都用两点标定：近点、远点各给一个补偿量，按目标水平距离线性插值
  const auto yaw_offset = read_two_point_offset(yaml, "yaw_offset");
  near_yaw_offset_ = {yaw_offset.first.distance, yaw_offset.first.offset};
  far_yaw_offset_ = {yaw_offset.second.distance, yaw_offset.second.offset};
  const auto pitch_offset = read_two_point_offset(yaml, "pitch_offset");
  near_pitch_offset_ = {pitch_offset.first.distance, pitch_offset.first.offset};
  far_pitch_offset_ = {pitch_offset.second.distance, pitch_offset.second.offset};
  comming_angle_ = yaml["comming_angle"].as<double>() / 57.3;  // degree to rad
  leaving_angle_ = yaml["leaving_angle"].as<double>() / 57.3;  // degree to rad
  min_spin_speed_ = yaml["min_spin_speed"].as<double>();
  if (!std::isfinite(min_spin_speed_) || min_spin_speed_ < 0) {
    throw std::invalid_argument("min_spin_speed must be a non-negative finite value");
  }
  high_speed_delay_time_ = yaml["high_speed_delay_time"].as<double>();
  low_speed_delay_time_ = yaml["low_speed_delay_time"].as<double>();
  // 图像相对 IMU 的时延（s），由「云台响应测试」页的延迟标定写入；缺省 0 表示不额外补偿。
  // 与人工整定的 high/low_speed_delay_time 相加，整定过的车把这两项按标定前的口径重测
  image_delay_s_ = yaml["image_delay_s"] ? yaml["image_delay_s"].as<double>() : 0.0;
  if (!std::isfinite(image_delay_s_) || image_delay_s_ < 0.0 || image_delay_s_ > 0.5) {
    throw std::invalid_argument("image_delay_s must be finite and within [0, 0.5] s");
  }
  if (image_delay_s_ > 0.0) {
    tools::logger()->info("[Aimer] image_delay_s = {:.1f} ms", image_delay_s_ * 1000);
  }
  decision_speed_ = yaml["decision_speed"].as<double>();
  // 视在角速度阈值(rad/s)：平移引起的方位角速度 + 自旋；缺省沿用 decision_speed
  apparent_speed_threshold_ =
    yaml["apparent_speed_threshold"] ? yaml["apparent_speed_threshold"].as<double>()
                                     : decision_speed_;
}

io::Command Aimer::aim(
  std::list<Target> targets, std::chrono::steady_clock::time_point timestamp, double bullet_speed,
  bool to_now)
{
  if (targets.empty()) return {false, false, 0, 0};
  auto target = targets.front();

  auto ekf = target.ekf();

  // 视在角速度：车中心平移引起的方位角速度 + 自旋角速度（rad/s）
  const auto ex = target.ekf_x();
  const double r2 = ex[0] * ex[0] + ex[2] * ex[2];
  const double omega_center = (r2 > 1e-6) ? std::abs((ex[0] * ex[3] - ex[2] * ex[1]) / r2) : 0.0;
  const double omega_apparent = omega_center + std::abs(ex[7]);
  // 人工整定的延迟补偿（detector + tracker + 发弹）+ 标定得到的图像相对 IMU 的时延
  double delay_time =
    (omega_apparent > apparent_speed_threshold_ ? high_speed_delay_time_ : low_speed_delay_time_) +
    image_delay_s_;

  if (bullet_speed < 14) bullet_speed = 23;

  // 考虑detecor和tracker所消耗的时间，此外假设aimer的用时可忽略不计
  auto future = timestamp;
  if (to_now) {
    double dt;
    dt = tools::delta_time(std::chrono::steady_clock::now(), timestamp) + delay_time;
    future += std::chrono::microseconds(int(dt * 1e6));
    target.predict(future);
  }

  else {
    auto dt = 0.005 + delay_time;  //detector-aimer耗时0.005+发弹延时0.1
    // tools::logger()->info("dt is {:.4f} second", dt);
    future += std::chrono::microseconds(int(dt * 1e6));
    target.predict(future);
  }

  auto aim_point0 = choose_aim_point(target);
  debug_aim_point = aim_point0;
  if (!aim_point0.valid) {
    // tools::logger()->debug("Invalid aim_point0.");
    return {false, false, 0, 0};
  }

  Eigen::Vector3d xyz0 = aim_point0.xyza.head(3);
  auto d0 = std::sqrt(xyz0[0] * xyz0[0] + xyz0[1] * xyz0[1]);
  tools::Trajectory trajectory0(bullet_speed, d0, xyz0[2]);
  if (trajectory0.unsolvable) {
    tools::logger()->debug(
      "[Aimer] Unsolvable trajectory0: {:.2f} {:.2f} {:.2f}", bullet_speed, d0, xyz0[2]);
    debug_aim_point.valid = false;
    return {false, false, 0, 0};
  }

  // 迭代求解飞行时间 (最多10次，收敛条件：相邻两次fly_time差 <0.001)
  bool converged = false;
  double prev_fly_time = trajectory0.fly_time;
  tools::Trajectory current_traj = trajectory0;
  std::vector<Target> iteration_target(10, target);  // 创建10个目标副本用于迭代预测

  for (int iter = 0; iter < 10; ++iter) {
    // 预测目标在 future + prev_fly_time 时刻的位置
    auto predict_time = future + std::chrono::microseconds(static_cast<int>(prev_fly_time * 1e6));
    iteration_target[iter].predict(predict_time);

    // 计算瞄准点
    auto aim_point = choose_aim_point(iteration_target[iter]);
    debug_aim_point = aim_point;
    if (!aim_point.valid) {
      return {false, false, 0, 0};
    }

    // 计算新弹道
    Eigen::Vector3d xyz = aim_point.xyza.head(3);
    double d = std::sqrt(xyz.x() * xyz.x() + xyz.y() * xyz.y());
    current_traj = tools::Trajectory(bullet_speed, d, xyz.z());

    // 检查弹道是否可解
    if (current_traj.unsolvable) {
      tools::logger()->debug(
        "[Aimer] Unsolvable trajectory in iter {}: speed={:.2f}, d={:.2f}, z={:.2f}", iter + 1,
        bullet_speed, d, xyz.z());
      debug_aim_point.valid = false;
      return {false, false, 0, 0};
    }

    // 检查收敛条件
    if (std::abs(current_traj.fly_time - prev_fly_time) < 0.001) {
      converged = true;
      break;
    }
    prev_fly_time = current_traj.fly_time;
  }

  // 计算最终角度
  Eigen::Vector3d final_xyz = debug_aim_point.xyza.head(3);
  const double final_distance = std::hypot(final_xyz.x(), final_xyz.y());
  double yaw = std::atan2(final_xyz.y(), final_xyz.x()) + yaw_offset(final_distance);
  double pitch =
    -(current_traj.pitch + pitch_offset(final_distance));  //世界坐标系下pitch向上为负
  return {true, false, yaw, pitch};
}

double Aimer::yaw_offset(double distance) const
{
  return interpolate_offset(
    {near_yaw_offset_.distance, near_yaw_offset_.offset},
    {far_yaw_offset_.distance, far_yaw_offset_.offset}, distance);
}

double Aimer::pitch_offset(double distance) const
{
  return interpolate_offset(
    {near_pitch_offset_.distance, near_pitch_offset_.offset},
    {far_pitch_offset_.distance, far_pitch_offset_.offset}, distance);
}

AimPoint Aimer::choose_aim_point(const Target & target)
{
  Eigen::VectorXd ekf_x = target.ekf_x();
  std::vector<Eigen::Vector4d> armor_xyza_list = target.armor_xyza_list();
  // 前哨站布局未识别完成时，只知道当前装甲的位置，只对它选板
  if (target.name == ArmorName::outpost && !target.outpost_layout_complete()) {
    armor_xyza_list = {target.armor_xyza(target.last_id)};
  }
  auto armor_num = armor_xyza_list.size();
  // 如果装甲板未发生过跳变，则只有当前装甲板的位置已知
  if (!target.jumped && target.name != ArmorName::outpost) {
    select_mode = SelectMode::straight;
    return {true, armor_xyza_list[0]};
  }

  // 整车旋转中心的球坐标yaw
  auto center_yaw = std::atan2(ekf_x[2], ekf_x[0]);

  // 如果delta_angle为0，则该装甲板中心和整车中心的连线在世界坐标系的xy平面过原点
  std::vector<double> delta_angle_list;
  for (int i = 0; i < armor_num; i++) {
    auto delta_angle = tools::limit_rad(armor_xyza_list[i][3] - center_yaw);
    delta_angle_list.emplace_back(delta_angle);
  }

  // 不考虑小陀螺
  if (std::abs(ekf_x[7]) <= min_spin_speed_ && target.name != ArmorName::outpost) {
    select_mode = SelectMode::straight;
    // 选择在可射击范围内的装甲板
    std::vector<int> id_list;
    for (int i = 0; i < armor_num; i++) {
      if (std::abs(delta_angle_list[i]) > 60 / 57.3) continue;
      id_list.push_back(i);
    }
    // 绝无可能
    if (id_list.empty()) {
      tools::logger()->warn("Empty id list!");
      return {false, armor_xyza_list[0]};
    }

    // 锁定模式：防止在两个都呈45度的装甲板之间来回切换
    if (id_list.size() > 1) {
      int id0 = id_list[0], id1 = id_list[1];

      // 未处于锁定模式时，选择delta_angle绝对值较小的装甲板，进入锁定模式
      if (lock_id_ != id0 && lock_id_ != id1)
        lock_id_ = (std::abs(delta_angle_list[id0]) < std::abs(delta_angle_list[id1])) ? id0 : id1;

      return {true, armor_xyza_list[lock_id_]};
    }

    // 只有一个装甲板在可射击范围内时，退出锁定模式
    lock_id_ = -1;
    return {true, armor_xyza_list[id_list[0]]};
  }

  select_mode = SelectMode::spin;
  double coming_angle, leaving_angle;
  if (target.name == ArmorName::outpost) {
    coming_angle = 70 / 57.3;
    leaving_angle = 30 / 57.3;
  } else {
    coming_angle = comming_angle_;
    leaving_angle = leaving_angle_;
  }

  // 在小陀螺时，一侧的装甲板不断出现，另一侧的装甲板不断消失，显然前者被打中的概率更高
  for (int i = 0; i < armor_num; i++) {
    if (std::abs(delta_angle_list[i]) > coming_angle) continue;
    if (ekf_x[7] > 0 && delta_angle_list[i] < leaving_angle) return {true, armor_xyza_list[i]};
    if (ekf_x[7] < 0 && delta_angle_list[i] > -leaving_angle) return {true, armor_xyza_list[i]};
  }

  if (target.name == ArmorName::outpost) {
    auto best_id = -1;
    auto best_angle = leaving_angle;
    for (int i = 0; i < armor_num; i++) {
      const auto angle = std::abs(delta_angle_list[i]);
      if (angle <= best_angle) {
        best_id = i;
        best_angle = angle;
      }
    }
    if (best_id >= 0) return {true, armor_xyza_list[best_id]};
  }

  return {false, armor_xyza_list[0]};
}

}  // namespace auto_aim