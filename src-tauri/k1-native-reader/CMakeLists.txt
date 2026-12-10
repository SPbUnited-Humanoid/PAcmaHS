cmake_minimum_required(VERSION 3.16)
project(pacmahs_k1_native_reader LANGUAGES C CXX)

find_package(CycloneDDS 0.10.5 CONFIG REQUIRED)
find_package(Threads REQUIRED)
idlc_generate(TARGET k1_wire FILES "${CMAKE_CURRENT_SOURCE_DIR}/telemetry.idl")
if(WIN32)
    # Cyclone DDS 0.10.5 omits ddsrt's platform deps from the installed
    # static ddsc target, since it links ddsrt as a BUILD_INTERFACE item.
    target_link_libraries(k1_wire INTERFACE ws2_32 iphlpapi bcrypt)
endif()


add_executable(pacmahs-k1-sdk-reader reader.cpp)
target_compile_features(pacmahs-k1-sdk-reader PRIVATE cxx_std_17)
target_link_libraries(pacmahs-k1-sdk-reader PRIVATE k1_wire CycloneDDS::ddsc Threads::Threads)

include(CTest)
if(BUILD_TESTING)
    add_executable(pacmahs-k1-test-publisher test_publisher.cpp)
    target_compile_features(pacmahs-k1-test-publisher PRIVATE cxx_std_17)
    target_link_libraries(pacmahs-k1-test-publisher PRIVATE k1_wire CycloneDDS::ddsc Threads::Threads)
    find_package(Python3 COMPONENTS Interpreter)
    if(Python3_Interpreter_FOUND)
        add_test(NAME k1_native_loopback COMMAND "${Python3_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/test_loopback.py"
            "$<TARGET_FILE:pacmahs-k1-sdk-reader>" "$<TARGET_FILE:pacmahs-k1-test-publisher>")
        set_tests_properties(k1_native_loopback PROPERTIES TIMEOUT 20)
    endif()
endif()
