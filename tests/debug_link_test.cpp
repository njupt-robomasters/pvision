// DebugLink 自检：Unix 域套接字的命令上行、遥测下行，以及套接字文件的占用与清理。
// 不需要车端硬件，ctest 直接跑；路径用 /tmp 下的临时文件。

#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <chrono>
#include <cstring>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>

#include "tools/debug_link.hpp"

namespace
{
constexpr auto TIMEOUT = std::chrono::seconds(3);

std::string socket_path()
{
  return "/tmp/pvision_debug_link_test_" + std::to_string(::getpid()) + ".sock";
}

int connect_client(const std::string & path)
{
  const int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) throw std::runtime_error("cannot create client socket");
  sockaddr_un address{};
  address.sun_family = AF_UNIX;
  std::memcpy(address.sun_path, path.c_str(), path.size() + 1);
  if (::connect(fd, reinterpret_cast<const sockaddr *>(&address), sizeof(address)) != 0) {
    ::close(fd);
    throw std::runtime_error("cannot connect " + path);
  }
  return fd;
}

void write_line(int fd, const std::string & line)
{
  const auto text = line + "\n";
  if (::send(fd, text.data(), text.size(), MSG_NOSIGNAL) != static_cast<ssize_t>(text.size()))
    throw std::runtime_error("send failed");
}

std::string read_line(int fd)
{
  std::string line;
  const auto deadline = std::chrono::steady_clock::now() + TIMEOUT;
  while (line.find('\n') == std::string::npos) {
    const auto remaining =
      std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now())
        .count();
    if (remaining <= 0) throw std::runtime_error("read timeout");
    pollfd ready{fd, POLLIN, 0};
    if (::poll(&ready, 1, static_cast<int>(remaining)) <= 0) continue;
    char buffer[4096];
    const auto size = ::recv(fd, buffer, sizeof(buffer), 0);
    if (size <= 0) throw std::runtime_error("connection closed");
    line.append(buffer, static_cast<std::size_t>(size));
  }
  return line.substr(0, line.find('\n'));
}

// 等到条件成立，最长 TIMEOUT
template <typename Predicate>
bool eventually(Predicate predicate)
{
  const auto deadline = std::chrono::steady_clock::now() + TIMEOUT;
  while (std::chrono::steady_clock::now() < deadline) {
    if (predicate()) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  return false;
}

bool exists(const std::string & path) { return ::access(path.c_str(), F_OK) == 0; }

int failures = 0;

void check(bool ok, const char * name)
{
  std::cout << (ok ? "ok   " : "FAIL ") << name << '\n';
  if (!ok) ++failures;
}
}  // namespace

int main()
{
  const auto path = socket_path();
  ::unlink(path.c_str());

  {
    tools::DebugLink link(path);
    check(exists(path), "构造后套接字文件存在");
    check(!link.connected(), "没有客户端时 connected() 为 false");

    // 同一路径已有实例在跑时不能再绑，避免把在用链路截断
    bool refused = false;
    try {
      tools::DebugLink second(path);
    } catch (const std::runtime_error &) {
      refused = true;
    }
    check(refused, "路径被占用时第二个实例构造失败");

    const int client = connect_client(path);
    check(eventually([&] { return link.connected(); }), "客户端连接后 connected() 为 true");

    write_line(client, R"({"cmd":"hello","id":7})");
    std::vector<nlohmann::json> commands;
    check(eventually([&] { return !(commands = link.poll()).empty(); }), "命令上行到 poll()");
    check(
      !commands.empty() && commands.front()["cmd"] == "hello" && commands.front()["id"] == 7,
      "命令内容与 id 正确");

    link.send(nlohmann::json{{"type", "frame"}, {"fps", 249}});
    check(read_line(client) == R"({"fps":249,"type":"frame"})", "遥测下行到客户端");

    // 附件：JSON 声明 bytes，二进制紧跟其后
    link.send(nlohmann::json{{"type", "image"}}, std::vector<unsigned char>{1, 2, 3});
    const auto header = read_line(client);
    check(header.find(R"("bytes":3)") != std::string::npos, "附件声明 bytes 长度");

    ::close(client);
    check(eventually([&] { return !link.connected(); }), "客户端断开后 connected() 复位");
  }
  check(!exists(path), "析构后套接字文件删除");

  // 上次异常退出留下的普通文件同路径：确认能被清理并重新绑定
  {
    std::ofstream(path) << "stale";
    tools::DebugLink link(path);
    check(exists(path), "残留文件被清理后可重新绑定");
  }

  std::cout << (failures ? "DebugLink 自检失败\n" : "DebugLink 自检通过\n");
  return failures ? 1 : 0;
}
