#pragma once

#include <algorithm>
#include <array>
#include <bit>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <fstream>
#include <stdexcept>
#include <vector>

#include <nlohmann/json.hpp>
#include <string>
#include <fcntl.h>
#include <unistd.h>

#include "module/Simulation/src/SimCore.hpp"

// Simulation-only Move receiver. Neither malformed traffic nor a blocked producer
// can hold the physics loop or extend the life of the latest accepted command.
class MoveInput {
public:
    using Velocity = std::array<double, 3>;
    using Clock = std::chrono::steady_clock;

    MoveInput() {
        const int flags = fcntl(STDIN_FILENO, F_GETFL);
        if (flags == -1 || fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK) == -1)
            throw std::runtime_error("could not set Move stdin non-blocking");
    }

    Velocity next() {
        for (int attempt = 0; !closed_ && attempt < 4; ++attempt) {
            char bytes[256];
            const auto count = read(STDIN_FILENO, bytes, sizeof(bytes));
            if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) break;
            if (count <= 0) {
                closed_ = true;
                break;
            }
            for (int i = 0; i < count; ++i) {
                if (bytes[i] == '\n') {
                    if (!discard_) accept();
                    pending_.clear();
                    discard_ = false;
                } else if (pending_.size() == 128) {
                    discard_ = true;
                } else if (!discard_) {
                    pending_.push_back(bytes[i]);
                }
            }
        }
        if (closed_ || Clock::now() >= valid_until_) return {};
        return accepted_;
    }

private:
    void accept() {
        const auto value = nlohmann::json::parse(pending_, nullptr, false);
        if (!value.is_array() || value.size() != 3 ||
            !std::all_of(value.begin(), value.end(), [](const auto& n) { return n.is_number(); })) return;
        auto move = value.get<Velocity>();
        if (!std::all_of(move.begin(), move.end(), [](double v) { return std::isfinite(v); })) return;
        accepted_ = {std::clamp(move[0], -0.3, 1.6), std::clamp(move[1], -0.3, 0.3),
                     std::clamp(move[2], -1.8, 1.8)};
        valid_until_ = Clock::now() + std::chrono::milliseconds(300);
    }

    bool closed_ = false;
    bool discard_ = false;
    std::string pending_;
    Velocity accepted_{};
    Clock::time_point valid_until_ = Clock::time_point::min();
};

// Booster Deploy k1_walk, pinned in walk_weights.py. This is the public sim2sim
// actor and its training-side PD settings, not the firmware implementation of Move.
// Only the 22 joint actuators are written; balance and displacement come from MuJoCo.
class BoosterWalk final : public k1sim::StepController {
    using Joints = std::array<double, k1sim::JOINT_COUNT>;

public:
    explicit BoosterWalk(const k1sim::ModelMap& map, bool managed = false)
        : map_(map), managed_(managed) {
        static_assert(std::endian::native == std::endian::little && sizeof(float) == 4);
        std::ifstream weights("/sim/walk_weights.f32", std::ios::binary);
        for (auto& layer : layers_) {
            load(weights, layer.weights);
            load(weights, layer.bias);
        }
        if (weights.peek() != EOF) throw std::runtime_error("trailing bytes in K1 actor");
        if (map_.sens_quat < 0 || map_.sens_gyro < 0)
            throw std::runtime_error("K1 actor requires orientation and gyroscope sensors");
        reset();
    }

    void reset() override {
        steps_ = 0;
        targets_ = neutral_;
        actions_.fill(0);
        move_ = {};
        head_ = {};
    }

    void move(MoveInput::Velocity desired) { move_ = desired; }
    void head_position(double pitch, double yaw) { head_ = {yaw, pitch}; }

    static bool fallen(double height, const double* quat) {
        // A trunk tilted at least 60° from upright, or already on the ground.
        return height < 0.35 || 1 - 2 * (quat[1] * quat[1] + quat[2] * quat[2]) <= 0.5;
    }

    void step(const mjModel* model, mjData* data) override {
        const auto* root = data->qpos + map_.root_qpos_adr;
        if (managed_ && (fallen(root[2], root + 3) ||
                         fallen(root[2], data->sensordata + map_.sens_quat))) {
            // In a match one fallen body must not abort the other policies.
            for (const int index : map_.act_id) data->ctrl[index] = 0;
            reset();
            return;
        }
        if (steps_++ % 20 == 0) infer(model, data);  // 20 × 1 ms physics, 50 Hz policy.
        for (int i = 0; i < 2; ++i) {
            const int joint = model->actuator_trnid[2 * map_.act_id[i]];
            targets_[i] = joint >= 0 && model->jnt_limited[joint]
                ? std::clamp(head_[i], model->jnt_range[2 * joint], model->jnt_range[2 * joint + 1])
                : neutral_[i];
        }
        pd_.apply(model, data, map_, targets_);
        // The NUSim MJCF has higher catalog leg limits than this actor's
        // deployment config. Keep the smaller of the two limits.
        for (size_t j = 0; j < effort_.size(); ++j) {
            auto& applied = data->ctrl[map_.act_id[j]];
            applied = std::clamp(applied, -effort_[j], effort_[j]);
        }
    }

    int mode() const override { return 0; }  // Not a hardware mode.
    int fall_state() const override { return 0; }
    bool getting_up() const override { return false; }

private:
    std::array<double, 2> head_{};

    static void load(std::ifstream& input, std::vector<float>& values) {
        if (!input.read(reinterpret_cast<char*>(values.data()), values.size() * sizeof(float)))
            throw std::runtime_error("truncated K1 actor weights");
    }

    void infer(const mjModel* model, const mjData* data) {
        const auto* quat = data->sensordata + map_.sens_quat;  // w, x, y, z
        const auto* gyro = data->sensordata + map_.sens_gyro;
        const double w = quat[0], x = quat[1], y = quat[2], z = quat[3];
        const float gravity_x = -2 * (x * z - w * y);
        const float gravity_y = -2 * (y * z + w * x);
        const float gravity_z = 2 * (x * x + y * y) - 1;
        if (gravity_z > -0.5) throw std::runtime_error("K1 walk actor: model fell, stopping");
        std::array<float, 69> obs{float(gyro[0]), float(gyro[1]), float(gyro[2]),
                                 gravity_x, gravity_y, gravity_z,
                                 float(move_[0]), float(move_[1]), float(move_[2])};
        for (size_t i = 0; i < order_.size(); ++i) {
            const auto j = order_[i];
            obs[9 + i] = data->qpos[map_.qpos_adr[j]] - neutral_[j];
            obs[29 + i] = 0.1 * data->qvel[map_.dof_adr[j]];
            obs[49 + i] = actions_[i];
        }
        for (auto& value : obs) {
            if (!std::isfinite(value)) throw std::runtime_error("non-finite K1 actor observation");
            value = std::clamp(value, -100.0f, 100.0f);
        }
        if (steps_ == 1) {
            for (size_t i = 0; i < 10; ++i) std::copy(obs.begin(), obs.end(), history_.begin() + i * obs.size());
        } else {
            std::move(history_.begin() + obs.size(), history_.end(), history_.begin());
            std::copy(obs.begin(), obs.end(), history_.end() - obs.size());
        }
        const float* current = history_.data();
        for (size_t i = 0; i < layers_.size(); ++i) {
            auto& layer = layers_[i];
            layer.apply(current, i + 1 < layers_.size());
            current = layer.output.data();
        }
        for (size_t i = 0; i < order_.size(); ++i) {
            const auto j = order_[i];
            if (!std::isfinite(current[i])) throw std::runtime_error("non-finite K1 actor output");
            actions_[i] = std::clamp(current[i], -100.0f, 100.0f);
            // Upstream corrects the right elbow pitch; preserve raw actor history.
            const double target = neutral_[j] + 0.25 * (actions_[i] - (j == 8 ? 0.2 : 0));
            targets_[j] = std::lerp(targets_[j], target, 0.8);
            const int joint = model->actuator_trnid[2 * map_.act_id[j]];
            if (model->jnt_limited[joint]) {
                targets_[j] = std::clamp(targets_[j], model->jnt_range[2 * joint], model->jnt_range[2 * joint + 1]);
            }
        }
    }

    struct Layer {
        Layer(size_t input, size_t count) : width(input), weights(count * input), bias(count), output(count) {}
        void apply(const float* in, bool elu) {
            for (size_t i = 0; i < output.size(); ++i) {
                const auto* row = weights.data() + i * width;
                float sum = bias[i];
                for (size_t j = 0; j < width; ++j) sum += in[j] * row[j];
                output[i] = elu && sum < 0 ? std::expm1(sum) : sum;
            }
        }
        size_t width;
        std::vector<float> weights, bias, output;
    };

    static constexpr Joints neutral_{0, 0, 0.2, -1.25, 0, -0.5, 0.2, 1.25, 0, 0.5,
                                    -0.15, 0, 0, 0.3, -0.15, 0, -0.15, 0, 0, 0.3, -0.15, 0};
    static constexpr std::array<size_t, 20> order_{2, 6, 10, 16, 3, 7, 11, 17, 4, 8, 12, 18, 5, 9,
                                                   13, 19, 14, 20, 15, 21};
    static constexpr Joints effort_{6, 6, 14, 14, 14, 14, 14, 14, 14, 14,
                                    30, 20, 15, 35, 24, 15, 30, 20, 15, 35, 24, 15};
    const k1sim::ModelMap& map_;
    bool managed_;
    const k1sim::PdController pd_{
        {4, 4, 20, 20, 20, 20, 20, 20, 20, 20, 100, 100, 100, 100, 65, 65, 100, 100, 100, 100, 65, 65},
        {1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 2, 2, 2, 2, 1, 1}};
    size_t steps_ = 0;
    MoveInput::Velocity move_{};
    Joints targets_{};
    std::array<float, 20> actions_{};
    std::array<float, 690> history_{};
    std::array<Layer, 4> layers_{Layer(690, 512), Layer(512, 256), Layer(256, 128), Layer(128, 20)};
};
