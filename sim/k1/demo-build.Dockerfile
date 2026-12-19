# The base provides pre-fetched ROS dependencies and ONNX Runtime. User
# sources never supply Dockerfile instructions, host commands or network.
FROM pacmahs-k1:vision AS selected
USER 0:0
WORKDIR /soccer
SHELL ["/bin/bash", "-eo", "pipefail", "-c"]
RUN rm -rf src build install log
COPY --from=demo-src / ./src/
# Use the ONNX pair from this exact commit. An unhydrated LFS pointer or a
# missing model fails the build, never falling back to another revision.
RUN model=src/vision/model && \
    test "$(wc -c < "$model/sim_data_det_0126.onnx")" -gt 100000 && \
    test "$(wc -c < "$model/sim_data_seg_0126.onnx")" -gt 100000 && \
    install -m 644 "$model/sim_data_det_0126.onnx" "$model/det.onnx" && \
    install -m 644 "$model/sim_data_seg_0126.onnx" "$model/seg.onnx"
RUN sed -i 's/^set(BOOSTER_ROBOTICS_SDK_DEPENDENCIES .*)$/set(BOOSTER_ROBOTICS_SDK_DEPENDENCIES)/' src/vision/src/CMakeLists.txt && \
    source /opt/ros/humble/setup.bash && \
    colcon build --executor sequential --packages-select booster_interface booster_msgs game_controller_interface vision_interface game_controller \
      --cmake-args -DBUILD_TESTING=OFF
RUN source /opt/ros/humble/setup.bash && source install/setup.bash && \
    colcon build --executor sequential --packages-select brain vision --cmake-args \
      -DNO_CUDA=ON -DBUILD_TESTING=OFF -DCMAKE_CXX_FLAGS=-I/soccer/sdk/include
ARG DEMO_SHA
LABEL io.pacmahs.demo-sha=$DEMO_SHA
USER 65534:65534
