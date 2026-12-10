#include "wire.hpp"

#include <array>
#include <atomic>
#include <chrono>
#include <iostream>
#include <iomanip>
#include <limits>
#include <thread>

namespace {
dds_entity_t writer(dds_entity_t participant, const dds_topic_descriptor_t& desc, const char* name) {
    const auto topic = checked(dds_create_topic(participant, &desc, name, nullptr, nullptr));
    auto* qos = dds_create_qos();
    dds_qset_reliability(qos, DDS_RELIABILITY_RELIABLE, DDS_MSECS(20));
    const dds_data_representation_id_t cdr = DDS_DATA_REPRESENTATION_XCDR1;
    dds_qset_data_representation(qos, 1, &cdr);
    const auto result = dds_create_writer(participant, topic, qos, nullptr);
    dds_delete_qos(qos);
    return checked(result);
}
}

int main(int argc, char** argv) {
    try {
        // This synthetic producer must never target a robot or personal network.
        if ((argc != 3 && argc != 4) || ipv4(argv[1]) != "127.0.0.1") {
            std::cerr << "Usage: pacmahs-k1-test-publisher 127.0.0.1 <dds-domain-id> [percent]\n";
            return 2;
        }
        const auto percent = argc == 4 ? number(argv[3], 100) : 73;
        Domain domain(number(argv[2], 232), "127.0.0.1");
        const auto participant = domain.participant();
        const auto low_writer = writer(participant, booster_interface_msg_dds__LowState__desc, kLowState);
        const auto battery_writer = writer(participant, booster_interface_msg_dds__BatteryState__desc, kBattery);

        using MotorState = booster_interface_msg_dds__MotorState_;
        std::array<MotorState, kJointCount> motors{};
        motors[0].q = percent == 73 ? 0.25f : 0.5f;
        motors[0].dq = -0.5f;
        motors[0].tau_est = 1.25f;
        motors[0].mode = 3;
        motors[0].temperature = 43;
        LowState low{};
        low.motor_state_serial = {kJointCount, kJointCount, motors.data(), false};
        low.imu_state.acc[2] = 9.8125f;
        BatteryState battery{48.0f, -2.0f, static_cast<float>(percent), 47.5f};

        dds_guid_t guid{};
        checked(dds_get_guid(participant, &guid));
        for (auto byte : guid.v) {
            std::cout << std::hex << std::setfill('0') << std::setw(2) << static_cast<unsigned>(byte);
        }
        std::cout << '\n' << std::flush;
        std::atomic<bool> stop{false};
        std::thread worker([&] {
            while (!stop) {
                if (dds_write(low_writer, &low) < 0 || dds_write(battery_writer, &battery) < 0) break;
                std::this_thread::sleep_for(std::chrono::milliseconds(100));
            }
        });
        std::cin.ignore(std::numeric_limits<std::streamsize>::max());
        stop = true;
        worker.join();
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
