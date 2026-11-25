#ifndef AUTO_AIM__YOLO_HPP
#define AUTO_AIM__YOLO_HPP

#include <list>
#include <opencv2/opencv.hpp>
#include <openvino/openvino.hpp>
#include <string>

#include "armor.hpp"
#include "detector.hpp"

namespace auto_aim
{
// 装甲板四关键点网络（深大 RobotPilots 开源契约，按输出形状自动区分）：
//   V5：输出 N×22，每行 0-7 四点 xy、8 目标置信度 logit、9-12 颜色、13-21 九类
//   V8：输出 21×N，每列 0-3 颜色、4-12 九类、13-20 四点 xy；置信度取最大类别分
// 两者四点顺序均为 左上、左下、右下、右上；预处理为居中 letterbox（填充 124）、BGR→RGB、/255。
class YOLO
{
public:
  enum class Contract { v5, v8 };

  explicit YOLO(const std::string & config_path);

  std::list<Armor> detect(const cv::Mat & img);

  Contract contract() const { return contract_; }
  const std::string & device() const { return device_; }  // 实际执行设备，AUTO 时为 OpenVINO 选中的设备
  double last_infer_ms() const { return last_infer_ms_; }

private:
  std::string model_path_, device_;
  Contract contract_;
  int input_width_, input_height_;
  bool use_roi_, use_traditional_;
  double min_confidence_;
  const float nms_threshold_ = 0.3F;
  cv::Rect roi_;
  ColorOrder color_order_;
  double last_infer_ms_ = 0;

  ov::Core core_;
  ov::CompiledModel compiled_model_;
  ov::InferRequest request_;
  cv::Mat letterbox_;
  Detector detector_;

  cv::Rect resolve_roi(const cv::Size & img_size) const;
  std::list<Armor> parse(
    const ov::Tensor & output, double scale, cv::Point2f pad, const cv::Mat & bgr_img,
    cv::Point2f offset);
};

}  // namespace auto_aim

#endif  // AUTO_AIM__YOLO_HPP
