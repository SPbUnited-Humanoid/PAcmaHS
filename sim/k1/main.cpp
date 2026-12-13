#include <chrono>
#include <cmath>
#include <iostream>
#include <memory>
#include <nlohmann/json.hpp>
#include <thread>

#include "module/Simulation/src/SimCore.hpp"
#include "shared/util/Config.hpp"
#include "walk.hpp"
#include "world.hpp"

using namespace std::chrono_literals;

static void test_timing() {
    using Clock = std::chrono::steady_clock;
    const auto origin = Clock::time_point{};
    for (const int fps : {5, 10, 15, 20, 25, 30}) {
        SimTiming timing;
        timing.set(fps, 200, origin);
        int frames = 0;
        for (int tick = 1; tick <= 50; ++tick) {
            const bool frame = timing.frame_due();
            frames += frame;
            // Deliberately too slow. The wall time must not affect phase.
            timing.sample(true, frame, origin + (tick == 50 ? 2s : 0s));
        }
        if (frames != fps || !timing.measured() || !timing.limited() ||
            timing.factor() != .5 || timing.fps() != fps * .5)
            throw std::runtime_error("K1 camera phase or overload measurement failed");
        timing.set(fps, 50, origin);
        if (timing.measured() || timing.limited())
            throw std::runtime_error("K1 timing retained stale settings metrics");
        for (int tick = 1; tick <= 50; ++tick)
            timing.sample(true, timing.frame_due(), origin + (tick == 50 ? 2s : 0s));
        if (!timing.measured() || timing.limited() || timing.factor() != .5)
            throw std::runtime_error("K1 configured slow motion is not overload");
    }
}

// Isolated regression fixture. Toppling is deliberately not a pipe command.
static void test_world(World& world) {
    // Integrate real contact samples before the first roster edit. Comparing
    // at the same simulated instant catches odometer resets even at rest.
    const auto observe = [&]() {
        auto& core = world.core();
        const auto robot = core.capture_states().robots.front();
        std::lock_guard lock(core.mutex());
        return world.odometry().update(robot.sim_time, robot.imu, robot.joints, core.data());
    };
    for (int tick = 0; tick < 30; ++tick) {
        for (int i = 0; i < 20; ++i) world.core().step_once();
        observe();
    }
    const auto odom = observe();
    if (mju_norm3(odom.data()) < 1e-8) throw std::runtime_error("Odometry fixture did not integrate");
    const auto change = [&](const nlohmann::json& request, std::size_t count) {
        const auto before = world.core().capture_states();
        const auto result = world.execute(request);
        const auto after = world.core().capture_states();
        const auto& active = before.robots.front();
        const auto& kept = after.robots.front();
        if (result["robots"].size() != count ||
            active.step_count != kept.step_count || active.sim_time != kept.sim_time ||
            active.base.x != kept.base.x || active.base.y != kept.base.y ||
            active.base.quat != kept.base.quat || active.base.lin_vel != kept.base.lin_vel ||
            before.ball_centre != after.ball_centre || observe() != odom)
            throw std::runtime_error("Changing the roster disturbed the active K1 or its odometry");
    };
    for (int count = 2; count <= 6; ++count)
        change({{"type", "addRobot"}, {"team", count <= 3 ? "blue" : "red"}, {"mode", "static"}}, count);
    change({{"type", "removeRobot"}, {"id", "red-2"}}, 5);
    change({{"type", "addRobot"}, {"team", "red"}, {"mode", "static"}}, 6);
    for (int i = 3; i >= 1; --i)
        change({{"type", "removeRobot"}, {"id", "red-" + std::to_string(i)}}, i + 2);
    std::cout << "Expanded and reduced 3v3 roster: preserved nonzero odometry " << nlohmann::json(odom) << std::endl;
    auto& sim = world.core();
    for (int i = 0; i < 250; ++i) sim.step_once();
    for (const int id : {1, 3}) {
        sim.topple_robot(id);
        for (int i = 0; i < 20; ++i) sim.step_once();
        const auto before = sim.capture_states();
        const auto& fallen = before.robots[id - 1];
        const double x = id, y = 1.25;
        const auto name = "blue-" + std::to_string(id);
        const auto drag = world.execute({{"type", "moveRobot"}, {"id", name}, {"x", x}, {"y", y}});
        if (!drag["robots"][id - 1]["fallen"]) throw std::runtime_error("Missing physical fall flag");
        const auto moved = sim.capture_states().robots[id - 1];
        if (moved.base.x != x || moved.base.y != y || moved.base.z >= .4 ||
            moved.base.z != fallen.base.z || moved.base.quat != fallen.base.quat)
            throw std::runtime_error("Dragging changed a fallen robot's orientation or height");
        for (std::size_t i = 0; i < moved.joints.size(); ++i)
            if (moved.joints[i].q != fallen.joints[i].q || moved.joints[i].dq != 0)
                throw std::runtime_error("Dragging changed joint angles or retained momentum");
        const auto reset = world.execute({{"type", "resetRobot"}, {"id", name}});
        if (reset["robots"][id - 1]["fallen"]) throw std::runtime_error("Stale physical fall flag");
        const auto after = sim.capture_states();
        const auto& robot = after.robots[id - 1];
        if (robot.base.x != x || robot.base.y != y || robot.base.z < .5 ||
            robot.base.quat[1] != 0 || robot.base.quat[2] != 0 ||
            mju_norm3(robot.base.lin_vel.data()) != 0 || mju_norm3(robot.base.ang_vel.data()) != 0)
            throw std::runtime_error("Reset failed to stand the selected robot still at its position");
        for (const auto& joint : robot.joints)
            if (joint.dq != 0) throw std::runtime_error("Reset retained joint velocity");
        if (after.ball_centre != before.ball_centre ||
            after.robots[1].base.x != before.robots[1].base.x ||
            after.robots[1].reset_count != before.robots[1].reset_count ||
            after.robots[1].sim_time != before.robots[1].sim_time)
            throw std::runtime_error("Reset disturbed the surrounding world");
        for (int i = 0; i < 500; ++i) sim.step_once();
        if (sim.capture_states().robots[id - 1].base.z < .5)
            throw std::runtime_error("Reset robot did not hold the ready posture");
    }
    std::cout << "Active and passive K1: fallen pose retained on drag, scoped upright reset OK" << std::endl;
}

// Exercise the actual six policies and MuJoCo dynamics, not just snapshot
// editing. The same positive body-frame vx must drive red and blue in
// opposite field directions without moving a teammate assigned zero.
static void test_agents(World& world) {
    using Json = nlohmann::json;
    auto& sim = world.core();
    const auto roster = world.execute({{"type", "configureMatch"}, {"format", "teams"},
                                       {"working", "all"}})["robots"];
    if (roster.size() != 6) throw std::runtime_error("Expected a complete 3v3 roster");
    const auto command = [&](int slot, uint64_t tick, double vx) {
        const auto& robot = roster[slot];
        return Json{{"kind", "pacmahs-sim-control"}, {"id", robot["id"]},
                    {"generation", robot["generation"]}, {"tick", tick},
                    {"codeStatus", "running"}, {"vx", vx}, {"vy", 0.}, {"vyaw", 0.}};
    };
    double previous = sim.capture_states().robots.front().sim_time;
    for (uint64_t t = 1; t <= 170; ++t) {
        if (t > 1 && t % 2 == 1) {
            for (int i = 0; i < 6; ++i) {
                if (!world.control(command(i, t - 1, t > 50 && i != 1 ? .45 : 0.), t))
                    throw std::runtime_error("Rejected valid controller output");
            }
        }
        world.advance_agents(t);
        for (int i = 0; i < 20; ++i) sim.step_once();
        const auto frame = sim.capture_states();
        if (frame.robots.front().sim_time <= previous)
            throw std::runtime_error("World clock did not advance");
        previous = frame.robots.front().sim_time;
        for (const auto& robot : frame.robots)
            if (robot.sim_time != previous) throw std::runtime_error("K1 clocks diverged");
    }
    const auto final = world.tick(sim.capture_states(), 170)["robots"];
    for (int i = 0; i < 6; ++i) {
        const auto dx = final[i]["x"].get<double>() - roster[i]["x"].get<double>();
        if (final[i]["fallen"] || (i == 1 ? std::abs(dx) > .05 : (i < 3 ? dx : -dx) < .3))
            throw std::runtime_error("Wrong K1 displacement: " + final[i].dump());
    }

    auto output = command(0, 170, .45);
    if (world.control(output, 170) || world.control(output, 186) ||
        world.control(command(0, 170, 1.7), 171) || !world.control(output, 171) ||
        world.control(output, 171))
        throw std::runtime_error("Future, stale, invalid or replayed agent tick accepted");
    auto crash = command(0, 170, 0.);
    crash["codeStatus"] = "crashed";
    if (!world.control(crash, 171) || world.control(command(0, 172, .45), 173))
        throw std::runtime_error("Controller crash did not latch");
    for (const auto mode : {"static", "active"}) {
        world.execute({{"type", "setRobotMode"}, {"id", "blue-1"}, {"mode", mode}});
        if (world.control(command(0, 172, .45), 173))
            throw std::runtime_error("Retired agent controlled a reused slot");
    }
    for (const auto id : {"blue-1", "blue-2", "blue-3"})
        world.execute({{"type", "removeRobot"}, {"id", id}});
    if (world.source() != 4) throw std::runtime_error("Telemetry source did not switch to red-1");
    const auto duel = world.execute({{"type", "configureMatch"}, {"format", "duel"}, {"working", "one"}});
    if (world.source() != 1 || duel["robots"].size() != 2 || duel["robots"][1]["id"] != "red-1" ||
        duel["robots"][1]["mode"] != "static" || duel["robots"][0]["mode"] != "active")
        throw std::runtime_error("Wrong duel lineup");
    std::cout << "3v3: independent policies, shared clock, mailbox guards and source changes OK" << std::endl;
}

int main(int argc, char** argv) try {
    bool control = false, smoke = false, camera = false, scenario = false, loop = false, odometry_test = false;
    const bool world_test = argc == 2 && std::string(argv[1]) == "--world-test";
    for (int i = 1; !world_test && i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--control") control = true;
        else if (arg == "--smoke") smoke = true;
        else if (arg == "--camera") camera = true;
        else if (arg == "--scenario") scenario = true;
        else if (arg == "--loop") loop = true;
        else if (arg == "--odometry-test") odometry_test = true;
        else throw std::invalid_argument("expected --control, --camera, --scenario, --smoke, --loop or --odometry-test");
    }

    if (control && (smoke || loop || odometry_test))
        throw std::invalid_argument("--control requires dedicated stdin and real-time pacing");
    if (odometry_test && (loop || smoke || scenario || camera))
        throw std::invalid_argument("--odometry-test is a standalone fixed-step fixture");

    k1sim::SimCore::Config config;
    config.model_path = "models/k1/k1_scene_robocup_middle.xml";
    const auto gains = k1sim::config::load("gains.yaml");
    config.kp = gains["kp"].as<decltype(config.kp)>();
    config.kd = gains["kd"].as<decltype(config.kd)>();
    World world(config, camera, control || world_test);
    if (world_test) {
        test_timing();
        test_world(world);
        test_agents(world);
        return 0;
    }
    std::unique_ptr<WorldInput> input;
    if (control) {
        input = std::make_unique<WorldInput>();
        std::cout << nlohmann::json{{"kind", "pacmahs-sim-ready"},
                                    {"snapshot", world.execute({{"type", "snapshot"}})}}.dump() << std::endl;
    }
    if (loop && smoke) throw std::invalid_argument("--loop requires real-time pacing");
    std::unique_ptr<MoveInput> move_input;
    std::shared_ptr<BoosterWalk> walker;
    if (loop) move_input = std::make_unique<MoveInput>();
    if (loop || odometry_test) {
        walker = std::make_shared<BoosterWalk>(world.core().model_map());
        world.core().set_robot_controller(1, walker);
    }
    std::array<double, 3> origin{};
    const uint64_t ticks = odometry_test ? 650 : smoke ? (scenario ? 400 : 50) : 0;
    for (uint64_t tick = 1; ticks == 0 || tick <= ticks; ++tick) {
        if (input && !input->poll(world, tick)) return 0;
        if (control) world.advance_agents(tick);
        auto& sim = world.core();
        const auto* model = sim.model();
        // Test fixture only. In the closed loop, the robot can leave its spawn
        // point. Hide/restore the ball relative to the robot, never move the
        // robot or provide ground truth to its controller or detector.
        if (!control && scenario && (tick % 400 == 101 || tick % 400 == 251)) {
            const bool hidden = tick % 400 == 101;
            if (loop) {
                const auto before_relocation = sim.capture_states();
                const auto& base = before_relocation.robots.at(0).base;
                const auto yaw = World::yaw_of(base.quat);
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
        if (control && tick % 2 == 0) std::cout << world.tick(batch, tick).dump() << '\n';
        const auto& robot = batch.robots.at(world.source() - 1);
        const auto& base = robot.base;
        const auto& imu = robot.imu;
        if ((!control && batch.robots.size() != 1) || !batch.ball_valid || !robot.head.valid ||
            (!control && !walker && (base.z < 0.50 || base.z > 0.60))) {
            throw std::runtime_error("invalid K1 scene or sensor state");
        }
        std::unique_lock lock(sim.mutex());
        const auto& odom = world.odometry().update(robot.sim_time, imu, robot.joints, sim.data());
        if (loop || odometry_test) {
            const double yaw = World::yaw_of(base.quat);
            // Diagnostics on a separate stream. Telemetry and the actor never consume this pose.
            std::cerr << nlohmann::json{
                {"ns", robot.step_count * 1000000ULL},
                {"pose", {base.x, base.y, yaw}},
                {"move", move},
                {"odom", odom},
            }.dump() << '\n';
        }
        if (smoke && scenario) {
            const double yaw = World::yaw_of(base.quat);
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
        if (control) sample["telemetrySource"] = world.telemetry_source();
        const bool frame = world.head() && world.timing().frame_due();
        if (frame) sample["jpeg"] = world.head()->capture(model, sim.data());
        lock.unlock();
        std::cout << sample.dump() << std::endl;
        if (!std::cout) return 1;
        world.timing().pace(!smoke && !odometry_test);
        world.timing().sample(bool(world.head()), frame);
    }
} catch (const std::exception& error) {
    std::cerr << "K1-SIM: " << error.what() << '\n';
    return 1;
}
