// Fixed, simulation-only policy. No sockets, SDK, external programs or files.
// This is a geometric ball follower, not the ROS RoboCup Demo vision pipeline.
let previous;
const clamp = (x, bound) => Math.min(bound, Math.max(-bound, x));
process.on("disconnect", () => process.exit(0));
process.on("message", ({ tick, simTime, robot, ball }) => {
  const { id, generation, x, y, yaw, fallen } = robot;
  const dx = ball.x - x;
  const dy = ball.y - y;
  const angle = Math.atan2(dy, dx) - yaw;
  const turn = Math.atan2(Math.sin(angle), Math.cos(angle));
  const distance = Math.hypot(dx, dy);

  // Slew from rest after relocation. Only the authoritative physics clock
  // advances the policy; a slow host must not amplify a movement command.
  const prior = previous?.generation === generation ? previous : null;
  const dt = prior ? Math.max(0, Math.min(0.1, simTime - prior.simTime)) : 0;
  const speed = prior?.vx ?? 0;
  const target = 0.42;
  const vx =
    fallen || Math.abs(turn) > 0.8 || distance <= 0.42
      ? 0
      : speed + clamp(target - speed, dt * 0.8);
  const vyaw =
    fallen || distance <= 0.42 || Math.abs(turn) < 0.06
      ? 0
      : clamp(turn * 1.4, 0.9);
  previous = { generation, simTime, vx };
  process.send({ id, generation, tick, simTime, vx, vy: 0, vyaw });
});
