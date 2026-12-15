#pragma once

#include <array>
#include <cmath>
#include <memory>
#include <mujoco/mujoco.h>
#include <numbers>
#include <stdexcept>
#include <string>
#include <vector>

// Planar contact/IMU odometry for the pinned K1. The estimator never reads
// the simulated floating base position or velocity. Force and contact patch
// locations represent ideal sole sensors; they are not exported to clients.
class ContactOdometry {
public:
    ContactOdometry(const mjModel* model, const std::array<int, 22>& position,
                    const std::array<int, 22>& velocity, const std::string& prefix = "")
        : model_(model), scratch_(mj_makeData(model), mj_deleteData), jac_(3 * model->nv),
          position_(position), velocity_(velocity) {
        const int root = require(mjOBJ_JOINT, prefix + "root");
        root_position_ = model->jnt_qposadr[root];
        root_velocity_ = model->jnt_dofadr[root];
        const int imu = require(mjOBJ_SITE, prefix + "imu");
        if (!scratch_ || model->jnt_type[root] != mjJNT_FREE ||
            model->site_bodyid[imu] != model->jnt_bodyid[root] ||
            mju_norm3(model->site_pos + 3 * imu) != 0 ||
            model->site_quat[4 * imu] != 1) {
            throw std::runtime_error("contact odometry requires an aligned trunk IMU");
        }
        floor_ = require(mjOBJ_GEOM, "floor");
        feet_ = {require(mjOBJ_BODY, prefix + "left_foot_link"), require(mjOBJ_BODY, prefix + "right_foot_link")};
    }

    template<class Imu, class Joints>
    const std::array<double, 3>& update(double time, const Imu& imu, const Joints& joints,
                                        const mjData* contacts) {
        const double dt = time - last_time_;
        last_time_ = time;
        if (dt <= 0 || !initialised_) {
            initialised_ = true;
            return estimate_;
        }

        // Euler yaw rate is not the world-z component of angular velocity
        // when roll/pitch are nonzero. Read tilt, not absolute IMU yaw.
        const double r = imu.rpy[0], p = imu.rpy[1];
        const auto& g = imu.gyro;
        const double cp = std::cos(p);
        if (std::abs(cp) < 0.1) return estimate_; // Tilt is outside the walking envelope.
        const double yaw_step = (std::sin(r) * g[1] + std::cos(r) * g[2]) / cp * dt;
        const double yaw_mid = estimate_[2] + yaw_step / 2;

        // Forward kinematics on a separate model state: stationary origin,
        // zero linear base velocity, estimated rotation and measured joints.
        const mjtNum rx[3] = {1, 0, 0}, ry[3] = {0, 1, 0}, rz[3] = {0, 0, 1};
        mjtNum qr[4], qp[4], qy[4], qyp[4];
        mju_axisAngle2Quat(qr, rx, r);
        mju_axisAngle2Quat(qp, ry, p);
        mju_axisAngle2Quat(qy, rz, yaw_mid);
        mju_mulQuat(qyp, qy, qp);
        mju_mulQuat(scratch_->qpos + root_position_ + 3, qyp, qr);
        mju_zero3(scratch_->qpos + root_position_);
        mju_zero3(scratch_->qvel + root_velocity_);
        mju_copy3(scratch_->qvel + root_velocity_ + 3, g.data());
        for (size_t j = 0; j < position_.size(); ++j) {
            scratch_->qpos[position_[j]] = joints[j].q;
            scratch_->qvel[velocity_[j]] = joints[j].dq;
        }
        mj_kinematics(model_, scratch_.get());
        mj_comPos(model_, scratch_.get());

        mjtNum total_force = 0;
        std::array<mjtNum, 2> velocity{};
        for (int i = 0; i < contacts->ncon; ++i) {
            const auto& c = contacts->contact[i];
            const int sole = c.geom[0] == floor_ ? c.geom[1] : c.geom[1] == floor_ ? c.geom[0] : -1;
            if (sole < 0 || c.efc_address < 0) continue;
            const int foot = model_->geom_bodyid[sole];
            if (foot != feet_[0] && foot != feet_[1]) continue;
            mjtNum wrench[6];
            mj_contactForce(model_, contacts, i, wrench);
            if (wrench[0] <= 0) continue;

            // Convert the collision patch location to the foot-mounted sensor
            // frame, then place it on the reconstructed pose. Absolute
            // world position and measured slip velocity are not observations.
            mjtNum offset[3], local[3], point[3];
            mju_sub3(offset, c.pos, contacts->xpos + 3 * foot);
            mju_mulMatTVec3(local, contacts->xmat + 9 * foot, offset);
            mju_mulMatVec3(point, scratch_->xmat + 9 * foot, local);
            mju_addTo3(point, scratch_->xpos + 3 * foot);
            mj_jac(model_, scratch_.get(), jac_.data(), nullptr, point, foot);
            for (int axis = 0; axis < 2; ++axis) {
                // In the no-slip model a loaded patch has zero velocity:
                // the translation of the base cancels joint and gyro motion.
                velocity[axis] -= wrench[0] * mju_dot(jac_.data() + axis * model_->nv,
                                                       scratch_->qvel, model_->nv);
            }
            total_force += wrench[0];
        }
        // No translation estimate in flight. Unknown slip is not corrected.
        if (total_force > 1) {
            for (int axis = 0; axis < 2; ++axis) estimate_[axis] += velocity[axis] / total_force * dt;
        }
        estimate_[2] = std::remainder(estimate_[2] + yaw_step, 2 * std::numbers::pi_v<double>);
        return estimate_;
    }

private:
    int require(mjtObj type, const std::string& name) const {
        const int id = mj_name2id(model_, type, name.c_str());
        if (id < 0) throw std::runtime_error(std::string("contact odometry missing ") + name);
        return id;
    }

    const mjModel* model_;
    std::unique_ptr<mjData, decltype(&mj_deleteData)> scratch_;
    std::vector<mjtNum> jac_;
    std::array<int, 22> position_, velocity_;
    int root_position_, root_velocity_, floor_;
    std::array<int, 2> feet_;
    double last_time_ = 0;
    std::array<double, 3> estimate_{};
    bool initialised_ = false;
};
