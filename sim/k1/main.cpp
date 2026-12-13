#include <chrono>
#include <cmath>
#include <iostream>
#include <memory>
#include <nlohmann/json.hpp>
#include <thread>

#include "camera.hpp"
#include "module/SdkBridge/src/OdometryModel.hpp"
#include "module/Simulation/src/SimCore.hpp"
#include "shared/util/Config.hpp"
#include "walk.hpp"

using k1sim::module::sdkbridge::OdometryModel;
using namespace std::chrono_literals;

int main(int argc, char** argv) try {
    bool smoke = false, camera = false, scenario = false, loop = false;
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--smoke") smoke = true;
        else if (arg == "--camera") camera = true;
        else if (arg == "--scenario") scenario = true;
        else if (arg == "--loop") loop = true;
        else throw std::invalid_argument("expected --camera, --scenario, --smoke or --loop");
    }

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
    if (loop) {
        move_input = std::make_unique<MoveInput>();
        walker = std::make_shared<BoosterWalk>(sim.model_map());
        sim.set_robot_controller(1, walker);
    }
    auto params = OdometryModel::load_config(k1sim::config::load("odometry.yaml"));
    params.seed = 42;
    params.from_start = true;
    OdometryModel odometry(params);
    OdometryModel::Estimate origin;
    std::unique_ptr<HeadCamera> head;
    if (camera) head = std::make_unique<HeadCamera>(model);

    const auto yaw_of = [](const auto& quat) {
        const auto& [w, x, y, z] = quat;
        return std::atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
    };
    auto deadline = std::chrono::steady_clock::now();
    for (uint64_t tick = 1; !smoke || tick <= (scenario ? 400 : 50); ++tick) {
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
        const auto move = move_input ? move_input->next() : MoveInput::Velocity{};
        if (walker) walker->move(move);
        for (int i = 0; i < 20; ++i) sim.step_once();
        const auto batch = sim.capture_states();
        const auto& robot = batch.robots.at(0);
        const auto& base = robot.base;
        const auto& imu = robot.imu;
        if (batch.robots.size() != 1 || !batch.ball_valid || !robot.head.valid ||
            (!loop && (base.z < 0.50 || base.z > 0.60))) {
            throw std::runtime_error("expected one standing K1 and a ball");
        }
        // Use the base orientation just like NUSim's StatePublisher. IMU is a separate sensor.
        const double yaw = yaw_of(base.quat);
        const auto& odom = odometry.update(robot.sim_time, base.x, base.y, yaw,
                                           base.lin_vel[0], base.lin_vel[1], base.ang_vel[2]);
        if (loop) {
            // Diagnostics on a separate stream. Telemetry and the actor never consume this pose.
            std::cerr << nlohmann::json{
                {"ns", robot.step_count * 1000000ULL},
                {"pose", {base.x, base.y, yaw}},
                {"move", move},
                {"odom", {odom.x, odom.y, odom.yaw}},
            }.dump() << '\n';
        }
        if (smoke && scenario) {
            if (tick == 1) origin = {base.x, base.y, yaw};
            if (tick == 400) {
                const auto actual = OdometryModel::from_start({base.x, base.y, yaw}, origin);
                // Test diagnostics only. Never feed pose truth to the bridge or soccer nodes.
                std::cerr << nlohmann::json{
                    {"base_displacement_m", std::hypot(actual.x, actual.y)},
                    {"odometry_displacement_m", std::hypot(odom.x, odom.y)},
                    {"position_error_m", std::hypot(odom.x - actual.x, odom.y - actual.y)},
                }.dump() << std::endl;
            }
        }
        nlohmann::json sample = {
            {"ns", robot.step_count * 1000000ULL},
            {"rpy", imu.rpy}, {"gyro", imu.gyro}, {"acc", imu.acc},
            {"head_pos", robot.head.position}, {"head_quat", robot.head.quat},
            {"odom", {odom.x, odom.y, odom.yaw}},
        };
        for (const auto& joint : robot.joints) {
            sample["q"].push_back(joint.q);
            sample["dq"].push_back(joint.dq);
        }
        if (head && tick % 10 == 0) sample["jpeg"] = head->capture(model, sim.data());
        std::cout << sample.dump() << std::endl;
        if (!std::cout) return 1;
        if (!smoke) {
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
