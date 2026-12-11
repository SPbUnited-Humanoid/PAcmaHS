#pragma once

#include "telemetry.h"
#include <dds/dds.h>

#include <charconv>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <string_view>

using LowState = booster_interface_msg_dds__LowState_;
using BatteryState = booster_interface_msg_dds__BatteryState_;
constexpr auto kLowState = "rt/low_state";
constexpr auto kBattery = "rt/battery_state";
constexpr unsigned kJointCount = 22;
constexpr int kProtocolVersion = 1;

inline unsigned number(std::string_view input, unsigned max) {
    unsigned result{};
    const auto [end, error] = std::from_chars(input.data(), input.data() + input.size(), result);
    if (error != std::errc{} || end != input.data() + input.size() || result > max) {
        throw std::invalid_argument("Invalid IPv4 address or DDS domain");
    }
    return result;
}

inline std::string ipv4(std::string_view input) {
    std::string normalized;
    for (int i = 0; i < 4; ++i) {
        const auto period = input.find('.');
        if ((period == std::string_view::npos) != (i == 3)) {
            throw std::invalid_argument("Expected host IPv4 address");
        }
        const auto octet = number(input.substr(0, period), 255);
        if (i) normalized += '.';
        normalized += std::to_string(octet);
        if (i < 3) input.remove_prefix(period + 1);
    }
    if (normalized == "0.0.0.0") throw std::invalid_argument("Expected a concrete host interface");
    return normalized;
}

inline dds_guid_t participant_guid(std::string_view input) {
    dds_guid_t guid{};
    if (input.size() != sizeof(guid.v) * 2) throw std::invalid_argument("Expected a 32-digit DDS participant GUID");
    for (unsigned i = 0; i < sizeof(guid.v); ++i) {
        const auto* start = input.data() + i * 2;
        unsigned octet{};
        const auto [end, error] = std::from_chars(start, start + 2, octet, 16);
        if (error != std::errc{} || end != start + 2) throw std::invalid_argument("Invalid DDS participant GUID");
        guid.v[i] = static_cast<std::uint8_t>(octet);
    }
    return guid;
}

inline dds_entity_t checked(dds_entity_t result) {
    if (result < 0) throw std::runtime_error(dds_strretcode(result));
    return result;
}

class Domain {
public:
    Domain(unsigned id, const std::string& ip) : id_(id) {
        // Use the user-selected host interface, not every available adapter.
        const std::string config =
            "<CycloneDDS><Domain><General><Transport>udp</Transport><Interfaces>"
            "<NetworkInterface address=\"" + ip + "\"/>"
            "</Interfaces></General></Domain></CycloneDDS>";
        entity_ = checked(dds_create_domain(id, config.c_str()));
    }
    ~Domain() { dds_delete(entity_); }
    Domain(const Domain&) = delete;
    Domain& operator=(const Domain&) = delete;
    dds_entity_t participant() const {
        return checked(dds_create_participant(id_, nullptr, nullptr));
    }
private:
    unsigned id_;
    dds_entity_t entity_;
};
