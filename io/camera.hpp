#ifndef IO__CAMERA_HPP
#define IO__CAMERA_HPP

#include <chrono>
#include <memory>
#include <opencv2/opencv.hpp>
#include <string>

namespace io
{
class CameraBase
{
public:
  virtual ~CameraBase() = default;
  // 返回 false 表示本次未取到帧（如相机未就绪），调用方应继续轮询退出状态
  virtual bool read(cv::Mat & img, std::chrono::steady_clock::time_point & timestamp) = 0;
};

class Camera
{
public:
  Camera(const std::string & config_path);
  bool read(cv::Mat & img, std::chrono::steady_clock::time_point & timestamp);

private:
  std::unique_ptr<CameraBase> camera_;
  bool rotate_180_ = false;  // 相机倒装时把画面旋转 180°
};

}  // namespace io

#endif  // IO__CAMERA_HPP