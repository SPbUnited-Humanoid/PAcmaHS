#include <chrono>
#include <cmath>
#include <iostream>
#include <memory>
#include <nlohmann/json.hpp>
#include <thread>

#include "camera.hpp"
#include "odometry.hpp"
#include "module/Simulation/src/SimCore.hpp"
#include "shared/util/Config.hpp"
#include "walk.hpp"

using namespace std::chrono_literals;

int main(int argc, char** argv) try {
    bool smoke = false, camera = false, scenario = false, loop = false, odometry_test = false;
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--smoke") smoke = true;
        else if (arg == "--camera") camera = true;
        else if (arg == "--scenario") scenario = true;
        else if (arg == "--loop") loop = true;
        else if (arg == "--odometry-test") odometry_test = true;
        else throw std::invalid_argument("expected --camera, --scenario, --smoke, --loop or --odometry-test");
    }

    if (odometry_test && (loop || smoke || scenario || camera))
        throw std::invalid_argument("--odometry-test is a standalone fixed-step fixture");

    k1sim::SimCore::Config config;
    config.model_path = "models/k1/k1_scene_robocup_middle.xml";
    const auto gains = k1sim::config::load("gains.yaml");
    config.kp = gains["kp"].as<decltype(config.kp)>();
    config.kd = gains["kd"].as<decltype(config.kd)>();
    k1sim::SimCore sim(config);
    sim.load_model();
    const auto* model = sim.model();
    if (model->nu != 22 || model->opt.timestep != 0.001 ||
        mj_name2id(model, mjOBJ_BODY, "goal_pos_x") < 0 ||
        mj_name2id(model, mjOBJ_BODY, "goal_neg_x") < 0) {
        throw std::runtime_error("unexpected K1 scene");
    }
    if (loop && smoke) throw std::invalid_argument("--loop requires real-time pacing");
    std::unique_ptr<MoveInput> move_input;
    std::shared_ptr<BoosterWalk> walker;
    if (loop) move_input = std::make_unique<MoveInput>();
    if (loop || odometry_test) {
        walker = std::make_shared<BoosterWalk>(sim.model_map());
        sim.set_robot_controller(1, walker);
    }
    const auto& mapping = sim.model_map();
    ContactOdometry odometry(model, mapping.qpos_adr, mapping.dof_adr);
    std::array<double, 3> origin{};
    std::unique_ptr<HeadCamera> head;
    if (camera) head = std::make_unique<HeadCamera>(model);

    const auto yaw_of = [](const auto& quat) {
        const auto& [w, x, y, z] = quat;
        return std::atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
    };
    auto deadline = std::chrono::steady_clock::now();
    const uint64_t ticks = odometry_test ? 650 : smoke ? (scenario ? 400 : 50) : 0;
    for (uint64_t tick = 1; ticks == 0 || tick <= ticks; ++tick) {
        // Test fixture only. In the closed loop, the robot can leave its spawn
        // point. Hide/restore the ball relative to the robot, never move the
        // robot or provide ground truth to its controller or detector.
        if (scenario && (tick % 400 == 101 || tick % 400 == 251)) {
            const bool hidden = tick % 400 == 101;
            if (loop) {
                const auto before_relocation = sim.capture_states();
                const auto& base = before_relocation.robots.at(0).base;
                const auto yaw = yaw_of(base.quat);
                const double dist = hidden ? -2.0 : 1.8;
                sim.relocate_ball(base.x + dist * std::cos(yaw), base.y + dist * std::sin(yaw));
            } else {
                sim.relocate_ball(hidden ? -2.0 : 1.38, 0);
            }
        }
        auto move = move_input ? move_input->next() : MoveInput::Velocity{};
        if (odometry_test) {
            // Fixed 50 Hz schedule: stand 2s, straight 3s, settle 2s,
            // turn 2s, settle 2s, then observe rest for 2s.
            if (tick > 100 && tick <= 250) move[0] = 0.45;
            if (tick > 350 && tick <= 450) move[2] = 0.5;
        }
        if (walker) walker->move(move);
        for (int i = 0; i < 20; ++i) sim.step_once();
        const auto batch = sim.capture_states();
        const auto& robot = batch.robots.at(0);
        const auto& base = robot.base;
        const auto& imu = robot.imu;
        if (batch.robots.size() != 1 || !batch.ball_valid || !robot.head.valid ||
            (!walker && (base.z < 0.50 || base.z > 0.60))) {
            throw std::runtime_error("expected one standing K1 and a ball");
        }
        const auto& odom = odometry.update(robot.sim_time, imu, robot.joints, sim.data());
        if (loop || odometry_test) {
            const double yaw = yaw_of(base.quat);
            // Diagnostics on a separate stream. Telemetry and the actor never consume this pose.
            std::cerr << nlohmann::json{
                {"ns", robot.step_count * 1000000ULL},
                {"pose", {base.x, base.y, yaw}},
                {"move", move},
                {"odom", odom},
            }.dump() << '\n';
        }
        if (smoke && scenario) {
            const double yaw = yaw_of(base.quat);
            if (tick == 1) origin = {base.x, base.y, yaw};
            if (tick == 400) {
                const double c = std::cos(origin[2]), s = std::sin(origin[2]);
                const double dx = base.x - origin[0], dy = base.y - origin[1];
                const std::array<double, 3> actual{c * dx + s * dy, -s * dx + c * dy,
                    std::remainder(yaw - origin[2], 2 * std::numbers::pi_v<double>)};
                // Test diagnostics only. Never feed pose truth to the bridge or soccer nodes.
                std::cerr << nlohmann::json{
                    {"pose", actual}, {"odom", odom},
                    {"base_displacement_m", std::hypot(actual[0], actual[1])},
                    {"odometry_displacement_m", std::hypot(odom[0], odom[1])},
                    {"position_error_m", std::hypot(odom[0] - actual[0], odom[1] - actual[1])},
                }.dump() << std::endl;
            }
        }
        nlohmann::json sample = {
            {"ns", robot.step_count * 1000000ULL},
            {"rpy", imu.rpy}, {"gyro", imu.gyro}, {"acc", imu.acc},
            {"head_pos", robot.head.position}, {"head_quat", robot.head.quat},
            {"odom", odom},
        };
        for (const auto& joint : robot.joints) {
            sample["q"].push_back(joint.q);
            sample["dq"].push_back(joint.dq);
        }
        if (head && tick % 10 == 0) sample["jpeg"] = head->capture(model, sim.data());
        std::cout << sample.dump() << std::endl;
        if (!std::cout) return 1;
        if (!smoke && !odometry_test) {
            deadline += 20ms;
            if (deadline + 100ms < std::chrono::steady_clock::now())
                deadline = std::chrono::steady_clock::now();
            std::this_thread::sleep_until(deadline);
        }
    }
} catch (const std::exception& error) {
    std::cerr << "K1-SIM: " << error.what() << '\n';
    return 1;
}
