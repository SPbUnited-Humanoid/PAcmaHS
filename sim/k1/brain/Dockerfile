FROM ros:humble-ros-base-jammy@sha256:a18afd4a42ad603579d03b9012385dfeaf2e848423f0a6c41699766e7849c86c AS soccer
SHELL ["/bin/bash", "-eo", "pipefail", "-c"]
WORKDIR /soccer
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    git git-lfs libyaml-cpp-dev libeigen3-dev libopencv-dev ros-humble-behaviortree-cpp \
    ros-humble-backward-ros ros-humble-tf2-geometry-msgs ros-humble-image-transport \
    python3-opencv python3-yaml && rm -rf /var/lib/apt/lists/*

ADD --checksum=sha256:726f5cfc4709c6821d36d4c5332d6b61df2d5bf91a9787b8012e6596fa388a8b https://codeload.github.com/SPbUnited-Humanoid/robocup_demo/tar.gz/3e15f4b9f0e6679589ea63ee20190bb4215b082b /tmp/demo.tar.gz
ADD --checksum=sha256:28d1866cbb09cdda6aebfe60d95b6e08a65fb06fa0fe2bc6694424480955acb9 https://codeload.github.com/BoosterRobotics/booster_robotics_sdk/tar.gz/b002d9ecd261edc9ed6f98e3da4320694b8a474c /tmp/sdk.tar.gz
RUN tar -xzf /tmp/demo.tar.gz --strip-components=1 --wildcards '*/LICENSE' '*/src/brain/*' '*/src/game_controller/*' '*/src/interface/*' '*/src/vision/config/*' && \
    mkdir -p sdk && tar -xzf /tmp/sdk.tar.gz -C sdk --strip-components=1 --wildcards '*/LICENSE' '*/include/booster/*'
ENV CMAKE_BUILD_PARALLEL_LEVEL=2
RUN source /opt/ros/humble/setup.bash && \
    colcon build --executor sequential --packages-select booster_interface booster_msgs game_controller_interface vision_interface game_controller \
    --cmake-args -DBUILD_TESTING=OFF
RUN source /opt/ros/humble/setup.bash && source install/setup.bash && \
    colcon build --packages-select brain --cmake-args -DBUILD_TESTING=OFF -DCMAKE_CXX_FLAGS=-I/soccer/sdk/include

FROM soccer AS fixtures
COPY scenario.py referee.py .
ENV HOME=/tmp ROS_LOCALHOST_ONLY=1 ROS_DOMAIN_ID=73
USER 65534:65534
ENTRYPOINT ["bash", "-ec", "source /opt/ros/humble/setup.bash && source install/setup.bash && exec python3 scenario.py \"$@\"", "k1-test"]

FROM soccer AS vision_runtime

RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libpcl-dev && rm -rf /var/lib/apt/lists/*
RUN tar -xzf /tmp/demo.tar.gz --strip-components=1 --wildcards '*/src/vision/src/*' '*/src/vision/include/*' '*/src/vision/launch/*' '*/src/vision/CMakeLists.txt' '*/src/vision/package.xml' '*/src/vision/thirdparty/include/*' && \
    sed -i 's/^set(BOOSTER_ROBOTICS_SDK_DEPENDENCIES .*)$/set(BOOSTER_ROBOTICS_SDK_DEPENDENCIES)/' src/vision/src/CMakeLists.txt
ARG MEDIA=https://media.githubusercontent.com/media/BoosterRobotics/robocup_demo/fa4f31ccb4428a9e60e90b4f54eb80499caeb0ca
ADD --checksum=sha256:4410f04175bb3a7bc79ed7cfce2a5ab0e9c695be8cb488fbfd9d5619dc492005 ${MEDIA}/src/vision/model/sim_data_det_0126.onnx src/vision/model/det.onnx
ADD --checksum=sha256:fdcfa2cbda43a218d8614d2d119e063789a5656d202f460c7e3a78ee9447ee46 ${MEDIA}/src/vision/model/sim_data_seg_0126.onnx src/vision/model/seg.onnx
ARG TARGETARCH
RUN case "$TARGETARCH" in \
    arm64) path=third_party_aarch64/onnxruntime-linux-aarch64-1.23.2.tgz; sha=7c63c73560ed76b1fac6cff8204ffe34fe180e70d6582b5332ec094810241e5c ;; \
    amd64) path=third_party/onnxruntime-linux-x64-1.23.2.tgz; sha=1fa4dcaef22f6f7d5cd81b28c2800414350c10116f5fdd46a2160082551c5f9b ;; \
    *) exit 1 ;; esac && \
    python3 -c 'from urllib.request import urlretrieve; import sys; urlretrieve(sys.argv[1], "/tmp/ort.tgz")' "$MEDIA/$path" && \
    echo "$sha  /tmp/ort.tgz" | sha256sum --check && mkdir /opt/onnxruntime && \
    tar -xzf /tmp/ort.tgz -C /opt/onnxruntime --strip-components=1 && \
    echo /opt/onnxruntime/lib > /etc/ld.so.conf.d/onnxruntime.conf && ldconfig
RUN source /opt/ros/humble/setup.bash && source install/setup.bash && \
    colcon build --packages-select vision --cmake-args -DNO_CUDA=ON -DBUILD_TESTING=OFF

RUN chmod 644 src/vision/model/*.onnx
FROM vision_runtime AS camera
COPY scenario.py camera.py live.py referee.py ./
ENV HOME=/tmp ROS_LOCALHOST_ONLY=1 ROS_DOMAIN_ID=73
USER 65534:65534
ENTRYPOINT ["bash", "-ec", "source /opt/ros/humble/setup.bash && source install/setup.bash && exec python3 scenario.py \"$@\"", "k1-test"]

# Snapshot sources are an explicit local context, never part of the checkout.
FROM vision_runtime AS robot_snapshot
RUN mv src/vision/model /opt/k1-sim-models && rm -rf src build install log sdk
COPY --from=k1snapshot /src/ ./src/
COPY --from=k1snapshot /sdk/include/ ./sdk/include/
RUN mv /opt/k1-sim-models src/vision/model &&     sed -i 's/^set(BOOSTER_ROBOTICS_SDK_DEPENDENCIES .*)$/set(BOOSTER_ROBOTICS_SDK_DEPENDENCIES)/' src/vision/src/CMakeLists.txt &&     source /opt/ros/humble/setup.bash &&     colcon build --executor sequential --packages-select booster_interface booster_msgs game_controller_interface vision_interface game_controller       --cmake-args -DBUILD_TESTING=OFF &&     source install/setup.bash &&     colcon build --executor sequential --packages-select brain vision       --cmake-args -DNO_CUDA=ON -DBUILD_TESTING=OFF -DCMAKE_CXX_FLAGS=-I/soccer/sdk/include
COPY scenario.py camera.py live.py referee.py ./
ENV HOME=/tmp ROS_LOCALHOST_ONLY=1 ROS_DOMAIN_ID=73 K1_ROBOT_SNAPSHOT=1
USER 65534:65534
ENTRYPOINT ["bash", "-ec", "source /opt/ros/humble/setup.bash && source install/setup.bash && exec python3 scenario.py \"$@\"", "k1-test"]
