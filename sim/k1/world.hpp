#pragma once

#include <algorithm>
#include <cerrno>
#include <fcntl.h>
#include <iostream>
#include <unistd.h>
#include <array>
#include <cmath>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "camera.hpp"
#include "module/Simulation/src/SimCore.hpp"
#include "odometry.hpp"

// NUSim owns the bodies. The editor reads MuJoCo coordinates, not odometry;
// neither these coordinates nor the command channel are sent to the ROS bridge.
class World {
    using Core = k1sim::SimCore;
    using Json = nlohmann::json;
    using XY = std::array<double, 2>;
    static constexpr int max_count = 5;
    struct Formation {
        const char* id;
        const char* label;
        XY ball;
        std::array<XY, max_count> robots;
    };
    static constexpr Formation formations[] = {
        {"kickoff", "Начальный удар", {0, 0}, {{{-1.38, 0}, {-3, 2}, {-3, -2}, {-4.5, 0}, {-6.3, 0}}}},
        {"defense", "Оборона", {-2.7, 0}, {{{-4, 0}, {-5, 1.5}, {-5, -1.5}, {-3.5, 2.8}, {-6.3, 0}}}},
        {"attack", "Атака", {4, 0}, {{{2.6, 0}, {2, 2}, {2, -2}, {-1.5, 0}, {-6.3, 0}}}},
    };

    Core::Config config_;
    std::unique_ptr<Core> core_;
    std::unique_ptr<ContactOdometry> odometry_;
    std::unique_ptr<HeadCamera> head_;
    const Formation* formation_ = &formations[0];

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
        const auto& map = core_->model_map();
        odometry_ = std::make_unique<ContactOdometry>(core_->model(), map.qpos_adr, map.dof_adr);
    }

    // Use NUSim's scoped reset to clear joint targets, velocity, applied
    // forces, controller state and solver warm starts for just this body.
    void place_robot(int id, XY pos, double yaw, const k1sim::message::SimStateUpdate* pose = nullptr) {
        core_->reset_robot(id);
        std::lock_guard lock(core_->mutex());
        const auto& map = core_->model_map(id);
        double* root = core_->data()->qpos + map.root_qpos_adr;
        root[0] = pos[0];
        root[1] = pos[1];
        if (pose) {
            // Dragging a fallen robot must not stand it up. Keep all pose
            // coordinates except x/y, without reapplying any momentum.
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
        if (id == 1) reset_odometry();
    }

    void place_ball(XY pos) {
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

    static double distance(XY a, XY b) {
        return std::hypot(a[0] - b[0], a[1] - b[1]);
    }

    // MuJoCo's compiled topology is immutable. Carry over the running bodies
    // by their model maps, not by assuming a contiguous qpos layout.
    static void transfer(Core& from, Core& to, int survivors) {
        std::scoped_lock lock(from.mutex(), to.mutex());
        const auto* src = from.data();
        auto* dst = to.data();
        dst->time = src->time;
        auto transfer_body = [&](int q1, int q2, int v1, int v2) {
            std::copy_n(src->qpos + q1, 7, dst->qpos + q2);
            std::copy_n(src->qvel + v1, 6, dst->qvel + v2);
        };
        const auto *a = from.model(), *b = to.model();
        const int j = mj_name2id(a, mjOBJ_JOINT, "ball_free");
        const int k = mj_name2id(b, mjOBJ_JOINT, "ball_free");
        transfer_body(a->jnt_qposadr[j], b->jnt_qposadr[k], a->jnt_dofadr[j], b->jnt_dofadr[k]);
        for (int id = 1; id <= survivors; ++id) {
            const auto& old = from.model_map(id);
            const auto& next = to.model_map(id);
            transfer_body(old.root_qpos_adr, next.root_qpos_adr, old.root_dof_adr, next.root_dof_adr);
            for (std::size_t i = 0; i < old.qpos_adr.size(); ++i) {
                dst->qpos[next.qpos_adr[i]] = src->qpos[old.qpos_adr[i]];
                dst->qvel[next.dof_adr[i]] = src->qvel[old.dof_adr[i]];
                dst->ctrl[next.act_id[i]] = src->ctrl[old.act_id[i]];
            }
        }
        mj_forward(b, dst);
    }

    void resize(int count) {
        if (count == config_.robots) return;
        const auto current = core_->capture_states();
        auto next = config_;
        next.robots = count;
        next.spawns.clear();
        for (int i = 0; i < count; ++i) {
            if (i < config_.robots) {
                const auto& base = current.robots[i].base;
                next.spawns.push_back({base.x, base.y, yaw_of(base.quat)});
                continue;
            }
            auto vacant = [&](XY point) {
                if (distance(point, {current.ball_centre[0], current.ball_centre[1]}) < .38) return false;
                for (const auto& spawn : next.spawns)
                    if (distance(point, {spawn[0], spawn[1]}) < .6) return false;
                return true;
            };
            auto slot = formation_->robots[i];
            // A user may already have dragged a body into this starting slot.
            for (int j = 0; !vacant(slot); ++j) {
                if (j >= 10) throw std::runtime_error("No clear starting position");
                slot = {-5.0 + j, 3.5};
            }
            next.spawns.push_back({slot[0], slot[1], 0});
        }

        auto replacement = load(next);
        transfer(*core_, *replacement, std::min(count, config_.robots));
        const bool camera = head_ != nullptr;
        // The GL context and odometer hold resources for the old model.
        head_.reset();
        odometry_.reset();
        core_ = std::move(replacement);
        config_ = std::move(next);
        reset_odometry();
        if (camera) head_ = std::make_unique<HeadCamera>(core_->model());
    }

    Json snapshot() {
        const auto state = core_->capture_states();
        if (!state.ball_valid) throw std::runtime_error("Missing simulation ball");
        Json robots = Json::array(), presets = Json::array();
        for (const auto& item : state.robots) {
            const auto& base = item.base;
            robots.push_back({{"id", std::to_string(robots.size() + 1)}, {"active", robots.empty()},
                              {"x", base.x}, {"y", base.y}, {"yaw", yaw_of(base.quat)}});
        }
        for (const auto& preset : formations)
            presets.push_back({{"id", preset.id}, {"label", preset.label}});
        return {
            {"field", {{"length", 14}, {"width", 9}}},
            {"robotCount", {{"min", 1}, {"max", max_count}}},
            {"robots", robots}, {"presets", presets},
            {"ball", {{"x", state.ball_centre[0]}, {"y", state.ball_centre[1]}}},
        };
    }

    int robot_id(const Json& request) const {
        for (int i = 1; i <= config_.robots; ++i)
            if (request.contains("id") && request["id"] == std::to_string(i)) return i;
        throw std::invalid_argument("Unknown simulated robot");
    }

    XY destination(const Json& request, int id) {
        if (!request.contains("x") || !request.contains("y") ||
            !request["x"].is_number() || !request["y"].is_number())
            throw std::invalid_argument("Expected numeric coordinates");
        const XY position{request["x"].get<double>(), request["y"].get<double>()};
        if (!(std::abs(position[0]) <= (id ? 6.7 : 6.85) && std::abs(position[1]) <= (id ? 4.2 : 4.4)))
            throw std::invalid_argument("Position outside the placement area");
        const auto state = core_->capture_states();
        if (id && distance(position, {state.ball_centre[0], state.ball_centre[1]}) < .38)
            throw std::invalid_argument("Position occupied by the ball");
        for (int i = 1; i <= config_.robots; ++i) {
            const auto& base = state.robots[i - 1].base;
            if (i != id && distance(position, {base.x, base.y}) < (id ? .6 : .38))
                throw std::invalid_argument("Position occupied by another robot");
        }
        return position;
    }

public:
    World(Core::Config config, bool camera, bool managed)
        : config_(std::move(config)) {
        if (managed) {
            const auto pos = formation_->robots[0];
            config_.spawns = {{pos[0], pos[1], 0}};
        }
        core_ = load(config_);
        reset_odometry();
        if (camera) head_ = std::make_unique<HeadCamera>(core_->model());
    }

    Core& core() { return *core_; }
    ContactOdometry& odometry() { return *odometry_; }
    HeadCamera* head() { return head_.get(); }

    static double yaw_of(const auto& quat) {
        const auto& [w, x, y, z] = quat;
        return std::atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
    }

    Json execute(const Json& request) {
        if (!request.is_object() || !request.contains("type") || !request["type"].is_string())
            throw std::invalid_argument("Expected a simulation command");
        const auto& type = request["type"];
        if (type == "snapshot" && request.size() == 1) return snapshot();
        if (type == "setRobotCount" && request.size() == 2 && request.contains("count")) {
            const auto& n = request["count"];
            if (!n.is_number_integer() || n < 1 || n > max_count)
                throw std::invalid_argument("Robot count must be an integer from 1 to 5");
            resize(n.get<int>());
        } else if (type == "applyPreset" && request.size() == 2 && request.contains("id")) {
            const auto preset = std::find_if(std::begin(formations), std::end(formations),
                [&](const auto& item) { return item.id == request["id"]; });
            if (preset == std::end(formations)) throw std::invalid_argument("Unknown formation");
            for (int i = 0; i < config_.robots; ++i) place_robot(i + 1, preset->robots[i], 0);
            place_ball(preset->ball);
            formation_ = preset;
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
        return snapshot();
    }
};

// Private JSONL on the Docker process pipe. Limit both bytes and work per
// physics tick; partial requests never pause rendering. EOF ends this session.
class WorldInput {
    std::string pending_;
    bool discard_ = false;

    void reply(World& world) {
        using Json = nlohmann::json;
        const auto message = Json::parse(pending_, nullptr, false);
        if (!message.is_object() || !message.contains("id")) return;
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

public:
    WorldInput() {
        const int flags = fcntl(STDIN_FILENO, F_GETFL);
        if (flags == -1 || fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK) == -1)
            throw std::runtime_error("Could not initialise the simulation control pipe");
    }

    bool poll(World& world) {
        char bytes[256];
        const auto length = read(STDIN_FILENO, bytes, sizeof(bytes));
        if (length < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return true;
        if (length < 0) throw std::runtime_error("Error reading the simulation control pipe");
        if (length == 0) return false;
        for (int i = 0; i < length; ++i) {
            if (bytes[i] == '\n') {
                if (!discard_) reply(world);
                pending_.clear();
                discard_ = false;
            } else if (pending_.size() == 1024) {
                discard_ = true;
            } else if (!discard_) {
                pending_.push_back(bytes[i]);
            }
        }
        return true;
    }
};
