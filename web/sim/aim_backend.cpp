// 仿真火控后端：把合成装甲角点交给车端共用的 auto_aim::Backend（tasks/auto_aim/backend.cpp），
// 与 src/pvision.cpp 走同一条 Solver -> Tracker -> Aimer/Planner -> Shooter 链路。
// stdin 每行一条命令，stdout 每行一条 JSON。
//
//   config <yaml 路径> <是否重建 Tracker 0|1> <图像宽 px> <图像高 px>
//   reset
//   frame <t_s> <qw> <qx> <qy> <qz> <弹速 m/s> <敌方 0 红|1 蓝> <n> [<颜色 id> <数字 id> <x0 y0 … x3 y3>]×n
//
// 世界系与车端相同：原点在云台中心，x 前、y 左、z 上；角度为 rad。

#include <yaml-cpp/yaml.h>

#include <chrono>
#include <iostream>
#include <list>
#include <memory>
#include <sstream>
#include <string>

#include "spdlog/sinks/stdout_color_sinks.h"
#include "tasks/auto_aim/armor_model.hpp"
#include "tasks/auto_aim/backend.hpp"
#include "tools/logger.hpp"

#include <cstdlib>

namespace
{
using Clock = std::chrono::steady_clock;

struct Session
{
  std::unique_ptr<auto_aim::Backend> backend;
  cv::Size2f image_size{1, 1};
  const Clock::time_point origin = Clock::now();
};

nlohmann::json frame(Session & session, std::istringstream & input)
{
  double seconds, bullet_speed;
  Eigen::Quaterniond q;
  int enemy, count;
  if (
    !(input >> seconds >> q.w() >> q.x() >> q.y() >> q.z() >> bullet_speed >> enemy >> count) ||
    !std::isfinite(seconds) || count < 0 || count > 16) {
    throw std::invalid_argument("frame 格式有误");
  }
  const auto t = session.origin + std::chrono::duration_cast<Clock::duration>(
                                    std::chrono::duration<double>(seconds));
  std::list<auto_aim::Armor> armors;
  for (int index = 0; index < count; ++index) {
    int color_id, num_id;
    std::vector<cv::Point2f> points(4);
    if (!(input >> color_id >> num_id)) throw std::invalid_argument("装甲格式有误");
    for (auto & point : points) {
      if (!(input >> point.x >> point.y)) throw std::invalid_argument("角点格式有误");
    }
    // 颜色 id 沿用深大模型顺序 blue, red, white, purple
    auto_aim::Armor armor(color_id, num_id, 1.0F, cv::boundingRect(points), points);
    armor.center_norm = {
      armor.center.x / session.image_size.width, armor.center.y / session.image_size.height};
    armors.push_back(armor);
  }
  // 仿真时钟与墙钟不同步，取 to_now=false：Aimer 按固定处理耗时 + 高/低速延迟外推
  const auto command = session.backend->step(
    armors, t, q, bullet_speed, enemy ? auto_aim::Color::blue : auto_aim::Color::red, false);
  auto result = session.backend->debug();
  result["command"]["control"] = command.control;
  return result;
}
}  // namespace

int main()
{
  // 仿真推理进程：stdout 专用于 JSON 协议，日志只走 stderr 且不写盘
  setenv("PVISION_LOG_FILE", "0", 0);
  setenv("PVISION_LOG_STDOUT", "0", 0);
  Session session;
  for (std::string line; std::getline(std::cin, line);) {
    std::istringstream input(line);
    std::string action;
    input >> action;
    try {
      if (action == "config") {
        std::string path;
        int rebuild;
        float width, height;
        if (!(input >> path >> rebuild >> width >> height) || width <= 0 || height <= 0) {
          throw std::invalid_argument("config 格式有误");
        }
        if (session.backend) {
          session.backend->configure(path, rebuild != 0);
        } else {
          session.backend = std::make_unique<auto_aim::Backend>(path);
        }
        session.image_size = {width, height};
        std::cout << R"({"ok":true})" << std::endl;
      } else if (action == "model") {
        // 仿真合成检测的装甲板尺寸；与 Solver 共用 armor_model.hpp，不另抄一份
        std::cout << nlohmann::json{{"lightbar_length", auto_aim::LIGHTBAR_LENGTH},
                                    {"small_armor_width", auto_aim::SMALL_ARMOR_WIDTH},
                                    {"big_armor_width", auto_aim::BIG_ARMOR_WIDTH},
                                    {"armor_tilt_rad", auto_aim::ARMOR_TILT_RAD}}
                       .dump()
                  << std::endl;
      } else if (action == "reset") {
        if (!session.backend) throw std::invalid_argument("尚未加载配置");
        session.backend->reset();
        std::cout << R"({"ok":true})" << std::endl;
      } else if (action == "frame") {
        if (!session.backend) throw std::invalid_argument("尚未加载配置");
        std::cout << frame(session, input).dump() << std::endl;
      } else {
        throw std::invalid_argument("未知命令");
      }
    } catch (const std::exception & error) {
      std::cout << nlohmann::json{{"error", error.what()}}.dump() << std::endl;
    }
  }
}
