#include "logger.hpp"

#include <fmt/chrono.h>
#include <spdlog/sinks/rotating_file_sink.h>
#include <spdlog/sinks/stdout_color_sinks.h>
#include <spdlog/spdlog.h>

#include <chrono>
#include <string>

namespace tools
{
std::shared_ptr<spdlog::logger> logger_ = nullptr;

namespace
{
bool flag_off(const char * name)
{
  const char * value = std::getenv(name);
  return value && std::string(value) == "0";
}
}  // namespace

void set_logger()
{
  std::vector<spdlog::sink_ptr> sinks;
  // PVISION_LOG_FILE=0 关闭写盘（仿真推理进程用，避免每个会话建日志目录）
  if (!flag_off("PVISION_LOG_FILE")) {
    // 固定文件名 + 按大小滚动：logs/ 下只有 pvision.log（及 pvision.N.log 备份），
    // 不再每次启动新建时间戳文件，AI 和人都能直接找到当前日志
    auto file_sink = std::make_shared<spdlog::sinks::rotating_file_sink_mt>(
      "logs/pvision.log", 8 * 1024 * 1024, 5);
    file_sink->set_level(spdlog::level::debug);
    file_sink->set_pattern("[%Y-%m-%d %H:%M:%S.%e] [%l] %v");
    sinks.push_back(file_sink);
  }
  // PVISION_LOG_STDOUT=0 时改写到 stderr：仿真进程的 stdout 留给 JSON 协议
  if (flag_off("PVISION_LOG_STDOUT")) {
    auto err_sink = std::make_shared<spdlog::sinks::stderr_color_sink_mt>();
    err_sink->set_level(spdlog::level::warn);
    sinks.push_back(err_sink);
  } else {
    auto console_sink = std::make_shared<spdlog::sinks::stdout_color_sink_mt>();
    console_sink->set_level(spdlog::level::info);
    sinks.push_back(console_sink);
  }

  logger_ = std::make_shared<spdlog::logger>("", sinks.begin(), sinks.end());
  logger_->set_level(spdlog::level::debug);
  logger_->flush_on(spdlog::level::info);
}

std::shared_ptr<spdlog::logger> logger()
{
  if (!logger_) set_logger();
  return logger_;
}

}  // namespace tools
