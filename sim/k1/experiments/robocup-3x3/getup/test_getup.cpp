#include "articulated_getup.hpp"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <stdexcept>

namespace {
void require(bool success, const char* message) {
    if (!success) throw std::runtime_error(message);
}

void trial(const mjModel* model, const k1sim_getup::Model& policy,
           int polarity, double roll) {
    const std::unique_ptr<mjData, decltype(&mj_deleteData)> data_owner(mj_makeData(model), mj_deleteData);
    auto* data = data_owner.get();
    k1sim_getup::Layout layout{};
    layout.root = 0;
    layout.gyro = model->sensor_adr[mj_name2id(model, mjOBJ_SENSOR, "angular-velocity")];
    const auto b = std::sqrt(.5);
    const auto half = roll * std::acos(-1.) / 360.;
    data->qpos[2] = .34;
    data->qpos[3] = b * std::cos(half);
    data->qpos[4] = b * std::sin(half);
    data->qpos[5] = polarity * b * std::cos(half);
    data->qpos[6] = polarity * b * std::sin(half);
    k1sim_getup::Joints initial{};
    initial[3] = -1.4486;
    initial[7] = 1.4486;
    for (int i = 0; i < 22; ++i) {
        layout.actuator[i] = i;
        const int joint = model->actuator_trnid[2 * i];
        layout.position[i] = model->jnt_qposadr[joint];
        layout.velocity[i] = model->jnt_dofadr[joint];
        data->qpos[layout.position[i]] = initial[i];
    }
    mj_forward(model, data);
    k1sim_getup::Controller up(policy, layout);
    require(up.state() == k1sim_getup::State::idle, "not idle before the first request");
    for (int j = 0; j < 1000; ++j) {
        up.hold(model, data, initial);
        mj_step(model, data);
    }
    require(up.start(model, data), "get-up request rejected for a fallen robot");
    require(!up.start(model, data), "duplicate request restarted a get-up");
    double max_delta = 0, last_z = data->qpos[2];
    bool saw_torque = false;
    int stable = 0;
    int t = 0;
    for (; t < 8500; ++t) {
        const std::vector<mjtNum> before(data->qpos, data->qpos + model->nq);
        const std::vector<mjtNum> before_v(data->qvel, data->qvel + model->nv);
        up.step(model, data);
        require(std::equal(before.begin(), before.end(), data->qpos), "get-up wrote qpos");
        require(std::equal(before_v.begin(), before_v.end(), data->qvel), "get-up wrote qvel");
        for (int i = 0; i < 22; ++i) {
            require(std::isfinite(data->ctrl[i]) && data->ctrl[i] >= model->actuator_forcerange[2*i] &&
                data->ctrl[i] <= model->actuator_forcerange[2*i+1], "torque out of bounds");
            saw_torque |= std::abs(data->ctrl[i]) > 1.;
        }
        mj_step(model, data);
        if (t % 20 == 19) {
            max_delta = std::max(max_delta, std::abs(data->qpos[2] - last_z));
            last_z = data->qpos[2];
        }
        stable = up.upright(data) ? stable + 1 : 0;
    }
    require(up.state() == k1sim_getup::State::stood, "get-up did not reach stable stance");
    require(saw_torque && stable >= 1000 && max_delta < .02, "no continuous physical recovery");
    require(!up.start(model, data), "upright robot accepted a recovery request");
    std::cout << "polarity=" << polarity << " roll=" << roll << " success after "
              << up.elapsed() << " s, final z=" << data->qpos[2]
              << ", max 20 ms dz=" << max_delta << "\n";
}
} // namespace

int main(int argc, char** argv) try {
    require(argc == 3, "usage: test_getup <K1 model XML> <flat weights>");
    char error[1024] = {};
    const std::unique_ptr<mjModel, decltype(&mj_deleteModel)> model(
        mj_loadXML(argv[1], nullptr, error, sizeof(error)), mj_deleteModel);
    if (!model) throw std::runtime_error(error);
    require(model->nu == 22 && model->opt.timestep == .001, "unexpected test model");
    const k1sim_getup::Model policy(argv[2]);
    for (const int sign : {-1, 1})
        for (const double roll : {-5., 0., 5.}) trial(model.get(), policy, sign, roll);
} catch (const std::exception& e) {
    std::cerr << e.what() << "\n";
    return EXIT_FAILURE;
}
