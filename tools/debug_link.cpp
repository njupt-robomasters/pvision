#include "debug_link.hpp"

#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <cerrno>
#include <chrono>
#include <cstring>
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

sockaddr_un address_of(const std::string & path)
{
  sockaddr_un address{};
  address.sun_family = AF_UNIX;
  std::memcpy(address.sun_path, path.c_str(), path.size() + 1);
  return address;
}

// 套接字文件还在但没人应答时是上次异常退出的残留，可以删掉重用
bool in_use(const std::string & path)
{
  const int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return true;
  const auto address = address_of(path);
  const bool alive =
    ::connect(fd, reinterpret_cast<const sockaddr *>(&address), sizeof(address)) == 0;
  ::close(fd);
  return alive;
}
}  // namespace

DebugLink::DebugLink(const std::string & path) : path_(path)
{
  if (path.empty()) throw std::invalid_argument("debug_socket path is empty");
  if (path.size() >= sizeof(sockaddr_un::sun_path))
    throw std::invalid_argument("debug_socket path too long (max 107 bytes)");
  const auto address = address_of(path);
  for (int attempt = 0; attempt < 2; ++attempt) {
    server_ = ::socket(AF_UNIX, SOCK_STREAM, 0);
    if (server_ < 0) throw std::runtime_error("DebugLink: cannot create socket");
    if (::bind(server_, reinterpret_cast<const sockaddr *>(&address), sizeof(address)) == 0) break;
    const int error = errno;
    ::close(server_);
    server_ = -1;
    // 只有确认残留才删除；有实例在跑时直接报错，避免把别人的链路截断
    if (error != EADDRINUSE || in_use(path))
      throw std::runtime_error(
        "DebugLink: cannot bind " + path + " (" + std::strerror(error) + ")");
    ::unlink(path.c_str());
    tools::logger()->warn("[DebugLink] 清理残留套接字 {}", path);
  }
  if (server_ < 0) throw std::runtime_error("DebugLink: cannot bind " + path);
  ::chmod(path.c_str(), 0600);
  if (::listen(server_, 1) != 0) {
    ::close(server_);
    ::unlink(path.c_str());
    throw std::runtime_error("DebugLink: cannot listen on " + path);
  }
  tools::logger()->info("[DebugLink] listening on {}", path);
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
  ::unlink(path_.c_str());
}

void DebugLink::drop_client()
{
  const int fd = client_.exchange(-1);
  if (fd >= 0) {
    ::shutdown(fd, SHUT_RDWR);
    ::close(fd);
    // 网页按需连接，空闲即断，这条只在日志文件里留痕，不打到控制台
    tools::logger()->debug("[DebugLink] client disconnected");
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
      buffer.clear();
      client_ = fd;
      tools::logger()->debug("[DebugLink] client connected");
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
