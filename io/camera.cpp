#include "camera.hpp"

#include <stdexcept>
#include <thread>

#include "hikrobot/hikrobot.hpp"
#include "usbcamera/usbcamera.hpp"
#include "tools/yaml.hpp"

namespace io
{
namespace
{
// 录像回放：按文件帧率读取并循环播放，用于离线复盘和无相机联调
class VideoCamera : public CameraBase
{
public:
  explicit VideoCamera(const std::string & path) : capture_(path), path_(path)
  {
    if (!capture_.isOpened()) throw std::runtime_error("cannot open video: " + path);
    const double fps = capture_.get(cv::CAP_PROP_FPS);
    period_ = std::chrono::duration_cast<std::chrono::steady_clock::duration>(
      std::chrono::duration<double>(1.0 / (fps > 1 ? fps : 30.0)));
    next_ = std::chrono::steady_clock::now();
  }

  bool read(cv::Mat & img, std::chrono::steady_clock::time_point & timestamp) override
  {
    std::this_thread::sleep_until(next_);
    next_ += period_;
    if (!capture_.read(img)) {
      capture_.set(cv::CAP_PROP_POS_FRAMES, 0);
      capture_.read(img);
    }
    timestamp = std::chrono::steady_clock::now();
    return true;
  }

private:
  cv::VideoCapture capture_;
  std::string path_;
  std::chrono::steady_clock::duration period_;
  std::chrono::steady_clock::time_point next_;
};
}  // namespace

Camera::Camera(const std::string & config_path)
{
  auto yaml = tools::load(config_path);
  auto camera_name = tools::read<std::string>(yaml, "camera_name");
  auto exposure_ms = tools::read<double>(yaml, "exposure_ms");

  // 相机倒装（安装方向相反）时，把画面整体旋转 180°
  rotate_180_ = yaml["rotate_180"] ? yaml["rotate_180"].as<bool>() : false;

  if (camera_name == "hikrobot") {
    auto gain = tools::read<double>(yaml, "gain");
    auto vid_pid = tools::read<std::string>(yaml, "vid_pid");
    camera_ = std::make_unique<HikRobot>(exposure_ms, gain, vid_pid);
  }

  else if (camera_name == "usbcamera") {
    // USB 免驱相机：usb_device 为 /dev 下的设备名，例如 video0；其余参数见 usb_* 配置
    auto device = tools::read<std::string>(yaml, "usb_device");
    camera_ = std::make_unique<USBCamera>(device, config_path);
  }

  else if (camera_name == "video") {
    camera_ = std::make_unique<VideoCamera>(tools::read<std::string>(yaml, "video_path"));
  }

  else {
    throw std::runtime_error("Unknow camera_name: " + camera_name + "!");
  }
}

bool Camera::read(cv::Mat & img, std::chrono::steady_clock::time_point & timestamp)
{
  if (!camera_->read(img, timestamp)) return false;
  if (rotate_180_ && !img.empty()) cv::rotate(img, img, cv::ROTATE_180);
  return true;
}

}  // namespace io