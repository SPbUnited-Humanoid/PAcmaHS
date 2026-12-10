#include <booster/idl/b1/BatteryState.h>
#include <booster/idl/b1/LowState.h>
#include <booster/robot/b1/b1_api_const.hpp>
#include <booster/robot/channel/channel_subscriber.hpp>
#include <booster/third_party/nlohmann_json/json.hpp>

#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <unistd.h>

#include <charconv>
#include <cstdio>
#include <iostream>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <system_error>

namespace {

using booster::robot::ChannelFactory;
using booster::robot::ChannelSubscriber;
using booster_interface::msg::BatteryState;
using booster_interface::msg::LowState;
using nlohmann::json;

constexpr int protocol_version = 1;

bool is_local_address(in_addr address) {
    ifaddrs* interfaces = nullptr;
    if (getifaddrs(&interfaces) != 0) {
        return false;
    }
    const std::unique_ptr<ifaddrs, decltype(&freeifaddrs)> list(interfaces, freeifaddrs);
    for (const auto* interface = list.get(); interface != nullptr; interface = interface->ifa_next) {
        if (interface->ifa_addr != nullptr && interface->ifa_addr->sa_family == AF_INET &&
            (interface->ifa_flags & IFF_UP) != 0) {
            const auto* local = reinterpret_cast<const sockaddr_in*>(interface->ifa_addr);
            if (local->sin_addr.s_addr == address.s_addr) {
                return true;
            }
        }
    }
    return false;
}

// Keep JSON lines on a separate descriptor in case the SDK logs to stdout.
using File = std::unique_ptr<FILE, decltype(&std::fclose)>;

File open_output() {
    const int fd = dup(STDOUT_FILENO);
    if (fd < 0) {
        return {nullptr, std::fclose};
    }
    FILE* file = fdopen(fd, "w");
    if (file == nullptr) {
        close(fd);
    }
    File output(file, std::fclose);
    if (dup2(STDERR_FILENO, STDOUT_FILENO) < 0) {
        output.reset();
    }
    return output;
}

void emit(FILE* output, const char* kind, const json& data) {
    static std::mutex output_mutex;
    const std::string line = json{{"kind", kind}, {"version", protocol_version}, {"data", data}}.dump();
    const std::lock_guard<std::mutex> lock(output_mutex);
    std::fprintf(output, "%s\n", line.c_str());
    std::fflush(output);
}

void forward_low_state(FILE* output, const LowState& sample) {
    const auto& serial = sample.motor_state_serial();
    if (serial.size() != booster::robot::b1::kJointCntK1) {
        return;
    }

    auto motors = json::array();
    for (const auto& motor : serial) {
        motors.push_back({
            {"positionRad", motor.q()},
            {"velocityRadS", motor.dq()},
            {"estimatedTorqueNm", motor.tau_est()},
            {"motorModeRaw", static_cast<unsigned>(motor.mode())},
            {"motorTemperatureRaw", static_cast<unsigned>(motor.temperature())},
        });
    }

    const auto& imu = sample.imu_state();
    emit(output, "low_state", {
        {"serial", motors},
        {"imu", {{"rpy", imu.rpy()}, {"gyro", imu.gyro()}, {"acc", imu.acc()}}},
    });
}

void forward_battery(FILE* output, const BatteryState& sample) {
    emit(output, "battery", {
        {"percent", sample.soc()},
        {"voltageV", sample.voltage()},
        {"currentA", sample.current()},
    });
}

}  // namespace

int main(int argc, char** argv) {
    if (argc == 2 && std::string_view(argv[1]) == "--protocol-version") {
        std::cout << protocol_version << '\n';
        return 0;
    }

    in_addr address{};
    if (argc != 3 || inet_pton(AF_INET, argv[1], &address) != 1) {
        std::cerr << "Usage: pacmahs-k1-sdk-reader <host-ipv4> <dds-domain-id>\n";
        return 2;
    }
    const std::string_view domain_text(argv[2]);
    const char* end = domain_text.data() + domain_text.size();
    int domain = 0;
    const auto parsed = std::from_chars(domain_text.data(), end, domain);
    const auto host = ntohl(address.s_addr);
    if (parsed.ec != std::errc{} || parsed.ptr != end || domain < 0 || domain > 232 ||
        host == INADDR_ANY || host == INADDR_BROADCAST || IN_MULTICAST(host)) {
        return 2;
    }
    if (!is_local_address(address)) {
        std::cerr << "The host IPv4 address is not assigned to a running interface.\n";
        return 2;
    }

    const auto output = open_output();
    if (!output) {
        return 1;
    }

    ChannelFactory::Instance()->Init(domain, argv[1]);
    ChannelSubscriber<LowState> low_state(booster::robot::b1::kTopicLowState, [&](const void* message) {
        forward_low_state(output.get(), *static_cast<const LowState*>(message));
    });
    ChannelSubscriber<BatteryState> battery("rt/battery_state", [&](const void* message) {
        forward_battery(output.get(), *static_cast<const BatteryState*>(message));
    });
    low_state.InitChannel();
    battery.InitChannel();

    std::cin.ignore(std::numeric_limits<std::streamsize>::max());
    battery.CloseChannel();
    low_state.CloseChannel();
}
