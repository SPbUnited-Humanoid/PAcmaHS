FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS base
WORKDIR /sim
RUN apt-get -o APT::Status-Fd=1 update && apt-get -o APT::Status-Fd=1 install -y --no-install-recommends \
    libegl-mesa0=22.3.6-1+deb12u2 libgl1-mesa-dri=22.3.6-1+deb12u2 \
    libgl1=1.6.0-1 libegl1=1.6.0-1 libyaml-cpp0.7=0.7.0+dfsg-8+b1 libjpeg-turbo-progs=1:2.1.5-2 \
    && rm -rf /var/lib/apt/lists/*

FROM base AS build
RUN apt-get -o APT::Status-Fd=1 update && apt-get -o APT::Status-Fd=1 install -y --no-install-recommends \
    g++=4:12.2.0-3 libegl1-mesa-dev=22.3.6-1+deb12u2 libssl-dev \
    libjpeg62-turbo-dev=1:2.1.5-2 libyaml-cpp-dev=0.7.0+dfsg-8+b1 nlohmann-json3-dev=3.11.2-2
COPY requirements.txt .
RUN pip install --progress-bar raw --no-cache-dir --no-deps --only-binary=:all: --require-hashes --target=/deps -r requirements.txt
COPY download.py sources.py .
RUN python sources.py
COPY walk_weights.py .
RUN python walk_weights.py
COPY main.cpp camera.hpp walk.hpp odometry.hpp world.hpp timing.hpp ./
RUN g++ -std=c++20 -O2 -pthread -DK1SIM_SOURCE_DIR='"/sim"' -Iupstream -I/deps/mujoco/include \
    main.cpp upstream/module/Simulation/src/SimCore.cpp \
    /deps/mujoco/libmujoco.so.3.10.0 -lyaml-cpp -lEGL -ljpeg -lcrypto -o k1

FROM base
COPY --from=build /deps/mujoco/libmujoco.so.3.10.0 /usr/local/lib/
RUN ldconfig
COPY --from=build /sim/upstream/models/k1/meshes/livery/ models/k1/meshes/livery/
COPY --from=build /sim/upstream/models/k1/K1_22dof.xml /sim/upstream/models/k1/k1_scene_robocup_middle.xml models/k1/
COPY --from=build /sim/upstream/models/k1/LICENSE.booster_assets /sim/upstream/models/k1/VENDORED.md licenses/
COPY --from=build /deps/mujoco-3.10.0.dist-info/licenses/ licenses/mujoco/
COPY --from=build /sim/upstream/config/gains.yaml config/
COPY --from=build /sim/licenses/ licenses/
COPY --from=build /sim/k1 /sim/walk_weights.f32 ./
COPY smoke.py .
ENV EGL_PLATFORM=surfaceless LIBGL_ALWAYS_SOFTWARE=1 MESA_SHADER_CACHE_DISABLE=true
USER 65534:65534
ENTRYPOINT ["./k1"]
