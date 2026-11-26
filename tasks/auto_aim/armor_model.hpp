#ifndef AUTO_AIM__ARMOR_MODEL_HPP
#define AUTO_AIM__ARMOR_MODEL_HPP

namespace auto_aim
{
// 装甲板 PnP 模型：Solver 的解算与仿真合成检测共用这一份，改这里两处一起变。
// 车端世界系 x 前、y 左、z 上，单位 m；灯条垂直于装甲板，沿 z 轴朝上下。
constexpr double LIGHTBAR_LENGTH = 56e-3;
constexpr double BIG_ARMOR_WIDTH = 230e-3;
constexpr double SMALL_ARMOR_WIDTH = 135e-3;
// 装甲板上沿向车体中心后仰的角度；前哨站取反号（见 Solver::reproject_armor）
constexpr double ARMOR_TILT_RAD = 15.0 * 3.14159265358979323846 / 180.0;
constexpr double OUTPOST_ARMOR_TILT_RAD = -ARMOR_TILT_RAD;
// 装甲板接近侧视时朝向解不唯一，单帧观测会跳到镜像解（实测 0.5 px 角点噪声下摆动 1.2~3 rad）。
// 与预测朝向相差超过此值的观测只用来修正位置，不信它的 yaw，避免把转速估计打崩。
constexpr double YAW_OBSERVATION_GATE_RAD = 1.0;
}  // namespace auto_aim

#endif  // AUTO_AIM__ARMOR_MODEL_HPP
