#include "wire.hpp"

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstring>
#include <memory>
#include <optional>
#include <iomanip>
#include <iostream>
#include <limits>
#include <locale>
#include <sstream>
#include <thread>

namespace {
constexpr int kHistoryDepth = 32;

bool finite(float v) { return std::isfinite(v); }

std::ostream& vector3(std::ostream& out, const float (&v)[3]) {
    return out << '[' << v[0] << ',' << v[1] << ',' << v[2] << ']';
}

void emit(const char* kind, const std::string& data) {
    std::cout << "{\"kind\":\"" << kind << "\",\"version\":" << kProtocolVersion
              << ",\"data\":" << data << "}\n" << std::flush;
}

void emit_low_state(const LowState& sample) {
    const auto& serial = sample.motor_state_serial;
    if (serial._length != kJointCount) return;

    std::ostringstream data;
    data.imbue(std::locale::classic());
    data << std::setprecision(std::numeric_limits<float>::max_digits10);
    data << "{\"serial\":[";
    for (unsigned index = 0; index < serial._length; ++index) {
        const auto& motor = serial._buffer[index];
        if (!finite(motor.q) || !finite(motor.dq) || !finite(motor.tau_est)) return;
        if (index) data << ',';
        data << "{\"positionRad\":" << motor.q << ",\"velocityRadS\":" << motor.dq
             << ",\"estimatedTorqueNm\":" << motor.tau_est << ",\"motorModeRaw\":"
             << static_cast<unsigned>(motor.mode) << ",\"motorTemperatureRaw\":"
             << static_cast<unsigned>(motor.temperature) << '}';
    }
    const auto& imu = sample.imu_state;
    for (int i = 0; i < 3; ++i) {
        if (!finite(imu.rpy[i]) || !finite(imu.gyro[i]) || !finite(imu.acc[i])) return;
    }
    data << "],\"imu\":{\"rpy\":";
    vector3(data, imu.rpy) << ",\"gyro\":";
    vector3(data, imu.gyro) << ",\"acc\":";
    vector3(data, imu.acc) << "}}";
    emit("low_state", data.str());
}

void emit_battery(const BatteryState& sample) {
    if (!finite(sample.soc) || !finite(sample.voltage) || !finite(sample.current)) return;
    std::ostringstream data;
    data.imbue(std::locale::classic());
    data << std::setprecision(std::numeric_limits<float>::max_digits10);
    data << "{\"percent\":" << sample.soc << ",\"voltageV\":" << sample.voltage
         << ",\"currentA\":" << sample.current << '}';
    emit("battery", data.str());
}

dds_entity_t make_reader(dds_entity_t participant, const dds_topic_descriptor_t& desc, const char* name) {
    const auto topic = checked(dds_create_topic(participant, &desc, name, nullptr, nullptr));
    auto* qos = dds_create_qos();
    dds_qset_reliability(qos, DDS_RELIABILITY_BEST_EFFORT, 0);
    dds_qset_history(qos, DDS_HISTORY_KEEP_LAST, kHistoryDepth);
    // Booster uses the legacy CDR wire encoding, not XCDR2.
    const dds_data_representation_id_t cdr = DDS_DATA_REPRESENTATION_XCDR1;
    dds_qset_data_representation(qos, 1, &cdr);
    auto reader = dds_create_reader(participant, topic, qos, nullptr);
    dds_delete_qos(qos);
    return checked(reader);
}

bool is_target(dds_entity_t reader, dds_instance_handle_t writer, const dds_guid_t& target) {
    using Endpoint = std::unique_ptr<dds_builtintopic_endpoint_t, decltype(&dds_builtintopic_free_endpoint)>;
    const Endpoint endpoint(dds_get_matched_publication_data(reader, writer), dds_builtintopic_free_endpoint);
    return endpoint && std::memcmp(endpoint->participant_key.v, target.v, sizeof(target.v)) == 0;
}

template <typename Sample>
void forward_sample(dds_entity_t reader, const dds_guid_t& target, void (*emit_sample)(const Sample&)) {
    void* buffer[kHistoryDepth]{};
    dds_sample_info_t info[kHistoryDepth]{};
    const auto count = checked(dds_take(reader, buffer, info, kHistoryDepth, kHistoryDepth));
    if (count) {
        try {
            // Sample newest-first across all writers. An unselected writer's
            // latest sample must not mask a valid one from the selected peer.
            for (auto i = count - 1; i >= 0; --i) {
                if (info[i].valid_data && is_target(reader, info[i].publication_handle, target)) {
                    emit_sample(*static_cast<const Sample*>(buffer[i]));
                    break;
                }
            }
        } catch (...) {
            dds_return_loan(reader, buffer, count);
            throw;
        }
        checked(dds_return_loan(reader, buffer, count));
    }
}
} // namespace

int main(int argc, char** argv) {
    if (argc == 2 && std::string_view(argv[1]) == "--protocol-version") {
        std::cout << kProtocolVersion << '\n';
        return 0;
    }
    if (argc != 4 && argc != 5) {
        std::cerr << "Usage: pacmahs-k1-sdk-reader <host-ipv4> <dds-domain-id> <low-state-participant-guid> [battery-participant-guid]\n";
        return 2;
    }
    try {
        // A selected local interface/domain alone does not identify a robot.
        const auto low_target = participant_guid(argv[3]);
        const auto battery_target = argc == 5 ? std::optional{participant_guid(argv[4])} : std::nullopt;
        Domain domain(number(argv[2], 232), ipv4(argv[1]));
        const auto participant = domain.participant();
        const auto low = make_reader(participant, booster_interface_msg_dds__LowState__desc, kLowState);
        const auto battery = battery_target ? make_reader(participant, booster_interface_msg_dds__BatteryState__desc, kBattery) : 0;

        std::atomic<bool> stop{false};
        std::atomic<bool> failed{false};
        std::thread worker([&] {
            try {
                while (!stop && std::cout) {
                    forward_sample(low, low_target, emit_low_state);
                    if (battery_target) forward_sample(battery, *battery_target, emit_battery);
                    std::this_thread::sleep_for(std::chrono::milliseconds(20));
                }
            } catch (const std::exception& e) {
                std::cerr << "K1 sample reader: " << e.what() << '\n';
                failed = true;
            }
        });
        // The parent owns this process. Closing its pipe stops the reader, even
        // when there are no publishers or the desktop process exits abruptly.
        std::cin.ignore(std::numeric_limits<std::streamsize>::max());
        stop = true;
        worker.join();
        return failed ? 1 : 0;
    } catch (const std::exception& e) {
        std::cerr << "K1 reader initialization: " << e.what() << '\n';
        return 1;
    }
}
