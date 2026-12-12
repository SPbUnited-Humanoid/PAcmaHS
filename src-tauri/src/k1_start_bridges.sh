# Fixed command passed to the default shell of the verified Booster account.
# No install, restart, password, shell interpolation from the client or motion RPC.
set -eu
base="$HOME/.bs-server"
command -v ss >/dev/null || exit 21
ros_up() { ss -H -ltn 'sport = :8765' | grep -q '[[:alnum:]]'; }
motion_only_local() {
  ss -H -ltn 'sport = :8051' | awk '$4 !~ /^(127\.0\.0\.1|\[::1\]):8051$/ {bad=1} END {exit bad}';
}
motion_up() { ss -H -ltn 'sport = :8051' | awk '$4 == "127.0.0.1:8051" {found=1} END {exit !found}'; }
wait_ready() {
  for i in 1 2 3 4 5 6; do
    "$@" && return 0
    sleep 1
  done
  return 1
}
motion_only_local || exit 23
if ! ros_up; then
  ros_setup=/opt/booster/BoosterRos2Interface/install/setup.bash
  ros_profile=/opt/booster/BoosterRos2/fastdds_profile.xml
  test -r "$ros_profile" && test -r "$ros_setup" || exit 21
  bash "$base/Ros/manage/scripts/ros-bridge-server-manager.sh" start \
    --ros_env "$ros_setup" --fastdds_profile "$ros_profile" \
    --ros_bridge_params --ros-args -p port:=8765 -p send_strategy:=tiered || exit 21
  wait_ready ros_up || exit 21
fi
if ! motion_up; then
  python3 "$base/Motion/manage/scripts/start.py" start || exit 22
  wait_ready motion_up || exit 22
fi
motion_only_local || exit 23
