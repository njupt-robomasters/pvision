# 模型

| 文件 | 来源 | 用途 |
| --- | --- | --- |
| `szu_v5n.{xml,bin}` | 深大 RobotPilots `Infantry-v5n-Release-20260725`（OpenVINO FP16） | 装甲板四点 + 颜色 + 九类，输入 640×640，输出 25200×22 |
| `szu_v8n.{xml,bin}` | 深大 RobotPilots `Infantry-v8n-fp16-20260726-D1.8w-B16` | 同上，输入 640×480，输出 21×6300；边缘召回更好，不识别 5 号步兵和紫色 |
| `tiny_resnet.onnx` | 上游 sp_vision_25 | 传统灯条方法的数字分类 |
| `yolo11_buff_int8.*`、`standard_fanblade.jpg` | 上游 sp_vision_25 | 能量机关（`BUILD_AUTO_BUFF=ON` 时使用） |

深大模型出自 <https://github.com/SZURPVision/26_NNDeployment_Lib_and_Detection_Models>，MIT 许可，Copyright (c) 2026 SZURPVision。
两个模型颜色顺序均为 蓝、红、白、紫，对应配置 `color_order: blue_red_gray_purple`；四点顺序为 左上、左下、右下、右上，`tasks/auto_aim/yolo.cpp` 已换成车端的 左上、右上、右下、左下。
