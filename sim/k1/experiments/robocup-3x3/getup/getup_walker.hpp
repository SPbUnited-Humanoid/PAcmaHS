#pragma once

#include <memory>

#include "articulated_getup.hpp"
#include "walk.hpp"

class GetUpWalker final : public k1sim::StepController {
    using State = k1sim_getup::State;

public:
    GetUpWalker(const mjModel* model, const k1sim::ModelMap& map,
                std::shared_ptr<BoosterWalk> walker, const k1sim_getup::Model& policy)
        : walker_(std::move(walker)), layout_(layout(model, map)), controller_(policy, layout_) {}

    void reset() override {
        controller_.reset();
        reset_handoff();
        walker_->reset();
    }

    bool active() const {
        return controller_.state() == State::executing ||
               (controller_.state() == State::stood && !handoff_);
    }

    bool start(const mjModel* model, const mjData* data) {
        if (active() || !controller_.start(model, data)) return false;
        reset_handoff();
        walker_->reset();
        return true;
    }

    const char* status() const {
        switch (controller_.state()) {
        case State::executing: return "lifting";
        case State::stood: return handoff_ ? "stood" : "balancing";
        case State::failed: return "failed";
        case State::idle: return "idle";
        }
        return "failed";
    }

    void step(const mjModel* model, mjData* data) override {
        if (!active()) {
            walker_->step(model, data);
            return;
        }
        controller_.step(model, data);
        if (controller_.state() != State::stood) return;
        if (data->time - controller_.ended_at() > 5.0) {
            controller_.abort(data);
            return;
        }
        if (blend_since_ < 0.) {
            if (!controller_.settled(model, data)) {
                quiet_since_ = -1.;
                return;
            }
            if (quiet_since_ < 0.) quiet_since_ = data->time;
            if (data->time - quiet_since_ < .7) return;
            blend_since_ = data->time;
        } else if (!controller_.upright(data)) {
            reset_handoff(); // keep only recovery torque on this step
            walker_->reset();
            return;
        }
        k1sim_getup::Joints prior{};
        for (int i = 0; i < k1sim_getup::joints; ++i) prior[i] = data->ctrl[layout_.actuator[i]];
        walker_->move({});
        walker_->step(model, data);
        const double age = data->time - blend_since_;
        const double ramp = std::clamp(age / 1.2, 0., 1.);
        const double alpha = ramp * ramp * (3. - 2. * ramp);
        for (int i = 0; i < k1sim_getup::joints; ++i) {
            auto& ctrl = data->ctrl[layout_.actuator[i]];
            ctrl = std::lerp(prior[i], ctrl, alpha);
        }
        // Observe the stopped walking controller on its own for 0.6 s
        // before reporting handoff complete. A failed transfer never counts.
        handoff_ = age >= 1.8 && controller_.settled(model, data, false);
    }

    int mode() const override { return walker_->mode(); }
    int fall_state() const override { return walker_->fall_state(); }
    bool getting_up() const override { return active(); }

private:
    void reset_handoff() {
        handoff_ = false;
        quiet_since_ = blend_since_ = -1.;
    }

    static k1sim_getup::Layout layout(const mjModel* model, const k1sim::ModelMap& map) {
        k1sim_getup::Layout result{map.root_qpos_adr, map.sens_gyro, -1,
            map.act_id, map.qpos_adr, map.dof_adr};
        for (int id = 0; id < model->njnt; ++id) {
            if (model->jnt_type[id] == mjJNT_FREE && model->jnt_qposadr[id] == result.root)
                result.root_velocity = model->jnt_dofadr[id];
        }
        if (result.gyro < 0 || result.root < 0 || result.root_velocity < 0 || model->opt.timestep != .001)
            throw std::runtime_error("Get-up requires K1 root, gyro and 1 ms physics");
        for (const int index : result.actuator) {
            if (index < 0 || index >= model->nu || !model->actuator_forcelimited[index] ||
                !model->jnt_limited[model->actuator_trnid[2 * index]])
                throw std::runtime_error("Get-up requires 22 bounded K1 actuators");
        }
        return result;
    }

    std::shared_ptr<BoosterWalk> walker_;
    const k1sim_getup::Layout layout_;
    k1sim_getup::Controller controller_;
    bool handoff_ = false;
    double quiet_since_ = -1., blend_since_ = -1.;
};
