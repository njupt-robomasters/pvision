#include "yolo.hpp"

#include <yaml-cpp/yaml.h>

#include <chrono>
#include <cmath>
#include <stdexcept>

#include "tools/logger.hpp"

namespace auto_aim
{
namespace
{
constexpr int FILL = 124;  // letterbox 填充灰度，与深大部署库一致

double sigmoid(double x) { return x > 0 ? 1.0 / (1.0 + std::exp(-x)) : std::exp(x) / (1.0 + std::exp(x)); }

int argmax(const float * values, int count, int stride)
{
  int best = 0;
  for (int i = 1; i < count; i++) {
    if (values[i * stride] > values[best * stride]) best = i;
  }
  return best;
}
}  // namespace

YOLO::YOLO(const std::string & config_path) : detector_(config_path, false)
{
  auto yaml = YAML::LoadFile(config_path);
  model_path_ = yaml["model_path"].as<std::string>();
  const auto device = yaml["device"].as<std::string>();
  if (device != "AUTO" && device != "CPU" && device != "GPU") {
    throw std::invalid_argument("device must be AUTO, CPU or GPU");
  }
  min_confidence_ = yaml["model_confidence"].as<double>();
  if (!(min_confidence_ > 0 && min_confidence_ < 1)) {
    throw std::invalid_argument("model_confidence must be in (0, 1)");
  }
  use_traditional_ = yaml["use_traditional"].as<bool>();
  color_order_ = parse_yolov5_color_order(yaml["color_order"].as<std::string>());

  auto model = core_.read_model(model_path_);
  const auto input_shape = model->input().get_shape();  // NCHW
  const auto output_shape = model->output().get_shape();
  if (input_shape.size() != 4 || output_shape.size() != 3) {
    throw std::runtime_error("unsupported model shape: " + model_path_);
  }
  input_height_ = static_cast<int>(input_shape[2]);
  input_width_ = static_cast<int>(input_shape[3]);
  if (output_shape[2] == 22) {
    contract_ = Contract::v5;
  } else if (output_shape[1] == 21) {
    contract_ = Contract::v8;
  } else {
    throw std::runtime_error("unknown armor model output contract: " + model_path_);
  }

  ov::preprocess::PrePostProcessor ppp(model);
  auto & input = ppp.input();
  input.tensor()
    .set_element_type(ov::element::u8)
    .set_shape({1, static_cast<size_t>(input_height_), static_cast<size_t>(input_width_), 3})
    .set_layout("NHWC")
    .set_color_format(ov::preprocess::ColorFormat::BGR);
  input.model().set_layout("NCHW");
  input.preprocess()
    .convert_element_type(ov::element::f32)
    .convert_color(ov::preprocess::ColorFormat::RGB)
    .scale(255.0);
  model = ppp.build();

  // 这台小电脑上 OpenVINO 的 AUTO（含 AUTO:GPU,CPU）一律选到 CPU，只有直接写 GPU 才用核显，
  // 所以 AUTO 自己按「GPU 优先、失败退 CPU」逐个尝试，不再依赖 AUTO 插件的选择。
  // device_ 记录实际编译成功的设备，降级后网页和日志显示 CPU，避免设成 GPU 却仍跑 CPU 时看不出来
  const std::vector<std::string> candidates = device == "AUTO" ? std::vector<std::string>{"GPU", "CPU"}
                                                              : std::vector<std::string>{device};
  std::string compiled_device = candidates.back();
  std::string last_error;
  bool loaded = false;
  for (const auto & candidate : candidates) {
    try {
      compiled_model_ = core_.compile_model(
        model, candidate, ov::hint::performance_mode(ov::hint::PerformanceMode::LATENCY));
      compiled_device = candidate;
      loaded = true;
      break;
    } catch (const ov::Exception & e) {
      last_error = e.what();
      if (candidate == candidates.back()) throw;
      tools::logger()->warn("[YOLO] device={} 不可用（{}），改试 {}", candidate, last_error,
                            candidates.back());
    }
  }
  (void)loaded;
  request_ = compiled_model_.create_infer_request();
  device_ = device == "AUTO" ? "AUTO:(" + compiled_device + ")" : compiled_device;
  letterbox_ = cv::Mat(input_height_, input_width_, CV_8UC3, cv::Scalar::all(FILL));
  tools::logger()->info(
    "[YOLO] {} contract={} input={}x{} device={} colors={}/{}/{}/{}", model_path_,
    contract_ == Contract::v5 ? "v5" : "v8", input_width_, input_height_, device_,
    COLORS[color_order_[0]], COLORS[color_order_[1]], COLORS[color_order_[2]],
    COLORS[color_order_[3]]);
}

std::list<Armor> YOLO::detect(const cv::Mat & raw_img)
{
  if (raw_img.empty()) {
    tools::logger()->warn("[YOLO] empty image");
    return {};
  }
  // 全幅识别：相机内参按 1440x1080 标定，裁切会让 PnP 距离失准
  const cv::Mat & bgr_img = raw_img;

  const double scale =
    std::min(static_cast<double>(input_width_) / bgr_img.cols, static_cast<double>(input_height_) / bgr_img.rows);
  const int width = static_cast<int>(std::round(bgr_img.cols * scale));
  const int height = static_cast<int>(std::round(bgr_img.rows * scale));
  const cv::Point2f pad((input_width_ - width) / 2, (input_height_ - height) / 2);
  letterbox_.setTo(cv::Scalar::all(FILL));
  cv::resize(bgr_img, letterbox_(cv::Rect(pad.x, pad.y, width, height)), {width, height});

  const auto start = std::chrono::steady_clock::now();
  request_.set_input_tensor(
    ov::Tensor(ov::element::u8, {1, static_cast<size_t>(input_height_), static_cast<size_t>(input_width_), 3}, letterbox_.data));
  request_.infer();
  last_infer_ms_ =
    std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count();
  return parse(request_.get_output_tensor(), scale, pad, bgr_img);
}

std::list<Armor> YOLO::parse(
  const ov::Tensor & output, double scale, cv::Point2f pad, const cv::Mat & bgr_img)
{
  const auto shape = output.get_shape();
  const float * data = output.data<const float>();
  const bool v5 = contract_ == Contract::v5;
  const int count = static_cast<int>(v5 ? shape[1] : shape[2]);
  // V5 按行（步长 1，行宽 22）；V8 按列（步长 count）
  const int stride = v5 ? 1 : count;
  const int point_base = v5 ? 0 : 13, color_base = v5 ? 9 : 0, class_base = v5 ? 13 : 4;
  const int channels = v5 ? 22 : 21;

  std::vector<int> color_ids, class_ids;
  std::vector<float> scores;
  std::vector<cv::Rect> boxes;
  std::vector<std::vector<cv::Point2f>> points_list;
  for (int index = 0; index < count; index++) {
    const float * candidate = v5 ? data + index * 22 : data + index;
    bool finite = true;
    for (int c = 0; c < channels && finite; c++) finite = std::isfinite(candidate[c * stride]);
    if (!finite) continue;  // NaN 与任何阈值比较都为 false，必须显式过滤

    const int class_id = argmax(candidate + class_base * stride, 9, stride);
    const double score =
      v5 ? sigmoid(candidate[8]) : static_cast<double>(candidate[(class_base + class_id) * stride]);
    if (score < min_confidence_) continue;
    const int color_id = argmax(candidate + color_base * stride, 4, stride);

    // 模型点序 左上、左下、右下、右上 → 车端 左上、右上、右下、左下
    std::vector<cv::Point2f> points;
    for (int k : {0, 3, 2, 1}) {
      const float x = candidate[(point_base + 2 * k) * stride];
      const float y = candidate[(point_base + 2 * k + 1) * stride];
      points.emplace_back((x - pad.x) / scale, (y - pad.y) / scale);
    }
    color_ids.push_back(color_id);
    class_ids.push_back(class_id);
    scores.push_back(static_cast<float>(score));
    boxes.push_back(cv::boundingRect(points));
    points_list.push_back(points);
  }

  std::vector<int> indices;
  cv::dnn::NMSBoxes(boxes, scores, static_cast<float>(min_confidence_), nms_threshold_, indices);

  std::list<Armor> armors;
  for (int i : indices) {
    const auto & points = points_list[i];
    bool inside = true;
    for (const auto & p : points) inside = inside && p.x >= 0 && p.y >= 0 && p.x <= bgr_img.cols && p.y <= bgr_img.rows;
    if (!inside) continue;
    Armor armor(color_ids[i], class_ids[i], scores[i], boxes[i], points, color_order_);
    armor.class_id = class_ids[i];
    if (armor.name == ArmorName::not_armor) continue;
    // 兵种与大小装甲的关系见 armor_type_allowed()，长宽比只做一致性校验
    if (!armor_type_allowed(armor.name, armor.type) || !armor_ratio_consistent(armor.type, armor.ratio)) continue;
    // 传统方法二次矫正角点
    if (use_traditional_) {
      const auto raw = armor.points;
      if (detector_.detect(armor, bgr_img)) armor.points_raw = raw;
    }
    armor.center_norm = {armor.center.x / bgr_img.cols, armor.center.y / bgr_img.rows};
    armors.push_back(armor);
  }
  return armors;
}

}  // namespace auto_aim
