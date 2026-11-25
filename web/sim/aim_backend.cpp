// 仿真火控后端：把合成装甲角点交给车上的 Solver -> Tracker -> Aimer -> Shooter，
// 调用顺序与 src/sentry_minipc.cpp 的主循环一致。stdin 每行一条命令，stdout 每行一条 JSON。
//
//   config <yaml 路径> <是否重建 Tracker 0|1>   按车端格式的 yaml 构造各模块；失败时保留旧模块
//   reset                                       清空跟踪状态、选板锁定和开火判定的上一帧指令
//   frame <t_s> <qw> <qx> <qy> <qz> <弹速 m/s> <敌方 0 红|1 蓝> <n> [<颜色 id> <数字 id> <x0 y0 … x3 y3>]×n
//
// 世界系与车端相同：原点在云台中心，x 前、y 左、z 上；角度为 rad。

#include <yaml-cpp/yaml.h>

#include <chrono>
#include <cmath>
#include <iostream>
#include <list>
#include <memory>
#include <optional>
#include <sstream>
#include <string>

#include "io/command.hpp"
#include "spdlog/sinks/stdout_color_sinks.h"
#include "tasks/auto_aim/aimer.hpp"
#include "tasks/auto_aim/shooter.hpp"
#include "tasks/auto_aim/solver.hpp"
#include "tasks/auto_aim/tracker.hpp"
#include "tools/logger.hpp"
#include "tools/math_tools.hpp"

namespace tools
{
// 车端日志会写 logs/ 并打印到 stdout；仿真只把告警送到 stderr，stdout 留给 JSON 协议
std::shared_ptr<spdlog::logger> logger()
{
  static auto instance = [] {
    auto sink = std::make_shared<spdlog::sinks::stderr_color_sink_mt>();
    auto created = std::make_shared<spdlog::logger>("aim_backend", sink);
    created->set_level(spdlog::level::warn);
    return created;
  }();
  return instance;
}
}  // namespace tools

namespace
{
using Clock = std::chrono::steady_clock;

struct Backend
{
  std::string config_path;
  std::unique_ptr<auto_aim::Solver> solver;
  std::unique_ptr<auto_aim::Tracker> tracker;
  std::unique_ptr<auto_aim::Aimer> aimer;
  std::unique_ptr<auto_aim::Shooter> shooter;
  double bullet_speed_default = 20.0;
  double apparent_speed_threshold = 0.0;
  double high_speed_delay_time = 0.0;
  double low_speed_delay_time = 0.0;
  cv::Size2f image_size{1, 1};
  std::optional<auto_aim::Target> previous;
  const Clock::time_point origin = Clock::now();
};

std::string escape(const std::string & text)
{
  std::string result;
  for (char character : text) {
    if (character == '"' || character == '\\') result += '\\';
    result += character == '\n' ? ' ' : character;
  }
  return result;
}

void write_vector(std::ostream & out, const Eigen::VectorXd & values)
{
  out << '[';
  for (int index = 0; index < values.size(); ++index) out << (index ? "," : "") << values[index];
  out << ']';
}

void configure(Backend & backend, const std::string & path, bool rebuild_tracker)
{
  // 先在临时对象里构造，任一模块抛异常都不影响正在运行的旧模块
  auto solver = std::make_unique<auto_aim::Solver>(path);
  auto aimer = std::make_unique<auto_aim::Aimer>(path);
  auto shooter = std::make_unique<auto_aim::Shooter>(path);
  auto yaml = YAML::LoadFile(path);
  const double bullet_speed_default =
    yaml["bullet_speed_default"] ? yaml["bullet_speed_default"].as<double>() : 20.0;
  const double decision_speed = yaml["decision_speed"].as<double>();
  const double threshold = yaml["apparent_speed_threshold"]
                             ? yaml["apparent_speed_threshold"].as<double>()
                             : decision_speed;
  const double high_delay = yaml["high_speed_delay_time"].as<double>();
  const double low_delay = yaml["low_speed_delay_time"].as<double>();
  const cv::Size2f image_size(
    yaml["sim_image_width"].as<float>(), yaml["sim_image_height"].as<float>());
  const bool create_tracker = rebuild_tracker || !backend.tracker;
  if (create_tracker) auto_aim::Tracker probe(path, *solver);  // 只校验跟踪参数

  backend.config_path = path;
  if (backend.solver) {
    *backend.solver = *solver;  // Tracker 持有 Solver 引用，原地替换内容
  } else {
    backend.solver = std::move(solver);
  }
  if (create_tracker) {
    backend.tracker = std::make_unique<auto_aim::Tracker>(path, *backend.solver);
    backend.previous.reset();
  }
  backend.image_size = image_size;
  backend.aimer = std::move(aimer);
  backend.shooter = std::move(shooter);
  backend.bullet_speed_default = bullet_speed_default;
  backend.apparent_speed_threshold = threshold;
  backend.high_speed_delay_time = high_delay;
  backend.low_speed_delay_time = low_delay;
}

std::string frame(Backend & backend, std::istringstream & input)
{
  double seconds, bullet_speed;
  Eigen::Quaterniond q;
  int enemy, count;
  if (!(input >> seconds >> q.w() >> q.x() >> q.y() >> q.z() >> bullet_speed >> enemy >> count) ||
      !std::isfinite(seconds) || count < 0 || count > 16) {
    throw std::invalid_argument("frame 格式有误");
  }
  const auto t =
    backend.origin + std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>(seconds));
  std::list<auto_aim::Armor> armors;
  for (int index = 0; index < count; ++index) {
    int color_id, num_id;
    std::vector<cv::Point2f> points(4);
    if (!(input >> color_id >> num_id)) throw std::invalid_argument("装甲格式有误");
    for (auto & point : points) {
      if (!(input >> point.x >> point.y)) throw std::invalid_argument("角点格式有误");
    }
    const auto box = cv::boundingRect(points);
    // 颜色 id 沿用 YOLOv5 默认顺序 blue, red, extinguish, purple
    auto_aim::Armor armor(color_id, num_id, 1.0F, box, points);
    armor.center_norm = {
      armor.center.x / backend.image_size.width, armor.center.y / backend.image_size.height};
    armors.push_back(armor);
  }

  // 与 src/sentry_minipc.cpp 相同的调用顺序
  backend.solver->set_R_gimbal2world(q.normalized());
  const Eigen::Vector3d gimbal_pos = tools::eulers(backend.solver->R_gimbal2world(), 2, 1, 0);
  backend.tracker->set_enemy_color(enemy ? auto_aim::Color::blue : auto_aim::Color::red);

  std::optional<Eigen::VectorXd> prediction;
  if (backend.previous) {
    auto predicted = *backend.previous;
    predicted.predict(t);
    prediction = predicted.ekf_x();
  }

  const auto observed = armors;
  auto targets = backend.tracker->track(armors, t);
  if (bullet_speed <= 0) bullet_speed = backend.bullet_speed_default;
  // 仿真时钟与墙钟不同步，取 to_now=false 分支：固定 5 ms 处理耗时 + 高/低速延迟（aimer.cpp:124）
  auto command = backend.aimer->aim(targets, t, bullet_speed, false);
  command.shoot = backend.shooter->shoot(command, *backend.aimer, targets, gimbal_pos);
  command = io::sanitize(command);
  backend.previous.reset();
  if (!targets.empty()) backend.previous = targets.front();

  std::ostringstream out;
  out.precision(9);
  out << "{\"state\":\"" << backend.tracker->state() << "\",\"prediction\":";
  if (prediction) {
    write_vector(out, *prediction);
  } else {
    out << "null";
  }
  out << ",\"target\":";
  double omega_apparent = 0.0;
  if (!targets.empty()) {
    auto & target = targets.front();
    const auto x = target.ekf_x();
    const double r2 = x[0] * x[0] + x[2] * x[2];
    omega_apparent =
      (r2 > 1e-6 ? std::abs((x[0] * x[3] - x[2] * x[1]) / r2) : 0.0) + std::abs(x[7]);
    out << "{\"x\":";
    write_vector(out, x);
    out << ",\"name\":\"" << auto_aim::ARMOR_NAMES[target.name] << "\",\"jumped\":"
        << (target.jumped ? "true" : "false") << ",\"converged\":"
        << (target.convergened() ? "true" : "false") << ",\"armors\":[";
    const auto list = target.armor_xyza_list();
    for (std::size_t index = 0; index < list.size(); ++index) {
      out << (index ? "," : "");
      write_vector(out, list[index]);
    }
    out << "],\"omega_apparent\":" << omega_apparent << ",\"delay_s\":"
        << (omega_apparent > backend.apparent_speed_threshold ? backend.high_speed_delay_time
                                                               : backend.low_speed_delay_time)
        << '}';
  } else {
    out << "null";
  }
  out << ",\"observed\":[";
  bool first = true;
  for (auto armor : observed) {
    // Tracker 只解算它用到的装甲；展示用的副本逐块调用同一个 Solver，不改变跟踪状态
    backend.solver->solve(armor);
    out << (first ? "" : ",") << "{\"xyz\":";
    write_vector(out, armor.xyz_in_world);
    out << ",\"yaw\":" << armor.ypr_in_world[0] << '}';
    first = false;
  }
  const char * modes[] = {"none", "straight", "spin"};
  const bool aim_valid = !targets.empty() && backend.aimer->debug_aim_point.valid;
  out << "],\"select_mode\":\""
      << (targets.empty() ? "none" : modes[static_cast<int>(backend.aimer->select_mode)])
      << "\",\"aim_point\":";
  if (aim_valid) {
    write_vector(out, backend.aimer->debug_aim_point.xyza);
  } else {
    out << "null";
  }
  out << ",\"gimbal\":[" << gimbal_pos[0] << ',' << gimbal_pos[1] << "],\"bullet_speed\":"
      << bullet_speed << ",\"command\":{\"control\":" << (command.control ? "true" : "false")
      << ",\"shoot\":" << (command.shoot ? "true" : "false") << ",\"yaw\":" << command.yaw
      << ",\"pitch\":" << command.pitch << "}}";
  return out.str();
}
}  // namespace

int main()
{
  Backend backend;
  for (std::string line; std::getline(std::cin, line);) {
    std::istringstream input(line);
    std::string action;
    input >> action;
    try {
      if (action == "config") {
        std::string path;
        int rebuild;
        if (!(input >> path >> rebuild)) throw std::invalid_argument("config 格式有误");
        configure(backend, path, rebuild != 0);
        std::cout << "{\"ok\":true}" << std::endl;
      } else if (action == "reset") {
        if (backend.config_path.empty()) throw std::invalid_argument("尚未加载配置");
        configure(backend, backend.config_path, true);
        std::cout << "{\"ok\":true}" << std::endl;
      } else if (action == "frame") {
        if (!backend.tracker) throw std::invalid_argument("尚未加载配置");
        std::cout << frame(backend, input) << std::endl;
      } else {
        throw std::invalid_argument("未知命令");
      }
    } catch (const std::exception & error) {
      std::cout << "{\"error\":\"" << escape(error.what()) << "\"}" << std::endl;
    }
  }
}
