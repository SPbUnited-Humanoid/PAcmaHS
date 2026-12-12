import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const shell = readFileSync(
  new URL("../src-tauri/src/k1_start_bridges.sh", import.meta.url),
  "utf8",
);

test(
  "K1 bridge startup reuses running services and refuses network-exposed motion",
  { skip: process.platform === "win32" },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "pacmahs-bootstrap-"));
    try {
      const ros = join(dir, "ros");
      const control = join(dir, "motion");
      writeFileSync(ros, "");
      writeFileSync(control, "");
      mkdirSync(join(dir, "bin"));
      writeFileSync(
        join(dir, "bin", "ss"),
        `#!/bin/sh
case "$*" in
  *8765*) if [ "$ROS_UP" = yes ] || [ -f "$TEST_DIR/started-ros" ]; then echo "LISTEN 0 128 0.0.0.0:8765 0.0.0.0:*"; fi ;;
  *8051*) if [ "$MOTION_UP" != missing ]; then echo "LISTEN 0 3 $MOTION_UP:8051 0.0.0.0:*"; elif [ -f "$TEST_DIR/started-motion" ]; then echo "LISTEN 0 3 127.0.0.1:8051 0.0.0.0:*"; fi ;;
esac
`,
        { mode: 0o755 },
      );
      const base = join(dir, ".bs-server");
      mkdirSync(join(base, "Ros/manage/scripts"), { recursive: true });
      writeFileSync(
        join(base, "Ros/manage/scripts/ros-bridge-server-manager.sh"),
        'test "$1" = start && printf "ROS\n" && touch "$TEST_DIR/started-ros"\n',
      );
      writeFileSync(
        join(dir, "bin", "python3"),
        '#!/bin/sh\ntest "$2" = start && printf "MOTION\n" && touch "$TEST_DIR/started-motion"\n',
        { mode: 0o755 },
      );
      const exec = (rosUp, motion) =>
        spawnSync(
          "bash",
          [
            "-c",
            shell
              .replace(
                "/opt/booster/BoosterRos2Interface/install/setup.bash",
                ros,
              )
              .replace("/opt/booster/BoosterRos2/fastdds_profile.xml", control),
          ],
          {
            env: {
              ...process.env,
              PATH: join(dir, "bin") + ":" + process.env.PATH,
              HOME: dir,
              TEST_DIR: dir,
              ROS_UP: rosUp,
              MOTION_UP: motion,
            },
            encoding: "utf8",
            timeout: 5000,
          },
        );
      let r = exec("yes", "127.0.0.1");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "");
      r = exec("no", "0.0.0.0");
      assert.equal(r.status, 23);
      assert.equal(r.stdout, "");
      r = exec("no", "missing");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "ROS\nMOTION\n");
      r = exec("no", "missing");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
