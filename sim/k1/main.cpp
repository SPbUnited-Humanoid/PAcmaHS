#include <chrono>
#include <iostream>
#include <memory>
#include <nlohmann/json.hpp>
#include <thread>

#include "camera.hpp"
#include "module/SdkBridge/src/OdometryModel.hpp"
#include "module/Simulation/src/SimCore.hpp"
#include "shared/util/Config.hpp"

using k1sim::module::sdkbridge::OdometryModel;
using namespace std::chrono_literals;

int main(int argc, char** argv) try {
    bool smoke = false, camera = false, scenario = false;
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--smoke") smoke = true;
        else if (arg == "--camera") camera = true;
        else if (arg == "--scenario") scenario = true;
        else throw std::invalid_argument("expected --camera, --scenario or --smoke");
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
    auto params = OdometryModel::load_config(k1sim::config::load("odometry.yaml"));
    params.seed = 42;
    params.from_start = true;
    OdometryModel odometry(params);
    std::unique_ptr<HeadCamera> head;
    if (camera) head = std::make_unique<HeadCamera>(model);

    auto deadline = std::chrono::steady_clock::now();
    for (uint64_t tick = 1; !smoke || tick <= (scenario ? 400 : 50); ++tick) {
        // A fixed test fixture. Never consume a position or a command from a client.
        if (scenario && tick % 400 == 101) sim.relocate_ball(-2, 0);
        if (scenario && tick % 400 == 251) sim.relocate_ball(1.38, 0);
        for (int i = 0; i < 20; ++i) sim.step_once();
        const auto batch = sim.capture_states();
        const auto& robot = batch.robots.at(0);
        const auto& base = robot.base;
        const auto& imu = robot.imu;
        if (batch.robots.size() != 1 || !batch.ball_valid || !robot.head.valid ||
            base.z < 0.50 || base.z > 0.60) {
            throw std::runtime_error("expected one standing K1 and a ball");
        }
        const auto& odom = odometry.update(robot.sim_time, base.x, base.y, imu.rpy[2],
                                           base.lin_vel[0], base.lin_vel[1], base.ang_vel[2]);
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
