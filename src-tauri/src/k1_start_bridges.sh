# Starts only the installed ROS telemetry bridge if absent.
set -eu
base="$HOME/.bs-server"
command -v ss >/dev/null || exit 21
ros_up() { ss -H -ltn 'sport = :8765' | grep -q '[[:alnum:]]'; }
wait_ready() {
  for i in 1 2 3 4 5 6; do
    "$@" && return 0
    sleep 1
  done
  return 1
}
if ! ros_up; then
  ros_setup=/opt/booster/BoosterRos2Interface/install/setup.bash
  ros_profile=/opt/booster/BoosterRos2/fastdds_profile.xml
  test -r "$ros_profile" && test -r "$ros_setup" || exit 21
  bash "$base/Ros/manage/scripts/ros-bridge-server-manager.sh" start \
    --ros_env "$ros_setup" --fastdds_profile "$ros_profile" \
    --ros_bridge_params --ros-args -p port:=8765 -p send_strategy:=tiered || exit 21
  wait_ready ros_up || exit 21
fi
