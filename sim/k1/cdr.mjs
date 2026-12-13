// ros.websocket.v1 channels supported by src-tauri/src/k1/studio.rs.
// IDs belong to the publisher. Subscription IDs belong to each client.
export const channels = [
  [11, "/joint_states", "sensor_msgs/msg/JointState"],
  [12, "/low_state", "booster_interface/msg/LowState"],
  [13, "/odometer_state", "booster_interface/msg/Odometer"],
  [14, "/booster_video_stream", "sensor_msgs/msg/CompressedImage"],
].map(([id, topic, schemaName]) => ({
  id,
  topic,
  schemaName,
  encoding: "cdr",
}));

const sides = ["left", "right"];
const names = [
  "head_yaw",
  "head_pitch",
  ...sides.flatMap((s) =>
    ["shoulder_pitch", "shoulder_roll", "elbow_pitch", "elbow_yaw"].map(
      (n) => s + "_" + n,
    ),
  ),
  ...sides.flatMap((s) =>
    [
      "hip_pitch",
      "hip_roll",
      "hip_yaw",
      "knee_pitch",
      "ankle_pitch",
      "ankle_roll",
    ].map((n) => s + "_" + n),
  ),
];

// CDR1 little endian. Alignment is relative to the body after the encapsulation.
class Cdr {
  constructor(size = 2048) {
    this.buffer = Buffer.alloc(size);
    this.buffer[1] = 1;
    this.offset = 4;
  }
  align(n) {
    this.offset += (n - ((this.offset - 4) % n)) % n;
  }
  uint(value) {
    this.align(4);
    this.offset = this.buffer.writeUInt32LE(value, this.offset);
  }
  text(ascii) {
    this.uint(ascii.length + 1);
    this.offset += this.buffer.write(ascii, this.offset, "ascii") + 1;
  }
  header(ns, frame) {
    this.uint(Math.floor(ns / 1e9));
    this.uint(ns % 1e9);
    this.text(frame);
  }
  doubles(values) {
    this.uint(values.length);
    this.align(8);
    for (const v of values)
      this.offset = this.buffer.writeDoubleLE(v, this.offset);
  }
  floats(values) {
    for (const v of values)
      this.offset = this.buffer.writeFloatLE(v, this.offset);
  }
  finish() {
    return this.buffer.subarray(0, this.offset);
  }
}

function jointState({ ns, q, dq }) {
  const c = new Cdr();
  c.header(ns, "base_link");
  c.uint(names.length);
  for (const name of names) c.text(name + "_joint");
  c.doubles(q);
  c.doubles(dq);
  c.uint(0); // No measured effort.
  return c.finish();
}

function lowState({ rpy, gyro, acc, q, dq }) {
  const c = new Cdr();
  c.floats([...rpy, ...gyro, ...acc]);
  // The reader requires both arrays of 22 MotorState records, 36 bytes each.
  // Leave the entire physical array and unmeasured mode/temperature fields unset (zero).
  c.uint(22);
  c.offset += 22 * 36;
  c.uint(22);
  for (let i = 0; i < 22; i++) {
    c.buffer.writeFloatLE(q[i], c.offset + 4);
    c.buffer.writeFloatLE(dq[i], c.offset + 8);
    c.offset += 36;
  }
  return c.finish();
}

function image({ ns, jpeg }) {
  const bytes = Buffer.from(jpeg, "base64");
  if (
    bytes.length < 4 ||
    bytes.length > 512 * 1024 ||
    bytes.readUInt16BE() !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  ) {
    throw new Error("Invalid K1 camera frame");
  }
  const c = new Cdr(128);
  c.header(ns, "head_booster_stereo_rgb_link");
  c.text("jpeg");
  c.uint(bytes.length);
  return Buffer.concat([c.finish(), bytes]);
}

export function encode(sample) {
  if (!Number.isSafeInteger(sample.ns) || sample.ns < 0)
    throw new Error("Invalid simulation time");
  for (const key of ["q", "dq", "gyro", "acc", "rpy", "odom"]) {
    const v = sample[key];
    const length = key === "q" || key === "dq" ? 22 : 3;
    if (
      !Array.isArray(v) ||
      v.length !== length ||
      !v.every((n) => Number.isFinite(n) && Number.isFinite(Math.fround(n)))
    ) {
      throw new Error("Invalid K1 vector: " + key);
    }
  }
  const odom = new Cdr(16);
  odom.floats(sample.odom);
  const data = new Map([
    [channels[0].id, jointState(sample)],
    [channels[1].id, lowState(sample)],
    [channels[2].id, odom.finish()],
  ]);
  if (sample.jpeg !== undefined) data.set(channels[3].id, image(sample));
  return data;
}
