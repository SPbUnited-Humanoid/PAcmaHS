#pragma once

// Simulation only. Executing this policy changes only MuJoCo actuator inputs.
#include <mujoco/mujoco.h>

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstddef>
#include <fstream>
#include <stdexcept>
#include <vector>

namespace k1sim_getup {

inline constexpr int joints = 22;
using Joints = std::array<double, joints>;

struct Layout {
    int root, gyro, root_velocity;
    std::array<int, joints> actuator, position, velocity;
};

class Model {
    struct Layer {
        Layer(int in, int out) : in(in), out(out), weight(in * out), bias(out) {}
        int in, out;
        std::vector<float> weight, bias;
    };
    std::array<Layer, 4> layers_ = {
        Layer(73, 256), Layer(256, 128), Layer(128, 128), Layer(128, joints)
    };

public:
    explicit Model(const char* path) {
        static_assert(std::endian::native == std::endian::little && sizeof(float) == 4);
        std::ifstream input(path, std::ios::binary);
        for (auto& layer : layers_) {
            for (auto* values : {&layer.weight, &layer.bias}) {
                if (!input.read(reinterpret_cast<char*>(values->data()), values->size() * sizeof(float)) ||
                    !std::all_of(values->begin(), values->end(), [](float v) { return std::isfinite(v); }))
                    throw std::runtime_error("Invalid K1 get-up weights");
            }
        }
        if (input.peek() != EOF) throw std::runtime_error("Trailing bytes in K1 get-up weights");
    }

    bool evaluate(const std::array<float, 73>& observation, Joints& next) const {
        std::array<float, 256> a{}, b{};
        const float* current = observation.data();
        for (std::size_t k = 0; k < layers_.size(); ++k) {
            const auto& layer = layers_[k];
            auto& target = k % 2 ? b : a;
            for (int i = 0; i < layer.out; ++i) {
                float value = layer.bias[i];
                const auto* row = layer.weight.data() + i * layer.in;
                for (int j = 0; j < layer.in; ++j) value += row[j] * current[j];
                if (!std::isfinite(value)) return false;
                target[i] = k + 1 != layers_.size() && value < 0.f ? std::expm1(value) : value;
            }
            current = target.data();
        }
        for (int i = 0; i < joints; ++i) next[i] = std::clamp(current[i], -3.f, 3.f);
        return true;
    }
};

enum class State { idle, executing, stood, failed };

class Controller {
public:
    Controller(const Model& policy, Layout layout) : policy_(policy), layout_(layout) {}

    bool start(const mjModel* model, const mjData* data) {
        if (state_ == State::executing || !std::isfinite(data->qpos[layout_.root + 2]) ||
            data->qpos[layout_.root + 2] > .40 || gravity(data)[2] < -.5) return false;
        start_time_ = data->time;
        stable_since_ = -1.;
        ended_at_ = 0.;
        ticks_ = 0;
        // Face down versus face up. The trained policy uses separate clocks.
        duration_ = gravity(data)[0] >= 0. ? 5.25 : 6.;
        for (int i = 0; i < joints; ++i)
            targets_[i] = limited(model, i, data->qpos[layout_.position[i]]);
        state_ = State::executing;
        return true;
    }

    void reset() { state_ = State::idle; }

    bool upright(const mjData* data) const {
        return data->qpos[layout_.root + 2] > .45 && gravity(data)[2] < -.8;
    }

    // Positive torso height can be reached in mid-air. Require ground contact
    // and low root rates before calling the recovery settled.
    bool settled(const mjModel* model, const mjData* data, bool both_feet = true) const {
        const double z = data->qpos[layout_.root + 2];
        const auto* velocity = data->qvel + layout_.root_velocity;
        const auto* gyro = data->sensordata + layout_.gyro;
        if (!(z > .45 && z < .61 && gravity(data)[2] < -.92 &&
              std::hypot(velocity[0], velocity[1], velocity[2]) < .35 &&
              std::hypot(gyro[0], gyro[1], gyro[2]) < .9)) return false;
        std::array<bool, 2> support{};
        for (int i = 0; i < data->ncon; ++i) {
            const auto& c = data->contact[i];
            if (c.geom1 < 0 || c.geom2 < 0 || c.dist > .004) continue;
            const int a = model->geom_bodyid[c.geom1], b = model->geom_bodyid[c.geom2];
            if (a != 0 && b != 0) continue;
            const int moving = a == 0 ? b : a;
            for (int foot = 0; foot < 2; ++foot) {
                const int act = layout_.actuator[15 + foot * 6];
                const int ankle = model->actuator_trnid[2 * act];
                support[foot] |= moving == model->jnt_bodyid[ankle];
            }
        }
        return both_feet ? support[0] && support[1] : support[0] || support[1];
    }

    void abort(mjData* data) { fail(data); }

    void hold(const mjModel* model, mjData* data, const Joints& target) const {
        for (int i = 0; i < joints; ++i) {
            const int actuator = layout_.actuator[i];
            const double command = kp_[i] * (target[i] - data->qpos[layout_.position[i]]) -
                                   kd_[i] * data->qvel[layout_.velocity[i]];
            const auto* force = model->actuator_forcerange + 2 * actuator;
            data->ctrl[actuator] = std::isfinite(command) ? std::clamp(command, force[0], force[1]) : 0.;
        }
    }

    void step(const mjModel* model, mjData* data) {
        if (state_ != State::executing && state_ != State::stood) return;
        const double age = data->time - start_time_;
        if (age < 0 || (age > 11. && state_ == State::executing)) {
            fail(data);
            return;
        }
        if (ticks_++ % 20 == 0) {
            const auto g = gravity(data);
            const auto* gyro = data->sensordata + layout_.gyro;
            std::array<float, 73> observation{float(g[0]), float(g[1]), float(g[2]),
                float(gyro[0]), float(gyro[1]), float(gyro[2]),
                float(std::clamp(age / duration_, 0., 1.))};
            for (int i = 0; i < joints; ++i) {
                observation[7+i] = float(limited(model, i, data->qpos[layout_.position[i]]) - offset_[i]);
                observation[29+i] = float(.1 * data->qvel[layout_.velocity[i]]);
                observation[51+i] = float(targets_[i] - offset_[i]);
            }
            Joints action{};
            if (!std::all_of(observation.begin(), observation.end(), [](float v) { return std::isfinite(v); }) ||
                !policy_.evaluate(observation, action)) {
                fail(data);
                return;
            }
            for (int i = 0; i < joints; ++i) targets_[i] = limited(model, i, action[i] + offset_[i]);
        }
        hold(model, data, targets_);
        if (state_ == State::stood) return;
        if (!settled(model, data)) stable_since_ = -1.;
        else if (stable_since_ < 0.) stable_since_ = data->time;
        else if (age >= duration_ && data->time - stable_since_ >= .5) {
            state_ = State::stood;
            ended_at_ = data->time;
        }
    }

    State state() const { return state_; }
    double ended_at() const { return ended_at_; }
    double elapsed() const { return ended_at_ ? ended_at_ - start_time_ : 0.; }

private:
    std::array<double, 3> gravity(const mjData* data) const {
        const auto* q = data->qpos + layout_.root + 3;
        const auto w = q[0], x = q[1], y = q[2], z = q[3];
        return {-2. * (x * z - w * y), -2. * (y * z + w * x),
                2. * (x * x + y * y) - 1.};
    }

    double limited(const mjModel* model, int i, double value) const {
        const int joint = model->actuator_trnid[2 * layout_.actuator[i]];
        const auto* limit = model->jnt_range + 2 * joint;
        return std::clamp(value, limit[0], limit[1]);
    }

    void fail(mjData* data) {
        for (const int index : layout_.actuator) data->ctrl[index] = 0.;
        state_ = State::failed;
        ended_at_ = data->time;
    }

    static constexpr Joints offset_{0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                                    -.2, 0, 0, .4, -.25, 0, -.2, 0, 0, .4, -.25, 0};
    static constexpr Joints kp_{20, 20, 50, 50, 50, 50, 50, 50, 50, 50,
                                200, 200, 100, 200, 80, 80, 200, 200, 100, 200, 80, 80};
    static constexpr Joints kd_{.5, .5, 2, 2, 2, 2, 2, 2, 2, 2,
                                5, 5, 3, 5, 3, 3, 5, 5, 3, 5, 3, 3};
    const Model& policy_;
    const Layout layout_;
    State state_ = State::idle;
    std::size_t ticks_ = 0;
    double start_time_ = 0., ended_at_ = 0., stable_since_ = -1., duration_ = 0.;
    Joints targets_{};
};

}  // namespace k1sim_getup
