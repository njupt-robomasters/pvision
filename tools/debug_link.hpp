#ifndef TOOLS__DEBUG_LINK_HPP
#define TOOLS__DEBUG_LINK_HPP

#include <atomic>
#include <deque>
#include <mutex>
#include <nlohmann/json.hpp>
#include <string>
#include <thread>
#include <vector>

namespace tools
{
// 车端与网页调试台（web/serve.py）之间的本机链路：Unix 域套接字，不开网络端口，同时只接一个客户端。
// 套接字文件由本类创建并在析构时删除；路径已被在跑的实例占用时构造失败。
// 消息为一行 JSON；二进制附件（JPEG/PNG）紧跟在声明了 "bytes" 字段的 JSON 行之后。
// 发送走独立线程和有界队列，主循环永不阻塞；没有客户端时 connected() 为 false，调用方应跳过编码。
class DebugLink
{
public:
  explicit DebugLink(const std::string & path);
  ~DebugLink();

  bool connected() const { return client_ >= 0; }

  void send(const nlohmann::json & message);
  // 附件：message 会自动补上 "bytes" 字段
  void send(nlohmann::json message, std::vector<unsigned char> payload);

  // 取走已收到的命令（每条为一个 JSON 对象）
  std::vector<nlohmann::json> poll();

private:
  struct Outgoing
  {
    std::string header;
    std::vector<unsigned char> payload;
    bool droppable;
  };

  std::string path_;
  int server_ = -1;
  std::atomic<int> client_{-1};
  std::atomic<bool> quit_{false};
  std::thread reader_, writer_;
  std::mutex mutex_;
  std::deque<Outgoing> outgoing_;
  std::vector<nlohmann::json> incoming_;

  void read_loop();
  void write_loop();
  void drop_client();
};

}  // namespace tools

#endif  // TOOLS__DEBUG_LINK_HPP
