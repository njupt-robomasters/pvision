#include "exiter.hpp"

#include <csignal>
#include <cstdlib>
#include <stdexcept>

namespace tools
{
namespace
{
volatile std::sig_atomic_t received_ = 0;
bool inited_ = false;

void on_signal(int sig)
{
  // 第一次信号走正常析构退出；再次收到说明主循环卡在阻塞调用里，直接结束进程
  if (++received_ > 1) std::_Exit(128 + sig);
}
}  // namespace

Exiter::Exiter()
{
  if (inited_) throw std::runtime_error("Multiple Exiter instances!");
  std::signal(SIGINT, on_signal);
  // 同时处理 SIGTERM，保证 timeout / systemctl stop 能走正常析构，避免相机等设备未关闭
  std::signal(SIGTERM, on_signal);
  inited_ = true;
}

bool Exiter::exit() const { return received_ > 0; }

}  // namespace tools
