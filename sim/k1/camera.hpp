#pragma once

#include <cstdio>
#include <cstdlib>
#include <jpeglib.h>
#include <mujoco/mujoco.h>
#include <openssl/evp.h>
#include <stdexcept>
#include <string>
#include <vector>

#include "module/Camera/src/OffscreenContext.hpp"

class HeadCamera {
    static constexpr int width = 544, height = 448;
    k1sim::module::camera::OffscreenContext gl{width, height};
    mjvCamera camera{};
    mjvOption options{};
    mjvScene scene{};
    mjrContext renderer{};
    std::vector<unsigned char> pixels = std::vector<unsigned char>(width * height * 3);

public:
    explicit HeadCamera(const mjModel* model) {
        if (!gl.valid()) throw std::runtime_error("EGL offscreen context unavailable");
        mjv_defaultCamera(&camera);
        camera.type = mjCAMERA_FIXED;
        camera.fixedcamid = mj_name2id(model, mjOBJ_CAMERA, "head");
        if (camera.fixedcamid < 0) throw std::runtime_error("missing K1 head camera");
        mjv_defaultOption(&options);
        mjv_defaultScene(&scene);
        mjv_makeScene(model, &scene, 2000);
        mjr_defaultContext(&renderer);
        mjr_makeContext(model, &renderer, mjFONTSCALE_100);
        mjr_setBuffer(mjFB_OFFSCREEN, &renderer);
    }

    ~HeadCamera() {
        mjr_freeContext(&renderer);
        mjv_freeScene(&scene);
    }

    std::string capture(const mjModel* model, mjData* data) {
        mjv_updateScene(model, data, &options, nullptr, &camera, mjCAT_ALL, &scene);
        scene.flags[mjRND_SHADOW] = 0;
        scene.flags[mjRND_REFLECTION] = 0;
        const mjrRect rect{0, 0, width, height};
        mjr_render(rect, &scene, &renderer);
        mjr_readPixels(pixels.data(), nullptr, rect, &renderer);

        jpeg_compress_struct jpeg{};
        jpeg_error_mgr errors{};
        jpeg.err = jpeg_std_error(&errors);
        jpeg_create_compress(&jpeg);
        unsigned char* bytes = nullptr;
        unsigned long size = 0;
        jpeg_mem_dest(&jpeg, &bytes, &size);
        jpeg.image_width = width;
        jpeg.image_height = height;
        jpeg.input_components = 3;
        jpeg.in_color_space = JCS_RGB;
        jpeg_set_defaults(&jpeg);
        jpeg_set_quality(&jpeg, 85, TRUE);
        jpeg_start_compress(&jpeg, TRUE);
        while (jpeg.next_scanline < height) {
            // OpenGL reads bottom first, ROS images start at the top.
            auto row = pixels.data() + (height - 1 - jpeg.next_scanline) * width * 3;
            jpeg_write_scanlines(&jpeg, &row, 1);
        }
        jpeg_finish_compress(&jpeg);
        jpeg_destroy_compress(&jpeg);
        std::string encoded(4 * ((size + 2) / 3) + 1, '\0');
        encoded.resize(EVP_EncodeBlock(reinterpret_cast<unsigned char*>(encoded.data()), bytes, size));
        std::free(bytes);
        return encoded;
    }
};
