#pragma once

#include <algorithm>
#include <array>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <fcntl.h>
#include <iostream>
#include <memory>
#include <mutex>
#include <numbers>
#include <poll.h>
#include <stdexcept>
#include <string>
#include <unistd.h>
#include <vector>

#include <nlohmann/json.hpp>

#include "camera.hpp"
#include "module/Simulation/src/SimCore.hpp"
#include "odometry.hpp"
#include "timing.hpp"
#include "walk.hpp"

// One MuJoCo world, one clock and one desktop camera/telemetry feed. World
// observations and worker commands stay on the private managed process pipe.
class World {
    using Core = k1sim::SimCore;
    using Json = nlohmann::json;
    using XY = std::array<double, 2>;
    using Batch = k1sim::message::RobotStatesUpdate;
    using Clock = std::chrono::steady_clock;
    static constexpr int team_size = 3, max_count = team_size * 2;
    static constexpr uint64_t max_delay = 15; // 300 ms of simulated time at 50 Hz
    struct Formation {
        const char* id;
        const char* label;
        XY ball;
        std::array<XY, max_count> robots;
    };
    static constexpr Formation formations[] = {
        {"kickoff", "Начальный удар", {0, 0}, {{{-1.38, 0}, {-3, 2}, {-3, -2}, {1.38, 0}, {3, -2}, {3, 2}}}},
        {"defense", "Оборона", {-2.7, 0}, {{{-4, 0}, {-5, 1.5}, {-5, -1.5}, {-1.3, 0}, {-.5, -2}, {-.5, 2}}}},
        {"attack", "Атака", {4, 0}, {{{2.6, 0}, {2, 2}, {2, -2}, {5.4, 0}, {6, -2}, {6, 2}}}},
        {"blue-attack", "Атака синих", {0.06, 0}, {{{-0.75, 0}, {-1.75, 1.6}, {-6.45, 0}, {3, -0.6}, {3.6, 1.6}, {6.45, 0}}}},
    };

    // A virtual velocity gate, not a reconstruction of Booster firmware.
    // DAMP and PREP both use the same zero-input MuJoCo gait hold.
    enum class BodyMode { Damp, Prep, Walk };
    static const char* body_mode_name(BodyMode mode) {
        switch (mode) {
            case BodyMode::Damp: return "DAMP";
            case BodyMode::Prep: return "PREP";
            case BodyMode::Walk: return "WALK";
        }
        throw std::logic_error("Invalid virtual body mode");
    }

    // Index zero is unused: NUSim uses 1-based robot IDs internally. Logical
    // IDs never move when a different slot is removed and reused.
    struct Slot {
        bool present = false, working = false, crashed = false;
        bool external = false, demo_sensors = false;
        uint64_t generation = 0, last_tick = 0, last_head_tick = 0;
        BodyMode body_mode = BodyMode::Walk;
        uint64_t body_mode_revision = 0, body_mode_enter_tick = 0;
        MoveInput::Velocity desired{};
        std::shared_ptr<BoosterWalk> walker;
    };
    std::array<Slot, max_count + 1> slots_{};
    uint64_t generation_ = 0;
    int source_ = 1;
    uint64_t source_epoch_ = 1;
    std::unique_ptr<Core> core_;
    std::unique_ptr<ContactOdometry> odometry_;
    std::array<std::unique_ptr<ContactOdometry>, max_count + 1> demo_odometry_{};
    std::array<uint64_t, max_count + 1> demo_generation_{};
    std::unique_ptr<HeadCamera> head_;
    SimTiming timing_;
    std::string paused_jpeg_;
    Clock::time_point camera_renewal_{};
    const Formation* formation_ = &formations[0];
    bool paused_ = false;
    uint64_t managed_tick_ = 0, match_epoch_ = 0, match_start_ = 0, pacing_epoch_ = 0;

    // At most one operator drag on this managed world. Both clocks are
    // bounded so stalled input, slow playback and fast playback are safe.
    struct Push {
        int body = -1;
        int steps_left = 0;
        Clock::time_point expires{};
    } push_;

    void release(int body = -1) {
        if (push_.body < 0 || (body >= 0 && body != push_.body)) return;
        std::lock_guard lock(core_->mutex());
        std::fill_n(core_->data()->xfrc_applied + 6 * push_.body, 6, 0.);
        push_ = {};
    }

    int ball_body() const {
        const auto* model = core_->model();
        return model->jnt_bodyid[mj_name2id(model, mjOBJ_JOINT, "ball_free")];
    }

    void apply_force(const Json& request) {
        const bool ball = request.contains("id") && request["id"] == "ball";
        const int body = ball ? ball_body() : core_->model_map(robot_id(request)).root_body_id;
        for (auto key : {"fx", "fy", "fz"})
            if (!request.contains(key) || !request[key].is_number())
                throw std::invalid_argument("Expected numeric force in newtons");
        const std::array<double, 3> force{request["fx"].get<double>(), request["fy"].get<double>(),
                                          request["fz"].get<double>()};
        const double magnitude = std::hypot(force[0], force[1], force[2]);
        if (!(magnitude <= (ball ? 10. : 100.)))
            throw std::invalid_argument("Force exceeds simulation limit");
        if (magnitude == 0) return release(body); // release is idempotent, including on pause
        if (paused_) throw std::invalid_argument("Resume the simulation before applying force");
        release();
        std::lock_guard lock(core_->mutex());
        std::copy(force.begin(), force.end(), core_->data()->xfrc_applied + 6 * body);
        push_ = {body, 100, Clock::now() + std::chrono::milliseconds(250)};
    }

    static const char* team(int id) { return id <= team_size ? "blue" : "red"; }
    static double heading(int id) { return id <= team_size ? 0 : std::numbers::pi_v<double>; }
    static std::string name(int id) {
        return std::string(team(id)) + "-" + std::to_string((id - 1) % team_size + 1);
    }
    static XY parking(int id) { return {-18., 2. * id}; }

    static std::unique_ptr<Core> load(const Core::Config& config) {
        auto core = std::make_unique<Core>(config);
        core->load_model();
        const auto* model = core->model();
        if (model->nu != 22 * config.robots || model->opt.timestep != 0.001 ||
            mj_name2id(model, mjOBJ_JOINT, "ball_free") < 0 ||
            mj_name2id(model, mjOBJ_BODY, "goal_pos_x") < 0 ||
            mj_name2id(model, mjOBJ_BODY, "goal_neg_x") < 0)
            throw std::runtime_error("unexpected K1 scene");
        return core;
    }

    void reset_odometry() {
        const auto& map = core_->model_map(source_);
        odometry_ = std::make_unique<ContactOdometry>(core_->model(), map.qpos_adr, map.dof_adr,
                                                      k1sim::robot_prefix(source_ - 1));
    }

    // Keep the existing source when possible. A working robot takes priority
    // over a static one. Never read a parked slot, even if blue-1 was removed.
    void update_source() {
        int first = 0, working = 0;
        for (int id = 1; id <= max_count; ++id) {
            if (head_) head_->set_hidden(core_->model_map(id).root_body_id, !slots_[id].present);
            if (!slots_[id].present) continue;
            if (!first) first = id;
            if (!working && slots_[id].working) working = id;
        }
        const int next = working ? (slots_[source_].working ? source_ : working) :
                                   (slots_[source_].present ? source_ : first);
        if (!next) throw std::logic_error("No K1 in the simulation");
        if (next != source_) {
            source_ = next;
            ++source_epoch_;
            reset_odometry();
            if (head_) head_->select(core_->model(), k1sim::robot_prefix(source_ - 1));
        }
    }

    void invalidate(Slot& slot) {
        slot.generation = ++generation_;
        slot.last_tick = slot.last_head_tick = 0;
        slot.demo_sensors = false;
        slot.body_mode_revision = 0;
        slot.body_mode_enter_tick = managed_tick_;
        slot.crashed = false;
        slot.desired = {};
        if (slot.walker) slot.walker->reset();
    }

    void set_slot(int id, bool present, bool working) {
        release(core_->model_map(id).root_body_id);
        auto& slot = slots_[id];
        slot.present = present;
        slot.working = present && working;
        slot.body_mode = BodyMode::Walk;
        slot.external = false;
        if (slot.working && !slot.walker)
            slot.walker = std::make_shared<BoosterWalk>(core_->model_map(id), true);
        invalidate(slot);
        core_->set_robot_controller(id, slot.working ? slot.walker : nullptr);
    }

    // NUSim clears velocities, actuator commands, forces and solver caches for
    // this body only. A drag retains the complete pose, including any fall.
    void place_robot(int id, XY pos, double yaw, const k1sim::message::SimStateUpdate* pose = nullptr) {
        release(core_->model_map(id).root_body_id);
        core_->reset_robot(id);
        invalidate(slots_[id]);
        std::lock_guard lock(core_->mutex());
        const auto& map = core_->model_map(id);
        double* root = core_->data()->qpos + map.root_qpos_adr;
        root[0] = pos[0];
        root[1] = pos[1];
        if (pose) {
            root[2] = pose->base.z;
            std::copy_n(pose->base.quat.begin(), 4, root + 3);
            for (std::size_t i = 0; i < map.qpos_adr.size(); ++i)
                core_->data()->qpos[map.qpos_adr[i]] = pose->joints[i].q;
        } else {
            root[3] = std::cos(yaw / 2);
            root[4] = root[5] = 0;
            root[6] = std::sin(yaw / 2);
        }
        mj_forward(core_->model(), core_->data());
        if (id == source_) reset_odometry();
    }

    void place_ball(XY pos) {
        release(ball_body());
        core_->relocate_ball(pos[0], pos[1]);
        std::lock_guard lock(core_->mutex());
        const auto* model = core_->model();
        auto* data = core_->data();
        const int joint = mj_name2id(model, mjOBJ_JOINT, "ball_free");
        const int dof = model->jnt_dofadr[joint];
        std::fill_n(data->qfrc_applied + dof, 6, 0.);
        std::fill_n(data->qacc_warmstart + dof, 6, 0.);
        std::fill_n(data->xfrc_applied + 6 * model->jnt_bodyid[joint], 6, 0.);
        mj_forward(model, data);
    }

    static double distance(XY a, XY b) { return std::hypot(a[0] - b[0], a[1] - b[1]); }

    bool occupied(const Batch& state, XY point, int moving) const {
        if (moving && distance(point, {state.ball_centre[0], state.ball_centre[1]}) < .38) return true;
        for (int id = 1; id <= max_count; ++id) {
            if (!slots_[id].present || id == moving) continue;
            const auto& base = state.robots[id - 1].base;
            if (distance(point, {base.x, base.y}) < (moving ? .6 : .38)) return true;
        }
        return false;
    }

    void add(int start, bool working) {
        int id = start;
        while (id < start + team_size && slots_[id].present) ++id;
        if (id == start + team_size) throw std::invalid_argument("Team already has three K1s");
        const auto state = core_->capture_states();
        auto point = formation_->robots[id - 1];
        for (int j = 0; occupied(state, point, id); ++j) {
            if (j >= 10) throw std::runtime_error("No clear starting position");
            point = {-5.0 + j, 3.5};
        }
        set_slot(id, true, working);
        place_robot(id, point, heading(id));
        update_source();
    }

    void remove(int id) {
        if (std::count_if(slots_.begin(), slots_.end(), [](const Slot& s) { return s.present; }) == 1)
            throw std::invalid_argument("Keep at least one K1 in the simulation");
        set_slot(id, false, false);
        update_source();
        place_robot(id, parking(id), 0);
    }

    void apply(const Formation& preset) {
        formation_ = &preset;
        for (int id = 1; id <= max_count; ++id)
            if (slots_[id].present) place_robot(id, preset.robots[id - 1], heading(id));
        place_ball(preset.ball);
    }

    void reset_match() {
        // Keep the transport clock and controller tick numbers monotonic.
        // Rewinding mjData would break source timestamps and stale guards.
        // Reset each body, the ball and the walking policy in the same model.
        release();
        for (auto& slot : slots_) slot.external = false;
        apply(formations[0]);
        for (int id = 1; id <= max_count; ++id)
            if (!slots_[id].present) place_robot(id, parking(id), 0);
        match_start_ = core_->step_count();
        ++match_epoch_;
        ++source_epoch_;
        ++pacing_epoch_;
    }

    void rotate_robot(const Json& request) {
        const int id = robot_id(request);
        if (!request.contains("yaw") || !request["yaw"].is_number() ||
            !(std::abs(request["yaw"].get<double>()) <= std::numbers::pi_v<double>))
            throw std::invalid_argument("Expected yaw between -pi and pi");
        auto pose = core_->capture_states().robots[id - 1];
        auto& base = pose.base;
        if (BoosterWalk::fallen(base.z, base.quat.data()))
            throw std::invalid_argument("Stand the robot upright before rotating");
        // Rotate about the field's vertical axis, preserving tilt and joints.
        const double half = (request["yaw"].get<double>() - yaw_of(base.quat)) / 2;
        const double rotation[4]{std::cos(half), 0, 0, std::sin(half)};
        const auto original = base.quat;
        mju_mulQuat(base.quat.data(), rotation, original.data());
        place_robot(id, {base.x, base.y}, 0, &pose);
    }

    void configure(const Json& format, const Json& working) {
        if ((format != "solo" && format != "duel" && format != "teams") ||
            (working != "one" && working != "team" && working != "all"))
            throw std::invalid_argument("Invalid match format or working selection");
        for (int id = 1; id <= max_count; ++id) {
            const bool present = id == 1 || format == "teams" ||
                                 (format == "duel" && id == team_size + 1);
            const bool active = id == 1 || working == "all" || (id <= team_size && working == "team");
            const bool was_present = slots_[id].present;
            set_slot(id, present, active);
            if (was_present && !present) place_robot(id, parking(id), 0);
        }
        if (source_ != 1) ++source_epoch_;
        source_ = 1;
        if (head_) head_->select(core_->model(), "");
        update_source();
        apply(formations[0]);
        match_start_ = core_->step_count();
    }

    Json observations(const Batch& state) const {
        if (!state.ball_valid) throw std::runtime_error("Missing simulation ball");
        Json robots = Json::array();
        for (int id = 1; id <= max_count; ++id) {
            const auto& slot = slots_[id];
            if (!slot.present) continue;
            const auto& base = state.robots[id - 1].base;
            robots.push_back({{"id", name(id)}, {"team", team(id)}, {"active", id == source_},
                              {"mode", slot.working ? "active" : "static"}, {"generation", slot.generation},
                              {"fallen", BoosterWalk::fallen(base.z, base.quat.data())},
                              {"x", base.x}, {"y", base.y}, {"yaw", yaw_of(base.quat)}});
            if (slot.working) {
                robots.back()["bodyMode"] = body_mode_name(slot.body_mode);
                robots.back()["bodyModeRevision"] = slot.body_mode_revision;
            }
        }
        return {{"robots", std::move(robots)}, {"ball", {{"x", state.ball_centre[0]}, {"y", state.ball_centre[1]}}}};
    }

    // MuJoCo body poses are already in field coordinates. Strip only the
    // NUSim slot prefix so every player can share one immutable K1 mesh.
    void attach_poses(Json& result) {
        std::lock_guard lock(core_->mutex());
        const auto* model = core_->model();
        const auto* data = core_->data();
        const auto pose = [&](Json& target, int body) {
            const auto* p = data->xpos + 3 * body;
            const auto* q = data->xquat + 4 * body;
            target["position"] = {p[0], p[1], p[2]};
            target["quaternion"] = {q[0], q[1], q[2], q[3]};
        };
        pose(result["ball"], ball_body());
        for (auto& robot : result["robots"]) {
            const int id = robot_id(robot);
            const int root = core_->model_map(id).root_body_id;
            const auto prefix = k1sim::robot_prefix(id - 1);
            pose(robot, root);
            auto& links = robot["links"];
            for (int body = 1; body < model->nbody; ++body) {
                if (model->body_rootid[body] != root) continue;
                const char* raw = mj_id2name(model, mjOBJ_BODY, body);
                if (!raw) continue;
                const std::string key(raw);
                if (key.starts_with(prefix)) pose(links[key.substr(prefix.size())], body);
            }
        }
    }

    Json snapshot(bool scene = false) {
        const auto batch = core_->capture_states();
        auto result = observations(batch);
        result["simTime"] = batch.robots.front().sim_time;
        result["matchTime"] = (batch.robots.front().step_count - match_start_) * .001;
        result["matchEpoch"] = match_epoch_;
        result["speed"] = timing_.speed() / 100.;
        result["paused"] = paused_;
        if (scene) attach_poses(result);
        result["telemetrySource"] = telemetry_source();
        result["field"] = {{"length", 14}, {"width", 9}};
        result["timing"] = {
            {"cameraFps", timing_.camera_fps()}, {"speedPercent", timing_.speed()},
            {"actualFps", timing_.measured() && head_ ? Json(timing_.fps()) : Json(nullptr)},
            {"actualFactor", timing_.measured() ? Json(timing_.factor()) : Json(nullptr)},
            {"limited", timing_.limited()}, {"camera", bool(head_)}
        };
        result["robotCount"] = {{"min", 1}, {"max", max_count}};
        for (const auto& preset : formations)
            result["presets"].push_back({{"id", preset.id}, {"label", preset.label}});
        return result;
    }

    int find(const Json& value) const {
        if (!value.is_string()) return 0;
        for (int i = 1; i <= max_count; ++i)
            if (slots_[i].present && value == name(i)) return i;
        return 0;
    }

    int robot_id(const Json& request) const {
        const int id = request.contains("id") ? find(request["id"]) : 0;
        if (!id) throw std::invalid_argument("Unknown simulated robot");
        return id;
    }

    // Both windows can edit one world. Check the version on the physics
    // thread, not just at the caller: a slot may have been reused in transit.
    // Older unversioned 2D edits still use the same strict command shapes.
    void check_edit(Json& request) const {
        if (!request.contains("matchEpoch") && !request.contains("expectedGeneration")) {
            if (request["type"] == "setBodyMode")
                throw std::invalid_argument("Virtual body-mode commands require a match and robot generation");
            return;
        }
        if (!request.contains("matchEpoch") || !request["matchEpoch"].is_number_integer() ||
            request["matchEpoch"] != match_epoch_)
            throw std::invalid_argument("Simulation match changed; refresh the scene");
        request.erase("matchEpoch");
        const auto& type = request["type"];
        if (type == "moveRobot" || type == "resetRobot" || type == "setDemoSlot" || type == "removeRobot" ||
            type == "setRobotMode" || type == "setBodyMode" || type == "rotateRobot" ||
            (type == "applyForce" && request.contains("id") && request["id"] != "ball")) {
            const int id = request.contains("id") ? find(request["id"]) : 0;
            if (!id || !request.contains("expectedGeneration") ||
                !request["expectedGeneration"].is_number_integer() ||
                request["expectedGeneration"] != slots_[id].generation)
                throw std::invalid_argument("Simulated robot changed; refresh the scene");
            request.erase("expectedGeneration");
        }
    }

    void set_body_mode(const Json& request) {
        const int id = robot_id(request);
        auto& slot = slots_[id];
        if (!slot.working)
            throw std::invalid_argument("Only a working virtual robot has a body mode");
        if (id != source_)
            throw std::invalid_argument("The virtual telemetry robot changed; refresh the scene");
        if (!request.contains("expectedBodyModeRevision") ||
            !request["expectedBodyModeRevision"].is_number_integer() ||
            request["expectedBodyModeRevision"] != slot.body_mode_revision)
            throw std::invalid_argument("Virtual body mode changed; refresh the scene");
        const auto value = request.value("mode", Json(nullptr));
        const auto next = value == "DAMP" ? BodyMode::Damp :
                          value == "PREP" ? BodyMode::Prep :
                          value == "WALK" ? BodyMode::Walk :
                          throw std::invalid_argument("Unsupported virtual body mode");
        if (next == slot.body_mode) return;
        if (slot.body_mode == BodyMode::Damp && next == BodyMode::Walk)
            throw std::invalid_argument("DAMP to WALK is not allowed; select PREP first");
        if (next != BodyMode::Damp) {
            const auto pose = core_->capture_states().robots[id - 1].base;
            if (BoosterWalk::fallen(pose.z, pose.quat.data()))
                throw std::invalid_argument("Reset the fallen virtual robot on the field first");
        }
        slot.body_mode = next;
        ++slot.body_mode_revision;
        slot.body_mode_enter_tick = managed_tick_;
        slot.desired = {};
        slot.walker->move({});
    }

    static bool working_mode(const Json& request) {
        if (!request.contains("mode") || (request["mode"] != "active" && request["mode"] != "static"))
            throw std::invalid_argument("Expected static or active K1 mode");
        return request["mode"] == "active";
    }

    XY destination(const Json& request, int id) {
        if (!request.contains("x") || !request.contains("y") ||
            !request["x"].is_number() || !request["y"].is_number())
            throw std::invalid_argument("Expected numeric coordinates");
        const XY position{request["x"].get<double>(), request["y"].get<double>()};
        if (!(std::abs(position[0]) <= (id ? 6.7 : 6.85) && std::abs(position[1]) <= (id ? 4.2 : 4.4)))
            throw std::invalid_argument("Position outside the placement area");
        if (occupied(core_->capture_states(), position, id))
            throw std::invalid_argument("Position occupied by a robot or the ball");
        return position;
    }
public:
    SimTiming& timing() { return timing_; }

    World(Core::Config config, bool camera, bool managed) {
        if (managed) {
            const auto pos = formation_->robots[0];
            config.robots = max_count;
            config.spawns = {{pos[0], pos[1], 0}};
            for (int id = 2; id <= max_count; ++id) {
                const auto point = parking(id);
                config.spawns.push_back({point[0], point[1], 0});
            }
        }
        core_ = load(config);
        reset_odometry();
        if (camera) head_ = std::make_unique<HeadCamera>(core_->model());
        if (managed) {
            set_slot(1, true, true);
            update_source();
        }
    }

    Core& core() { return *core_; }
    ContactOdometry& odometry() { return *odometry_; }
    int source() const { return source_; }
    Json capture_demo_sensors(const Batch& state, uint64_t tick) {
        auto robots = Json::array();
        if (!head_ || !std::any_of(slots_.begin(), slots_.end(),
                                    [](const Slot& s) { return s.demo_sensors; })) return nullptr;
        std::unique_lock lock(core_->mutex());
        for (int id = 1; id <= max_count; ++id) {
            const auto& slot = slots_[id];
            if (!slot.working || !slot.demo_sensors) continue;
            const auto& sensor = state.robots[id - 1];
            if (!sensor.head.valid) continue;
            const auto prefix = k1sim::robot_prefix(id - 1);
            if (!demo_odometry_[id] || demo_generation_[id] != slot.generation) {
                const auto& map = core_->model_map(id);
                demo_odometry_[id] = std::make_unique<ContactOdometry>(
                    core_->model(), map.qpos_adr, map.dof_adr, prefix);
                demo_generation_[id] = slot.generation;
            }
            const auto& imu = sensor.imu;
            Json sample = {
                {"ns", sensor.step_count * 1000000ULL},
                {"rpy", imu.rpy}, {"gyro", imu.gyro}, {"acc", imu.acc},
                {"head_pos", sensor.head.position}, {"head_quat", sensor.head.quat},
                {"odom", demo_odometry_[id]->update(sensor.sim_time, imu, sensor.joints, core_->data())}
            };
            for (const auto& joint : sensor.joints) {
                sample["q"].push_back(joint.q);
                sample["dq"].push_back(joint.dq);
            }
            if (tick % 10 == 0) {
                head_->select(core_->model(), prefix);
                sample["jpeg"] = head_->capture(core_->model(), core_->data());
            }
            robots.push_back({{"id", name(id)}, {"generation", slot.generation},
                {"fallen", BoosterWalk::fallen(sensor.base.z, sensor.base.quat.data())},
                {"sample", std::move(sample)}});
        }
        if (tick % 10 == 0) head_->select(core_->model(), k1sim::robot_prefix(source_ - 1));
        return {{"kind", "demo-sensors"}, {"tick", tick}, {"matchEpoch", match_epoch_},
                {"matchTime", (state.robots.front().step_count - match_start_) * .001},
                {"robots", std::move(robots)}};
    }

    bool demo_head(const Json& message, uint64_t now) {
        if (paused_ || message.size() != 6 || !message.contains("id") || !message.contains("generation") ||
            !message["generation"].is_number_unsigned() || !message.contains("tick") || !message["tick"].is_number_unsigned() ||
            !message.contains("pitch") || !message["pitch"].is_number() ||
            !message.contains("yaw") || !message["yaw"].is_number()) return false;
        const int id = find(message["id"]);
        if (!id) return false;
        auto& slot = slots_[id];
        const auto at = message["tick"].get<uint64_t>();
        const double pitch = message["pitch"].get<double>(), yaw = message["yaw"].get<double>();
        if (!slot.working || !slot.demo_sensors || slot.crashed || message["generation"] != slot.generation ||
            !at || at >= now || now - at > max_delay || at <= slot.last_head_tick ||
            !std::isfinite(pitch) || !std::isfinite(yaw) ||
            std::abs(pitch) > std::numbers::pi_v<double> || std::abs(yaw) > std::numbers::pi_v<double>)
            return false;
        {
            std::lock_guard lock(core_->mutex());
            const auto& map = core_->model_map(id);
            const auto* root = core_->data()->qpos + map.root_qpos_adr;
            if (BoosterWalk::fallen(root[2], root + 3)) return false;
        }
        slot.walker->head_position(pitch, yaw);
        slot.last_head_tick = at;
        return true;
    }

    bool paused() const { return paused_; }
    uint64_t managed_tick() const { return managed_tick_; }
    uint64_t pacing_epoch() const { return pacing_epoch_; }
    Json telemetry_source() const {
        return {{"id", name(source_)}, {"epoch", source_epoch_}};
    }

    // Called with the physics lock held. The preview has its own wall-time
    // expiry: renew a still image without rendering the same scene on EGL.
    void attach_camera(Json& sample) {
        if (!head_) return;
        if (!paused_) {
            if (timing_.frame_due()) sample["jpeg"] = head_->capture(core_->model(), core_->data());
            return;
        }
        if (!paused_jpeg_.empty() && Clock::now() < camera_renewal_) return;
        if (paused_jpeg_.empty()) paused_jpeg_ = head_->capture(core_->model(), core_->data());
        sample["jpeg"] = paused_jpeg_;
        camera_renewal_ = Clock::now() + std::chrono::seconds(1);
    }

    static double yaw_of(const auto& quat) {
        const auto& [w, x, y, z] = quat;
        return std::atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
    }

    Json tick(const Batch& state, uint64_t number) const {
        auto result = observations(state);
        result["kind"] = "pacmahs-sim-tick";
        result["tick"] = number;
        result["simTime"] = state.robots.front().sim_time;
        return result;
    }

    // One mailbox per agent. Only a fresh, bounded command from the current
    // incarnation can move its model. A late crash can always stop it.
    bool control(const Json& message, uint64_t now) {
        if (!message.contains("id") || !message.contains("generation") ||
            !message.contains("tick") || !message["tick"].is_number_unsigned() ||
            !message.contains("codeStatus")) return false;
        const int id = find(message["id"]);
        if (!id) return false;
        auto& slot = slots_[id];
        const bool demo = message.value("kind", "") == "pacmahs-sim-demo-control";
        if (!slot.working || message["generation"] != slot.generation ||
            (slot.external ? (!demo || !slot.demo_sensors) : demo)) return false;
        const auto at = message["tick"].get<uint64_t>();
        const auto& status = message["codeStatus"];
        if (!at || at >= now) return false;
        if (status == "crashed") {
            slot.desired = {};
            slot.walker->head_position(0., 0.);
            slot.crashed = true;
            return true;
        }
        if (slot.crashed || at <= slot.last_tick || now - at > max_delay) return false;
        if (status == "starting") {
            slot.desired = {};
            return true;
        }
        if (status != "running" || !message.contains("vx") || !message.contains("vy") ||
            !message.contains("vyaw") || !message["vx"].is_number() || !message["vy"].is_number() ||
            !message["vyaw"].is_number()) return false;
        const MoveInput::Velocity desired{message["vx"].get<double>(), message["vy"].get<double>(),
                                          message["vyaw"].get<double>()};
        if (!(desired[0] >= -.3 && desired[0] <= 1.6 && std::abs(desired[1]) <= .3 &&
              std::abs(desired[2]) <= 1.8)) return false;
        if (slot.body_mode != BodyMode::Walk || at <= slot.body_mode_enter_tick) return false;
        slot.desired = desired;
        slot.last_tick = at;
        return true;
    }

    void advance_agents(uint64_t number) {
        for (auto& slot : slots_) {
            if (!slot.working) continue;
            if (number - slot.last_tick > max_delay) slot.desired = {};
            slot.walker->move(slot.body_mode == BodyMode::Walk ? slot.desired : MoveInput::Velocity{});
        }
    }

    // The automatic clock and a manual step share exactly one policy tick
    // (20 × 1 ms); real-time speed never changes numerical integration.
    void advance_tick() {
        advance_agents(++managed_tick_);
        for (int i = 0; i < 20; ++i) {
            if (push_.body >= 0 && Clock::now() >= push_.expires) release();
            core_->step_once();
            if (push_.body >= 0 && --push_.steps_left == 0) release();
        }
    }

    Json execute(Json request) {
        if (!request.is_object() || !request.contains("type") || !request["type"].is_string())
            throw std::invalid_argument("Expected a simulation command");
        const auto& type = request["type"];
        if (type == "snapshot" && request.size() == 1) return snapshot();
        if (type == "scene3dSnapshot" && request.size() == 1) return snapshot(true);
        const bool expect_demo = request.contains("matchEpoch") && request.contains("expectedGeneration");
        check_edit(request);
        if (type == "setDemoSlot" && expect_demo && request.size() == 3 && request.contains("receive") &&
            request["receive"].is_boolean()) {
            auto& slot = slots_[robot_id(request)];
            if (!slot.working || !head_) throw std::invalid_argument("Select a working simulated K1");
            slot.external = true;
            slot.demo_sensors = request["receive"].get<bool>();
            slot.desired = {};
            slot.crashed = false;
            slot.last_tick = slot.last_head_tick = 0;
            slot.walker->head_position(0., 0.);
        } else if (type == "setPaused" && request.size() == 2 && request.contains("paused") &&
            request["paused"].is_boolean()) {
            const bool next = request["paused"].get<bool>();
            if (paused_ != next) {
                release();
                paused_ = next;
                timing_.reset_measurement();
                ++pacing_epoch_;
            }
        } else if (type == "step" && request.size() == 1) {
            if (!paused_) throw std::invalid_argument("Pause the simulation before stepping");
            advance_tick();
        } else if (type == "resetMatch" && request.size() == 1) {
            reset_match();
        } else if (type == "setSpeed" && request.size() == 2 && request.contains("speed") &&
                   request["speed"].is_number()) {
            const double speed = request["speed"].get<double>();
            if (speed != .25 && speed != .5 && speed != 1 && speed != 1.5 && speed != 2)
                throw std::invalid_argument("Unsupported simulation speed");
            const int percent = static_cast<int>(speed * 100);
            if (timing_.speed() != percent) {
                timing_.set(timing_.camera_fps(), percent);
                ++pacing_epoch_;
            }
        } else if (type == "applyForce" && request.size() == 5) {
            apply_force(request);
        } else if (type == "rotateRobot" && request.size() == 3) {
            rotate_robot(request);
        } else if (type == "configureMatch" && request.size() == 3 && request.contains("format") &&
            request.contains("working")) {
            configure(request["format"], request["working"]);
        } else if (type == "setTiming" && request.size() == 3 &&
                   request.contains("cameraFps") && request["cameraFps"].is_number_integer() &&
                   request["cameraFps"] >= 5 && request["cameraFps"] <= 30 &&
                   request.contains("speedPercent") && request["speedPercent"].is_number_integer() &&
                   request["speedPercent"] >= 25 && request["speedPercent"] <= 200) {
            const int percent = request["speedPercent"].get<int>();
            const bool reschedule = percent != timing_.speed();
            timing_.set(request["cameraFps"].get<int>(), percent);
            if (reschedule) ++pacing_epoch_;
        } else if (type == "addRobot" && request.size() == 3 && request.contains("team")) {
            if (request["team"] != "blue" && request["team"] != "red")
                throw std::invalid_argument("Unknown K1 team");
            add(request["team"] == "blue" ? 1 : team_size + 1, working_mode(request));
        } else if (type == "removeRobot" && request.size() == 2) {
            remove(robot_id(request));
        } else if (type == "setBodyMode" && request.size() == 4 && request.contains("mode")) {
            set_body_mode(request);
        } else if (type == "setRobotMode" && request.size() == 3) {
            const auto id = robot_id(request);
            const bool working = working_mode(request);
            if (slots_[id].working != working) set_slot(id, true, working);
            update_source();
        } else if (type == "applyPreset" && request.size() == 2 && request.contains("id")) {
            const auto preset = std::find_if(std::begin(formations), std::end(formations),
                [&](const auto& item) { return item.id == request["id"]; });
            if (preset == std::end(formations)) throw std::invalid_argument("Unknown formation");
            apply(*preset);
        } else if (type == "moveBall" && request.size() == 3) {
            place_ball(destination(request, 0));
        } else if ((type == "moveRobot" && request.size() == 4) ||
                   (type == "resetRobot" && request.size() == 2)) {
            const int id = robot_id(request);
            const auto pose = core_->capture_states().robots[id - 1];
            if (type == "moveRobot") place_robot(id, destination(request, id), 0, &pose);
            else place_robot(id, {pose.base.x, pose.base.y}, yaw_of(pose.base.quat));
        } else {
            throw std::invalid_argument("Invalid simulation command or arguments");
        }
        if (paused_ && type != "setSpeed" && type != "setTiming" && type != "applyForce") {
            paused_jpeg_.clear();
            ++pacing_epoch_; // expose paused edits immediately, at the same model time
        }
        return snapshot();
    }
};

// Private JSONL on the Docker process pipe. Limit both bytes and work per
// physics tick; partial requests never pause rendering. EOF ends this session.
class WorldInput {
    using Clock = std::chrono::steady_clock;
    std::string pending_;
    bool discard_ = false;
    char bytes_[4096];
    std::size_t next_ = 0, end_ = 0;

    void reply(World& world, uint64_t tick) {
        using Json = nlohmann::json;
        const auto message = Json::parse(pending_, nullptr, false);
        if (!message.is_object() || !message.contains("id")) return;
        if (message.contains("kind")) {
            if (message["kind"] == "pacmahs-sim-control" || message["kind"] == "pacmahs-sim-demo-control") {
                world.control(message, tick);
                return;
            }
            if (message["kind"] == "pacmahs-sim-demo-head-position") {
                world.demo_head(message, tick);
                return;
            }
        }
        const auto& id = message["id"];
        if (!id.is_number_integer() || id < 1 || id > 2147483647) return;
        Json response{{"kind", "pacmahs-sim-response"}, {"id", id}};
        try {
            if (message.size() != 2 || !message.contains("request"))
                throw std::invalid_argument("Invalid simulation request envelope");
            response["snapshot"] = world.execute(message["request"]);
        } catch (const std::invalid_argument& error) {
            response["error"] = error.what();
        }
        std::cout << response.dump() << std::endl;
    }

    bool read_batch(World& world, uint64_t tick) {
        if (next_ == end_) {
            const auto length = read(STDIN_FILENO, bytes_, sizeof(bytes_));
            if (length < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return true;
            if (length < 0) throw std::runtime_error("Error reading the simulation control pipe");
            if (length == 0) return false;
            next_ = 0;
            end_ = static_cast<std::size_t>(length);
        }
        while (next_ < end_) {
            const char ch = bytes_[next_++];
            if (ch == '\n') {
                if (!discard_) reply(world, tick + 1);
                pending_.clear();
                discard_ = false;
                // Emit each manual step exactly once even if two requests
                // arrived together. Keep the unread tail for the next frame.
                if (world.managed_tick() != tick) break;
            } else if (pending_.size() == 1024) {
                discard_ = true;
            } else if (!discard_) {
                pending_.push_back(ch);
            }
        }
        return true;
    }

public:
    WorldInput() {
        const int flags = fcntl(STDIN_FILENO, F_GETFL);
        if (flags == -1 || fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK) == -1)
            throw std::runtime_error("Could not initialise the simulation control pipe");
    }

    // Wait on the same private input pipe even at low speed or while paused.
    // A snapshot can be served immediately without advancing the simulation.
    bool wait_frame(World& world, Clock::time_point& deadline) {
        const auto tick = world.managed_tick();
        const auto pacing = world.pacing_epoch();
        for (;;) {
            if (!read_batch(world, tick)) return false;
            const auto now = Clock::now();
            if (world.pacing_epoch() != pacing || world.managed_tick() != tick) deadline = now;
            if (now >= deadline) break;
            pollfd input{STDIN_FILENO, POLLIN, 0};
            const auto wait = std::chrono::ceil<std::chrono::milliseconds>(deadline - now);
            if (poll(&input, 1, static_cast<int>(wait.count())) < 0 && errno != EINTR)
                throw std::runtime_error("Error waiting for the simulation control pipe");
        }
        if (!world.paused()) world.advance_tick();
        return true;
    }
};
