cmake_minimum_required(VERSION 3.16)
project(pacmahs_k1_native_reader LANGUAGES C CXX)

find_package(CycloneDDS 0.10.5 CONFIG REQUIRED)
find_package(Threads REQUIRED)
option(PACMAHS_K1_USE_PREGENERATED_WIRE "Use the checked-in Cyclone 0.10.5 C descriptors" ${WIN32})
if(PACMAHS_K1_USE_PREGENERATED_WIRE)
    file(READ "${CMAKE_CURRENT_SOURCE_DIR}/telemetry.idl" wire_idl)
    string(REPLACE "\r\n" "\n" wire_idl "${wire_idl}")
    string(SHA256 wire_sha "${wire_idl}")
    file(STRINGS "${CMAKE_CURRENT_SOURCE_DIR}/generated/telemetry.idl.sha256" expected_wire_sha)
    if(NOT wire_sha STREQUAL expected_wire_sha)
        message(FATAL_ERROR "K1 IDL changed. Regenerate the Windows descriptors with generate-wire.py.")
    endif()
    add_library(k1_wire INTERFACE)
    target_sources(k1_wire INTERFACE "${CMAKE_CURRENT_SOURCE_DIR}/generated/telemetry.c")
    target_include_directories(k1_wire INTERFACE "${CMAKE_CURRENT_SOURCE_DIR}/generated")
    target_compile_features(k1_wire INTERFACE c_std_11)
else()
    idlc_generate(TARGET k1_wire FILES "${CMAKE_CURRENT_SOURCE_DIR}/telemetry.idl")
endif()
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

# Optional independent DDS implementation for a wire-level interoperability test.
option(K1_TEST_FAST_DDS "Run loopback telemetry test against Fast DDS 2.14" OFF)
if(BUILD_TESTING AND K1_TEST_FAST_DDS)
    find_package(Python3 REQUIRED COMPONENTS Interpreter)
    find_package(fastcdr 2.3 CONFIG REQUIRED)
    find_package(fastrtps 2.14.6 CONFIG REQUIRED)
    add_executable(pacmahs-k1-fastdds-fixture tests/fastdds_publisher.cpp)
    target_compile_features(pacmahs-k1-fastdds-fixture PRIVATE cxx_std_17)
    target_link_libraries(pacmahs-k1-fastdds-fixture PRIVATE fastrtps fastcdr Threads::Threads)
    add_test(NAME k1_fast_dds_interop COMMAND "${Python3_EXECUTABLE}"
        "${CMAKE_CURRENT_SOURCE_DIR}/test_loopback.py"
        "$<TARGET_FILE:pacmahs-k1-sdk-reader>" "$<TARGET_FILE:pacmahs-k1-fastdds-fixture>")
    set_tests_properties(k1_fast_dds_interop PROPERTIES TIMEOUT 20)
endif()
