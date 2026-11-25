#include "debug_link.hpp"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <chrono>
#include <stdexcept>
#include <thread>

#include "tools/logger.hpp"

namespace tools
{
namespace
{
constexpr std::size_t MAX_QUEUE = 16;          // 待发消息上限，超出丢弃最旧的可丢弃消息
constexpr std::size_t MAX_LINE = 64 * 1024;    // 单条命令上限

bool write_all(int fd, const void * data, std::size_t size)
{
  auto bytes = static_cast<const char *>(data);
  while (size > 0) {
    const auto sent = ::send(fd, bytes, size, MSG_NOSIGNAL);
    if (sent <= 0) return false;
    bytes += sent;
    size -= static_cast<std::size_t>(sent);
  }
  return true;
}
}  // namespace

DebugLink::DebugLink(int port)
{
  if (port < 1 || port > 65535) throw std::invalid_argument("debug_port must be 1..65535");
  server_ = ::socket(AF_INET, SOCK_STREAM, 0);
  int reuse = 1;
  ::setsockopt(server_, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_port = htons(static_cast<uint16_t>(port));
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  // 旧进程退出需要时间释放端口，最多重试 10 次（每次 500ms）
  constexpr int MAX_RETRIES = 10;
  bool bound = false;
  for (int i = 0; i < MAX_RETRIES; ++i) {
    if (::bind(server_, reinterpret_cast<sockaddr *>(&address), sizeof(address)) == 0) {
      bound = true;
      break;
    }
    if (i == 0)
      tools::logger()->warn("[DebugLink] 端口 {} 被占用，等待释放...", port);
    std::this_thread::sleep_for(std::chrono::milliseconds(500));
  }
  if (!bound || ::listen(server_, 1) != 0) {
    ::close(server_);
    throw std::runtime_error("DebugLink: cannot listen on 127.0.0.1:" + std::to_string(port));
  }
  tools::logger()->info("[DebugLink] listening on 127.0.0.1:{}", port);
  reader_ = std::thread([this] { read_loop(); });
  writer_ = std::thread([this] { write_loop(); });
}

DebugLink::~DebugLink()
{
  quit_ = true;
  drop_client();
  ::shutdown(server_, SHUT_RDWR);
  ::close(server_);
  if (reader_.joinable()) reader_.join();
  if (writer_.joinable()) writer_.join();
}

void DebugLink::drop_client()
{
  const int fd = client_.exchange(-1);
  if (fd >= 0) {
    ::shutdown(fd, SHUT_RDWR);
    ::close(fd);
    tools::logger()->info("[DebugLink] client disconnected");
  }
  std::lock_guard<std::mutex> lock(mutex_);
  outgoing_.clear();
}

void DebugLink::send(const nlohmann::json & message)
{
  if (!connected()) return;
  std::lock_guard<std::mutex> lock(mutex_);
  if (outgoing_.size() >= MAX_QUEUE) {
    // 优先丢最旧的遥测帧；应答和抓拍结果保留
    for (auto it = outgoing_.begin(); it != outgoing_.end(); ++it) {
      if (it->droppable) {
        outgoing_.erase(it);
        break;
      }
    }
    if (outgoing_.size() >= MAX_QUEUE) return;
  }
  const bool droppable = message.value("type", "") == "frame";
  outgoing_.push_back({message.dump() + "\n", {}, droppable});
}

void DebugLink::send(nlohmann::json message, std::vector<unsigned char> payload)
{
  if (!connected()) return;
  message["bytes"] = payload.size();
  std::lock_guard<std::mutex> lock(mutex_);
  const bool droppable = message.value("type", "") == "image";
  if (outgoing_.size() >= MAX_QUEUE && droppable) return;
  outgoing_.push_back({message.dump() + "\n", std::move(payload), droppable});
}

std::vector<nlohmann::json> DebugLink::poll()
{
  std::lock_guard<std::mutex> lock(mutex_);
  std::vector<nlohmann::json> result;
  result.swap(incoming_);
  return result;
}

void DebugLink::read_loop()
{
  std::string buffer;
  char chunk[4096];
  while (!quit_) {
    if (client_ < 0) {
      pollfd waiting{server_, POLLIN, 0};
      if (::poll(&waiting, 1, 200) <= 0) continue;
      const int fd = ::accept(server_, nullptr, nullptr);
      if (fd < 0) continue;
      int nodelay = 1;
      ::setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
      buffer.clear();
      client_ = fd;
      tools::logger()->info("[DebugLink] client connected");
      continue;
    }
    pollfd readable{client_, POLLIN, 0};
    if (::poll(&readable, 1, 200) <= 0) continue;
    const auto size = ::recv(client_, chunk, sizeof(chunk), 0);
    if (size <= 0) {
      drop_client();
      continue;
    }
    buffer.append(chunk, static_cast<std::size_t>(size));
    for (auto end = buffer.find('\n'); end != std::string::npos; end = buffer.find('\n')) {
      const auto line = buffer.substr(0, end);
      buffer.erase(0, end + 1);
      try {
        auto message = nlohmann::json::parse(line);
        if (!message.is_object()) throw std::invalid_argument("not an object");
        std::lock_guard<std::mutex> lock(mutex_);
        incoming_.push_back(std::move(message));
      } catch (const std::exception & error) {
        tools::logger()->warn("[DebugLink] bad command: {}", error.what());
      }
    }
    if (buffer.size() > MAX_LINE) drop_client();
  }
}

void DebugLink::write_loop()
{
  while (!quit_) {
    Outgoing message;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (!outgoing_.empty()) {
        message = std::move(outgoing_.front());
        outgoing_.pop_front();
      }
    }
    if (message.header.empty()) {
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
      continue;
    }
    const int fd = client_;
    if (fd < 0) continue;
    if (!write_all(fd, message.header.data(), message.header.size()) ||
        (!message.payload.empty() && !write_all(fd, message.payload.data(), message.payload.size()))) {
      drop_client();
    }
  }
}

}  // namespace tools
