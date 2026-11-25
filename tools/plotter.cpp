#include "plotter.hpp"

#include <arpa/inet.h>   // htons, inet_addr
#include <sys/socket.h>  // socket, sendto
#include <unistd.h>      // close
#include <yaml-cpp/yaml.h>

#include <stdexcept>

namespace tools
{
Plotter Plotter::from_config(const YAML::Node & runtime, const std::string & profile_path)
{
  auto host = runtime["plotter_host"].as<std::string>("127.0.0.1");
  auto port = runtime["plotter_port"].as<int>(9870);
  if (!profile_path.empty()) {
    const auto profile = YAML::LoadFile(profile_path);
    host = profile["plotter_host"].as<std::string>();
    port = profile["plotter_port"].as<int>();
  }
  in_addr address{};
  if (inet_pton(AF_INET, host.c_str(), &address) != 1 || port < 1 || port > 65535) {
    throw std::invalid_argument("遥测配置需要有效的 IPv4 目的地址和 1 至 65535 的端口");
  }
  return Plotter(host, static_cast<uint16_t>(port));
}

Plotter::Plotter(std::string host, uint16_t port)
{
  socket_ = ::socket(AF_INET, SOCK_DGRAM, 0);

  destination_.sin_family = AF_INET;
  destination_.sin_port = ::htons(port);
  destination_.sin_addr.s_addr = ::inet_addr(host.c_str());
}

Plotter::~Plotter() { ::close(socket_); }

void Plotter::plot(const nlohmann::json & json)
{
  std::lock_guard<std::mutex> lock(mutex_);
  auto data = json.dump();
  ::sendto(
    socket_, data.c_str(), data.length(), 0, reinterpret_cast<sockaddr *>(&destination_),
    sizeof(destination_));
}

}  // namespace tools
