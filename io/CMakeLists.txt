cmake_minimum_required(VERSION 3.16)

find_package(yaml-cpp REQUIRED)

add_subdirectory(serial)

# 相机（海康 MVS、USB 免驱）+ 下位机 CDC 通信
add_library(io STATIC
    hikrobot/hikrobot.cpp
    usbcamera/usbcamera.cpp
    camera.cpp
    minipc/minipc_io.cpp
)

# 海康 MVS SDK：优先使用系统安装（默认 /opt/MVS），否则回退到 io/hikrobot 下自带的 SDK
set(HIKROBOT_SDK_ROOT "/opt/MVS" CACHE PATH "HikRobot MVS SDK root")
if(EXISTS "${HIKROBOT_SDK_ROOT}/include/MvCameraControl.h")
  message(STATUS "Using system HikRobot MVS SDK: ${HIKROBOT_SDK_ROOT}")
  target_include_directories(io PUBLIC "${HIKROBOT_SDK_ROOT}/include")
  if(CMAKE_SYSTEM_PROCESSOR MATCHES "aarch64")
    target_link_directories(io PUBLIC "${HIKROBOT_SDK_ROOT}/lib/aarch64")
  else()
    target_link_directories(io PUBLIC "${HIKROBOT_SDK_ROOT}/lib/64")
  endif()
else()
  message(STATUS "Using bundled HikRobot SDK under io/hikrobot")
  target_include_directories(io PUBLIC hikrobot/include)
  if(CMAKE_SYSTEM_PROCESSOR MATCHES "x86_64")
    target_link_directories(io PUBLIC hikrobot/lib/amd64)
  elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "aarch64")
    target_link_directories(io PUBLIC hikrobot/lib/arm64)
  else()
    message(FATAL_ERROR "Unsupported architecture: ${CMAKE_SYSTEM_PROCESSOR}!")
  endif()
endif()

target_link_libraries(io MvCameraControl usb-1.0 yaml-cpp serial)
