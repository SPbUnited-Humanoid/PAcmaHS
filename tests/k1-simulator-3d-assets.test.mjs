import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { Box3, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

const path = new URL("../public/sim-3d/k1.glb", import.meta.url);

async function loadK1() {
  const bytes = await readFile(path);
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
  assert.ok(buffer.byteLength < 2 * 1024 * 1024, "keep the viewer lightweight");
  return new GLTFLoader().parseAsync(buffer, "");
}

test("K1 has one independently posed node per MuJoCo body and no remote resources", async () => {
  const { scene, parser } = await loadK1();
  const names = ["Trunk", "Head_1", "Head_2"];
  for (const side of ["Left", "Right"]) {
    for (const suffix of [
      "Arm_1",
      "Arm_2",
      "Arm_3",
      "Hip_Pitch",
      "Hip_Roll",
      "Hip_Yaw",
      "Shank",
      "Ankle_Cross",
    ])
      names.push(side + "_" + suffix);
    for (const part of ["hand", "foot"])
      names.push(side.toLowerCase() + "_" + part + "_link");
  }
  assert.deepEqual(
    scene.children.map((node) => node.name).sort(),
    names.sort(),
  );
  assert.equal(parser.json.buffers.length, 1);
  assert.equal(parser.json.buffers[0].uri, undefined);
  assert.equal(parser.json.images, undefined);
  assert.equal(parser.json.meshes.length, 44);
  const materials = new Set();
  let triangles = 0;
  for (const body of scene.children) {
    let count = 0;
    body.traverse((child) => {
      if (!child.isMesh) return;
      const { geometry, material } = child;
      materials.add(material.name);
      const { position, normal } = geometry.attributes;
      assert.equal(normal.count, position.count, body.name);
      assert.ok(
        position.array.every(Number.isFinite) &&
          normal.array.every(Number.isFinite),
        body.name,
      );
      assert.ok(
        geometry.index.array.every((i) => i < position.count),
        body.name,
      );
      count += geometry.index.count / 3;
    });
    assert.ok(count > 0, body.name);
    triangles += count;
  }
  assert.ok(
    triangles < 80000,
    "six robots must not draw the full-resolution CAD geometry",
  );
  assert.deepEqual([...materials].sort(), [
    "k1_accent",
    "k1_jersey",
    "k1_joint",
    "k1_logo",
    "k1_shell",
  ]);
});

test("the small sensors and thin hip shells retain all source triangles", async () => {
  const { scene } = await loadK1();
  for (const [part, faces] of [
    ["Head_2_joint", 6582],
    ["Left_Hip_Pitch_shell", 2644],
    ["Right_Hip_Pitch_shell", 2646],
  ]) {
    assert.equal(
      scene.getObjectByName(part).geometry.index.count / 3,
      faces,
      part,
    );
  }
});

test("K1 stays in metres in the Z-up Trunk frame, without baked-in root offsets", async () => {
  const { scene } = await loadK1();
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.00001, `${a} vs ${b}`);
  const trunk = scene.getObjectByName("Trunk");
  near(trunk.position.length(), 0);
  near(scene.getObjectByName("Head_2").position.z, 0.2479);
  near(scene.getObjectByName("Left_Hip_Pitch").position.y, 0.096);
  near(scene.getObjectByName("Right_Hip_Pitch").position.y, -0.096);
  for (const side of ["left", "right"]) {
    const foot = scene.getObjectByName(side + "_foot_link");
    near(foot.position.z, -0.51369);
    const hand = scene.getObjectByName(side + "_hand_link");
    near(hand.position.z, 0.01111872);
  }
  const extent = new Box3().setFromObject(scene, true).getSize(new Vector3());
  // Full-resolution MuJoCo mesh bounds in the pinned K1 ready keyframe.
  const reference = new Vector3(0.18539247, 0.53731067, 0.95460805);
  assert.ok(
    extent.distanceTo(reference) < 0.0002,
    "ready bounds differ by >0.2 mm",
  );
});

test("the distributed GLB retains both source licenses and the simulator's pinned revision", async () => {
  const { parser } = await loadK1();
  const { copyright, extras } = parser.json.asset;
  for (const name of ["Booster", "NUSim"]) {
    const notice = await readFile(
      new URL(`../src/motors/assets/${name}-LICENSE.txt`, import.meta.url),
      "utf8",
    );
    assert.ok(copyright.includes(notice.trim()), name);
  }
  const sources = await readFile(
    new URL("../sim/k1/sources.py", import.meta.url),
    "utf8",
  );
  assert.equal(extras.nusim, sources.match(/NUSIM = "([0-9a-f]{40})"/)[1]);
});
