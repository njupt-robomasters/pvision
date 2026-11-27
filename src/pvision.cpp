#include <fmt/core.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <memory>
#include <mutex>
#include <thread>
#include <nlohmann/json.hpp>
#include <opencv2/opencv.hpp>
#include <optional>

#include "io/camera.hpp"
#include "io/minipc/minipc_io.hpp"
#include "tasks/auto_aim/backend.hpp"
#include "tasks/auto_aim/yolo.hpp"
#include "tools/debug_link.hpp"
#include "tools/exiter.hpp"
#include "tools/logger.hpp"
#include "tools/math_tools.hpp"
#include "tools/yaml.hpp"

using namespace std::chrono;
using nlohmann::json;

// 哨兵自瞄：视觉 <-> 下位机走 CherryUSB CDC（协议见 docs/protocol.md）。
// 网页调试台通过 tools::DebugLink（Unix 域套接字 debug_socket）读取遥测、画面并下发调参命令；
// 没有调试台连接时只跑自瞄，不编码图像、不组织遥测。

const std::string keys =
  "{help h usage ? |                     | 输出命令行参数说明}"
  "{@config-path   | configs/real.yaml | 位置参数，yaml 配置文件路径 }";

namespace
{
constexpr double RAD2DEG = 57.29577951308232;
constexpr double DEG2RAD = 1 / RAD2DEG;

// 云台响应测试：在测试开始时的姿态上叠加方波或正弦，一直摆动到停止，测试期间强制不开火
// 主循环与 200 Hz 姿态推送线程同时访问，字段一律走锁
struct GimbalTest
{
  std::mutex mutex;
  bool active = false;
  std::string mode, axis;
  double amplitude = 0, frequency = 1.0;
  double base_yaw = 0, base_pitch = 0;
  steady_clock::time_point start;
  Eigen::Matrix3d R_gimbal2imubody = Eigen::Matrix3d::Identity();

  bool running()
  {
    std::lock_guard<std::mutex> lock(mutex);
    return active;
  }

  void stop()
  {
    std::lock_guard<std::mutex> lock(mutex);
    active = false;
  }

  void begin(const std::string & mode_, const std::string & axis_, double amplitude_, double frequency_,
    double yaw, double pitch, const Eigen::Matrix3d & R_g2i)
  {
    std::lock_guard<std::mutex> lock(mutex);
    mode = mode_;
    axis = axis_;
    amplitude = amplitude_;
    frequency = frequency_;
    base_yaw = yaw;
    base_pitch = pitch;
    R_gimbal2imubody = R_g2i;
    start = steady_clock::now();
    active = true;
  }

  Eigen::Matrix3d gimbal2imubody()
  {
    std::lock_guard<std::mutex> lock(mutex);
    return R_gimbal2imubody;
  }

  // 返回该时刻的设定角（rad）；点停止才结束
  std::optional<std::pair<double, double>> setpoint(steady_clock::time_point now)
  {
    std::lock_guard<std::mutex> lock(mutex);
    if (!active) return std::nullopt;
    const double t = tools::delta_time(now, start);
    double signal;
    if (mode == "square") {
      // 方波：前半周期 +幅度，后半周期 -幅度，起始即跳变，便于看纯延迟
      const double phase = std::fmod(t * frequency, 1.0);
      signal = amplitude * (phase < 0.5 ? 1.0 : -1.0);
    } else {
      signal = amplitude * std::sin(2 * M_PI * frequency * t);
    }
    if (axis == "yaw") return std::make_pair(tools::limit_rad(base_yaw + signal), base_pitch);
    return std::make_pair(base_yaw, base_pitch + signal);
  }
};

json armor_json(const auto_aim::Armor & armor)
{
  auto points = json::array();
  for (const auto & p : armor.points) points.push_back({p.x, p.y});
  // 传统方法纠正成功时 points 是矫正后角点，points_raw 是网络原始角点，网页两者都画
  auto points_raw = json::array();
  for (const auto & p : armor.points_raw) points_raw.push_back({p.x, p.y});
  return {
    {"color", auto_aim::COLORS[armor.color]},
    {"name", auto_aim::ARMOR_NAMES[armor.name]},
    {"type", auto_aim::ARMOR_TYPES[armor.type]},
    {"confidence", armor.confidence},
    {"points", points},
    {"points_raw", points_raw},
    // 静态 PnP，不依赖 IMU：相机光学系（x 右 y 下 z 前，m）与云台系角度（deg）
    {"xyz_camera", {armor.xyz_in_camera.x(), armor.xyz_in_camera.y(), armor.xyz_in_camera.z()}},
    {"distance", armor.xyz_in_camera.norm()},
    {"ypr_gimbal_deg",
     {armor.ypr_in_gimbal[0] * RAD2DEG, armor.ypr_in_gimbal[1] * RAD2DEG,
      armor.ypr_in_gimbal[2] * RAD2DEG}},
  };
}

std::vector<unsigned char> encode(const cv::Mat & img, const std::string & ext, int quality)
{
  std::vector<unsigned char> bytes;
  std::vector<int> params;
  if (ext == ".jpg") params = {cv::IMWRITE_JPEG_QUALITY, quality};
  cv::imencode(ext, img, bytes, params);
  return bytes;
}

// 相机参数只在构造时写进设备：曝光、增益、分辨率等任一项变化都要重开相机才生效
std::string camera_signature(const YAML::Node & config)
{
  static const char * KEYS[] = {"camera_name", "exposure_ms", "gain", "vid_pid", "rotate_180",
                                "video_path", "usb_device", "image_width", "image_height",
                                "usb_frame_rate", "usb_exposure", "usb_gamma", "usb_gain"};
  std::string signature;
  for (const auto * key : KEYS) {
    signature += key;
    signature += '=';
    if (config[key]) signature += YAML::Dump(config[key]);
    signature += ';';
  }
  return signature;
}
}  // namespace

int main(int argc, char * argv[])
{
  tools::Exiter exiter;

  cv::CommandLineParser cli(argc, argv, keys);
  if (cli.has("help")) {
    cli.printMessage();
    return 0;
  }
  const auto config_path = cli.get<std::string>(0);
  auto yaml = tools::load(config_path);
  const auto config_enemy = yaml["enemy_color"].as<std::string>() == "red"
                              ? auto_aim::Color::red
                              : auto_aim::Color::blue;
  const double fx = yaml["camera_matrix"].as<std::vector<double>>().at(0);

  io::MinipcIO minipc(config_path);
  auto camera = std::make_unique<io::Camera>(config_path);
  std::string camera_sig = camera_signature(yaml);
  auto yolo = std::make_unique<auto_aim::YOLO>(config_path);
  auto_aim::Backend backend(config_path);
  tools::DebugLink link(yaml["debug_socket"].as<std::string>());

  // 网页调试台的会话状态，断开连接后恢复默认
  std::optional<auto_aim::Color> web_enemy;
  bool stream_image = false, flow_enabled = false;
  double stream_fps = 10, stream_scale = 0.5, stream_bitrate = 2000;  // bitrate 单位 kbps
  int stream_quality = 80;  // 由目标码率自适应出来，网页不再直接给质量
  bool capture_pending = false;
  json capture_request;
  GimbalTest test;
  auto last_image = steady_clock::now();
  cv::Mat previous_gray;
  bool was_connected = false;

  cv::Mat img;
  steady_clock::time_point t;
  auto last_frame = steady_clock::now();
  auto last_log = steady_clock::now();
  double fps = 0;

  // 云台响应用 200 Hz 姿态：主循环跟着相机走（曝光 30 ms 时每秒只有 30 个点），
  // 测试期间单开一路按 IMU 上报速率把云台姿态与设定角发给网页，时间戳与图像同一时钟。
  // 网页按时间对齐画面与姿态算延迟，所以这里的 t 必须是采样这一刻的 steady_clock。
  std::thread pose_thread([&] {
    Eigen::Vector4d last{0, 0, 0, 0};
    while (!exiter.exit()) {
      if (!test.running() || !link.connected()) {
        last = Eigen::Vector4d::Zero();
        std::this_thread::sleep_for(milliseconds(8));
        continue;
      }
      const auto now = steady_clock::now();
      const auto q = minipc.q();
      const Eigen::Vector4d raw{q.w(), q.x(), q.y(), q.z()};
      // 串口还没来新样本时不要重复发：重复点的差分是 0 rad/s，会把相关性拉偏
      if ((raw - last).cwiseAbs().maxCoeff() == 0.0) {
        std::this_thread::sleep_for(milliseconds(1));
        continue;
      }
      last = raw;
      const auto R_g2i = test.gimbal2imubody();
      const Eigen::Matrix3d R = R_g2i.transpose() * q.normalized().toRotationMatrix() * R_g2i;
      const auto ypr = tools::eulers(R, 2, 1, 0);
      json message = {{"type", "imu"},
                      {"t", duration<double>(now.time_since_epoch()).count()},
                      {"pose_rad", {ypr[0], ypr[1]}}};
      const auto setpoint = test.setpoint(now);
      if (setpoint) message["setpoint_rad"] = json::array({setpoint->first, setpoint->second});
      link.send(message);
      std::this_thread::sleep_for(milliseconds(2));
    }
  });

  while (!exiter.exit()) {
    // ---- 调试台命令 ----
    // 放在取帧之前：相机未就绪时也能从网页下发调参、抓拍等命令
    if (was_connected && !link.connected()) {
      web_enemy.reset();
      stream_image = flow_enabled = capture_pending = false;
      test.stop();
    }
    was_connected = link.connected();
    for (auto & message : link.poll()) {
      const auto cmd = message.value("cmd", "");
      json ack = {{"type", "ack"}, {"cmd", cmd}, {"id", message.value("id", 0)}, {"ok", true}};
      try {
        if (cmd == "stream") {
          stream_image = message.at("image").get<bool>();
          stream_fps = std::clamp(message.value("fps", 10.0), 1.0, 120.0);
          stream_scale = std::clamp(message.value("scale", 0.5), 0.1, 1.0);
          // 目标码率：质量由每帧字节预算自适应，网页只需要说想要多少带宽
          stream_bitrate = std::clamp(message.value("bitrate", 2000.0), 100.0, 20000.0);
          flow_enabled = message.value("flow", false);
        } else if (cmd == "log") {
          // 系统设置下发日志级别：立即改 spdlog 级别，文件与控制台同时生效
          const auto level = message.at("level").get<std::string>();
          tools::logger()->set_level(spdlog::level::from_str(level));
          tools::logger()->info("[log] 日志级别设为 {}", level);
        } else if (cmd == "config") {
          const auto path = message.at("path").get<std::string>();
          backend.configure(path, message.value("rebuild", false));
          // 串口设备改了就地重开，不必重启服务
          const auto config = tools::load(path);
          const auto port =
            config["com_port"] ? config["com_port"].as<std::string>() : std::string("/dev/c_board");
          minipc.set_port(port);
          // 曝光、增益、分辨率这类相机参数只在构造时写进设备，变了就地重开相机，网页应用后立刻生效
          const auto next_sig = camera_signature(config);
          if (next_sig != camera_sig) {
            camera_sig = next_sig;
            camera.reset();
            camera = std::make_unique<io::Camera>(path);
            tools::logger()->info("[camera] 相机参数变化，已按新配置重开");
          }
        } else if (cmd == "detector") {
          // 识别参数（模型、设备、阈值、ROI）；相机参数变化时同时重开相机
          auto next = std::make_unique<auto_aim::YOLO>(message.at("path").get<std::string>());
          if (message.value("camera", false)) {
            const auto path = message.at("path").get<std::string>();
            camera_sig = camera_signature(tools::load(path));
            camera.reset();
            camera = std::make_unique<io::Camera>(path);
          }
          yolo = std::move(next);
          ack["device"] = yolo->device();
        } else if (cmd == "enemy_color") {
          const auto value = message.at("value");
          if (value.is_null()) {
            web_enemy.reset();
          } else {
            web_enemy = value.get<std::string>() == "red" ? auto_aim::Color::red
                                                          : auto_aim::Color::blue;
          }
        } else if (cmd == "capture") {
          capture_pending = true;
          capture_request = message;
        } else if (cmd == "gimbal_test") {
          const auto mode = message.at("mode").get<std::string>();
          if (mode == "off") {
            test.stop();
          } else {
            const auto axis = message.at("axis").get<std::string>();
            if ((mode != "square" && mode != "sine") || (axis != "yaw" && axis != "pitch")) {
              throw std::invalid_argument("gimbal_test needs mode square|sine and axis yaw|pitch");
            }
            const auto q = minipc.q();
            auto_aim::Solver probe = backend.solver();
            probe.set_R_gimbal2world(q);
            const auto ypr = tools::eulers(probe.R_gimbal2world(), 2, 1, 0);
            // 姿态推送线程用同一套安装矩阵把四元数换成云台角，测试期间保持一致
            const auto data = tools::load(config_path)["R_gimbal2imubody"].as<std::vector<double>>();
            const Eigen::Matrix3d R_g2i = Eigen::Matrix<double, 3, 3, Eigen::RowMajor>(data.data());
            test.begin(mode, axis,
              std::clamp(message.at("amplitude_deg").get<double>(), -30.0, 30.0) * DEG2RAD,
              std::clamp(message.value("frequency_hz", 1.0), 0.05, 20.0), ypr[0], ypr[1], R_g2i);
          }
        } else {
          throw std::invalid_argument("unknown cmd: " + cmd);
        }
      } catch (const std::exception & error) {
        ack["ok"] = false;
        ack["error"] = error.what();
      }
      link.send(ack);
    }

    if (!camera->read(img, t)) {
      // 相机未就绪（无相机或断连）：让出 CPU，回到循环顶部检查退出信号
      std::this_thread::sleep_for(milliseconds(20));
      continue;
    }
    const auto loop_start = steady_clock::now();

    // ---- 自瞄 ----
    const auto q = minipc.q();
    const bool protocol = minipc.connected();
    // 颜色优先级：下位机在线时听协议，其次网页设置，最后配置文件
    auto_aim::Color enemy = config_enemy;
    std::string color_source = "config";
    if (protocol) {
      enemy = minipc.is_red() ? auto_aim::Color::blue : auto_aim::Color::red;
      color_source = "protocol";
    } else if (web_enemy) {
      enemy = *web_enemy;
      color_source = "web";
    }

    auto armors = yolo->detect(img);
    const double infer_ms = yolo->last_infer_ms();
    // 下位机 100 ms 无上行帧（MinipcIO::connected）时停自瞄，只下发不控制、不开火
    io::Command command{};
    if (protocol) command = backend.step(armors, t, q, minipc.bullet_speed(), enemy, true);

    const auto test_setpoint = test.setpoint(steady_clock::now());
    if (test_setpoint) command = {true, false, test_setpoint->first, test_setpoint->second};
    command = io::sanitize(command);
    const double distance = backend.debug()["target"].is_null()
                              ? 0.0
                              : backend.debug()["target"]["distance_m"].get<double>();
    minipc.send_auto_aim(
      command.control, command.yaw * RAD2DEG, command.pitch * RAD2DEG, command.shoot, distance);

    const auto now = steady_clock::now();
    fps = 0.9 * fps + 0.1 / std::max(1e-4, tools::delta_time(now, last_frame));
    last_frame = now;

    // ---- 调试台遥测（仅在连接时组织）----
    if (link.connected()) {
      const double stamp = duration<double>(t.time_since_epoch()).count();
      auto armor_list = json::array();
      for (auto armor : armors) {
        backend.solver().solve(armor);
        armor_list.push_back(armor_json(armor));
      }
      const auto ypr = tools::eulers(backend.solver().R_gimbal2world(), 2, 1, 0);
      // 目标整车的预测几何：EKF 估计的四块装甲板按世界位姿投回图像，网页直接画框
      json predicted = json::array();
      const auto & target = backend.debug()["target"];
      if (!target.is_null()) {
        auto name = auto_aim::sentry;
        for (size_t i = 0; i < auto_aim::ARMOR_NAMES.size(); i++) {
          if (auto_aim::ARMOR_NAMES[i] == target["name"].get<std::string>()) {
            name = static_cast<auto_aim::ArmorName>(i);
          }
        }
        const auto type = name == auto_aim::one ? auto_aim::big : auto_aim::small;
        for (const auto & plate : target["armors"]) {
          const Eigen::Vector3d xyz{
            plate[0].get<double>(), plate[1].get<double>(), plate[2].get<double>()};
          const auto pixels =
            backend.solver().reproject_armor(xyz, plate[3].get<double>(), type, name);
          if (pixels.size() != 4) continue;
          json quad = json::array();
          for (const auto & p : pixels) quad.push_back({p.x, p.y});
          predicted.push_back(quad);
        }
      }
      json frame = {
        {"type", "frame"},
        {"t", stamp},
        {"fps", fps},
        {"infer_ms", infer_ms},
        {"loop_ms", tools::delta_time(now, loop_start) * 1e3},
        {"image_size", {img.cols, img.rows}},
        {"device", yolo->device()},
        {"config_path", config_path},
        {"protocol_connected", protocol},
        {"link_hz", minipc.rx_hz()},
        {"is_red", minipc.is_red()},
        {"bullet_speed_reported", minipc.bullet_speed()},
        {"enemy_color", auto_aim::COLORS[enemy]},
        {"color_source", color_source},
        {"q_wxyz", {q.w(), q.x(), q.y(), q.z()}},
        {"gimbal_ypr_deg", {ypr[0] * RAD2DEG, ypr[1] * RAD2DEG, ypr[2] * RAD2DEG}},
        {"armors", armor_list},
        {"predicted_armors", predicted},
        {"backend", backend.debug()},
        {"sent",
         {{"control", command.control},
          {"shoot", command.shoot},
          {"yaw", command.yaw},
          {"pitch", command.pitch}}},
        {"test", test.running() ? json{{"mode", test.mode}, {"axis", test.axis}} : json(nullptr)},
      };
      // 画面运动（相位相关，160 px 宽灰度图）：用于画面与 IMU 的时间对齐
      if (flow_enabled && !img.empty()) {
        cv::Mat gray;
        cv::resize(img, gray, {160, img.rows * 160 / img.cols});
        cv::cvtColor(gray, gray, cv::COLOR_BGR2GRAY);
        gray.convertTo(gray, CV_32F);
        if (!previous_gray.empty() && previous_gray.size() == gray.size()) {
          const auto shift = cv::phaseCorrelate(previous_gray, gray);
          const double pixel = static_cast<double>(img.cols) / 160;
          // 画面右移对应云台左转：换算为角增量（rad），与 IMU yaw/pitch 增量同号
          frame["flow_rad"] = {std::atan(shift.x * pixel / fx), -std::atan(shift.y * pixel / fx)};
        }
        previous_gray = gray;
      } else {
        previous_gray.release();
      }
      link.send(frame);

      if (stream_image && tools::delta_time(now, last_image) >= 1.0 / stream_fps && !img.empty()) {
        last_image = now;
        cv::Mat small;
        cv::resize(img, small, {}, stream_scale, stream_scale, cv::INTER_AREA);
        auto bytes = encode(small, ".jpg", stream_quality);
        // 按目标码率调 JPEG 质量：下一帧生效，波动在一两帧内收敛，不用网页手工试质量
        const double budget = stream_bitrate * 1000.0 / 8.0 / std::max(1.0, stream_fps);
        if (static_cast<double>(bytes.size()) > budget * 1.1) {
          stream_quality = std::max(30, stream_quality - 4);
        } else if (static_cast<double>(bytes.size()) < budget * 0.7) {
          stream_quality = std::min(95, stream_quality + 2);
        }
        link.send({{"type", "image"}, {"t", stamp}, {"scale", stream_scale}}, bytes);
      }
      if (capture_pending && !img.empty()) {
        // 标定抓拍：原图无损 PNG + 同帧四元数
        capture_pending = false;
        link.send(
          {{"type", "capture"},
           {"id", capture_request.value("id", 0)},
           {"t", stamp},
           {"q_wxyz", {q.w(), q.x(), q.y(), q.z()}}},
          encode(img, ".png", 0));
      }
    }

    if (tools::delta_time(now, last_log) >= 1.0) {
      last_log = now;
      tools::logger()->info(
        "[aim] fps={:.0f} infer={:.1f}ms device={} conn={} red={} bullet={:.1f} armors={} "
        "state={} detect={} fire={} yaw={:.2f} pitch={:.2f}",
        fps, infer_ms, yolo->device(), protocol, minipc.is_red(), minipc.bullet_speed(),
        armors.size(), backend.debug()["state"].get<std::string>(), command.control,
        command.shoot, command.yaw * RAD2DEG, command.pitch * RAD2DEG);
    }
  }

  pose_thread.join();
  return 0;
}
