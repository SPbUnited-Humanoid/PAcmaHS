cmake_minimum_required(VERSION 3.16)
project(pacmahs_k1_sdk_reader LANGUAGES CXX)

if(NOT CMAKE_SYSTEM_NAME STREQUAL "Linux" OR NOT CMAKE_SYSTEM_PROCESSOR MATCHES "^(x86_64|AMD64)$")
    message(FATAL_ERROR "The PAcmaHS SDK reader targets Ubuntu x64.")
endif()

set(BOOSTER_SDK_ROOT "" CACHE PATH "Directory of the official Booster Robotics C++ SDK")
set(BOOSTER_SDK_LIBRARY "${BOOSTER_SDK_ROOT}/lib/x86_64/libbooster_robotics_sdk.a")
if(NOT EXISTS "${BOOSTER_SDK_LIBRARY}" OR NOT IS_DIRECTORY "${BOOSTER_SDK_ROOT}/include/booster")
    message(FATAL_ERROR "Set BOOSTER_SDK_ROOT to the SDK archive's extracted directory.")
endif()

find_package(Threads REQUIRED)
add_executable(pacmahs-k1-sdk-reader reader.cpp)
target_compile_features(pacmahs-k1-sdk-reader PRIVATE cxx_std_17)
target_include_directories(pacmahs-k1-sdk-reader SYSTEM PRIVATE "${BOOSTER_SDK_ROOT}/include")
target_link_libraries(pacmahs-k1-sdk-reader PRIVATE "${BOOSTER_SDK_LIBRARY}" Threads::Threads ${CMAKE_DL_LIBS} rt)
