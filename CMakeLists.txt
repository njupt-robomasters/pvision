cmake_minimum_required(VERSION 3.16.3)

project(pvision)

include(CTest)

set(CMAKE_CXX_STANDARD 17)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

# 用 mold 链接器（比 ld 快约 5 倍）；不可用时静默回落
find_program(MOLD_LINKER mold)
if(MOLD_LINKER)
  add_link_options(-fuse-ld=mold)
endif()

# 用 ccache 加速重复编译；不可用时静默回落
find_program(CCACHE_BIN ccache)
if(CCACHE_BIN)
  set(CMAKE_C_COMPILER_LAUNCHER ccache)
  set(CMAKE_CXX_COMPILER_LAUNCHER ccache)
endif()

find_package(OpenCV REQUIRED)
find_package(fmt REQUIRED)
find_package(Eigen3 REQUIRED)
find_package(spdlog REQUIRED)
find_package(yaml-cpp REQUIRED)
find_package(nlohmann_json REQUIRED)
if(NOT OpenVINO_DIR)
  set(OpenVINO_DIR "/opt/intel/openvino_2024.4.0/runtime/cmake/")
endif()
find_package(OpenVINO REQUIRED)

include_directories(${EIGEN3_INCLUDE_DIR})
include_directories(${OpenCV_INCLUDE_DIRS})
include_directories(${PROJECT_SOURCE_DIR})

add_subdirectory(tools)
add_subdirectory(io)
add_subdirectory(tasks/auto_aim)

set(SP_DEPS ${OpenCV_LIBS} fmt::fmt yaml-cpp spdlog::spdlog nlohmann_json::nlohmann_json)

################## 共用算法栈 ##################
# 实车 pvision 与仿真 pvision_sim 链接同一份识别 / EKF / 解算 / 火控，
# 只替换“图像从哪来”这一层，保证 sim 与 real 行为一致。
# auto_aim、tools 是 OBJECT 库，必须直接出现在链接列表里才会把目标文件带进可执行文件。
set(VISION_CORE auto_aim tools)

################## 主程序（实车）##################
add_executable(pvision src/pvision.cpp)
target_link_libraries(pvision ${VISION_CORE} io ${SP_DEPS})

################## 仿真推理进程 ##################
# 与实车同一套算法；图像由仿真场景经 stdin/stdout JSON 注入。
add_executable(pvision_sim web/sim/aim_backend.cpp)
target_include_directories(pvision_sim PRIVATE ${PROJECT_SOURCE_DIR}/tasks/auto_aim/planner)
target_link_libraries(pvision_sim ${VISION_CORE} ${SP_DEPS})

################## 仿真虚拟云台 ##################
# 两轴二阶响应只有一份实现（web/sim/camera_axis.hpp），网页编译成动态库给 Python 仿真循环用
# （web/sim/rig.py 按 build/libcamera_rig.so 路径加载）。
add_library(camera_rig SHARED web/sim/rig_step.cpp)
set_target_properties(camera_rig PROPERTIES OUTPUT_NAME camera_rig LIBRARY_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR})

################## 能量机关（保留，不进主程序；需要 Ceres）##################
option(BUILD_AUTO_BUFF "编译能量机关库与 auto_buff_test" OFF)
if(BUILD_AUTO_BUFF)
  add_subdirectory(tasks/auto_buff)
  add_executable(auto_buff_test tests/auto_buff_test.cpp)
  target_link_libraries(auto_buff_test auto_buff auto_aim tools io ${SP_DEPS})
endif()

################## 硬件联调程序 ##################
add_executable(camera_test tests/camera_test.cpp)
target_link_libraries(camera_test tools io ${SP_DEPS})
add_executable(camera_detect_test tests/camera_detect_test.cpp)
target_link_libraries(camera_detect_test auto_aim tools io ${SP_DEPS})
add_executable(usbcamera_test tests/usbcamera_test.cpp)
target_link_libraries(usbcamera_test tools io ${SP_DEPS})
add_executable(grab_frame tests/grab_frame.cpp)
target_link_libraries(grab_frame tools io ${SP_DEPS})
add_executable(minipc_send_test tests/minipc_send_test.cpp)
target_link_libraries(minipc_send_test tools io ${SP_DEPS})

################## 离线单元测试（ctest --output-on-failure）##################
if(BUILD_TESTING)
  add_executable(aimer_spin_selection_test tests/aimer_spin_selection_test.cpp)
  target_compile_definitions(
    aimer_spin_selection_test PRIVATE
    AIMER_SPIN_SELECTION_TEST_CONFIG="${PROJECT_SOURCE_DIR}/tests/aimer_spin_selection_test.yaml"
    AIMER_SPIN_SELECTION_INVALID_CONFIG="${PROJECT_SOURCE_DIR}/tests/aimer_spin_selection_invalid.yaml")
  target_link_libraries(aimer_spin_selection_test auto_aim tools io ${SP_DEPS})
  add_test(NAME aimer_spin_selection_test COMMAND aimer_spin_selection_test)

  add_executable(aimer_pitch_offset_test tests/aimer_pitch_offset_test.cpp)
  target_compile_definitions(
    aimer_pitch_offset_test PRIVATE
    AIMER_PITCH_OFFSET_TEST_CONFIG_DIR="${PROJECT_SOURCE_DIR}/tests")
  target_link_libraries(aimer_pitch_offset_test auto_aim tools io ${SP_DEPS})
  add_test(NAME aimer_pitch_offset_test COMMAND aimer_pitch_offset_test)

  add_executable(target_layout_test tests/target_layout_test.cpp)
  target_compile_definitions(
    target_layout_test PRIVATE
    TARGET_LAYOUT_TEST_CONFIG="${PROJECT_SOURCE_DIR}/tests/target_layout_test.yaml")
  target_link_libraries(target_layout_test auto_aim tools io ${SP_DEPS})
  add_test(NAME target_layout_test COMMAND target_layout_test)

  add_executable(outpost_model_test tests/outpost_model_test.cpp)
  target_compile_definitions(
    outpost_model_test PRIVATE
    OUTPOST_MODEL_TEST_CONFIG="${PROJECT_SOURCE_DIR}/tests/outpost_model_test.yaml")
  target_link_libraries(outpost_model_test auto_aim tools io ${SP_DEPS})
  add_test(NAME outpost_model_test COMMAND outpost_model_test)

  add_executable(solver_image_size_test tests/solver_image_size_test.cpp)
  target_compile_definitions(
    solver_image_size_test PRIVATE
    SOLVER_IMAGE_SIZE_TEST_CONFIG="${PROJECT_SOURCE_DIR}/tests/solver_image_size.yaml")
  target_link_libraries(solver_image_size_test auto_aim tools io ${SP_DEPS})
  add_test(NAME solver_image_size_test COMMAND solver_image_size_test)

  add_executable(command_safety_test tests/command_safety_test.cpp)
  add_test(NAME command_safety_test COMMAND command_safety_test)

  add_executable(debug_link_test tests/debug_link_test.cpp)
  target_link_libraries(debug_link_test tools ${SP_DEPS})
  add_test(NAME debug_link_test COMMAND debug_link_test)

  add_executable(handeye_transform_test tests/handeye_transform_test.cpp)
  target_link_libraries(handeye_transform_test PRIVATE ${OpenCV_LIBS} Eigen3::Eigen)
  add_test(NAME handeye_transform_test COMMAND handeye_transform_test)
endif()
