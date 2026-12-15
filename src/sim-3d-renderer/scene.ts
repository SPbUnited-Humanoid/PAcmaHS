import {
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  Material,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  OrthographicCamera,
  PlaneGeometry,
  RingGeometry,
  Scene,
  Vector3,
  type BufferGeometry,
  type Camera,
  type Texture,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { Frame, Player } from "../sim3d/session";
import { football, contactShadow, pitch } from "./field";
import type { FieldCamera, Point } from "./camera";

type Place = Point & { blocked: boolean };
type Pose = Pick<Player, "position" | "quaternion">;

function pose(node: Object3D, value: Pose) {
  node.position.fromArray(value.position);
  const [w, x, y, z] = value.quaternion;
  node.quaternion.set(x, y, z, w);
}

function applyLinks(model: Group, robot: Player) {
  // The GLB is flat by design: every link is already in MuJoCo world space.
  // Applying the torso pose to the parent as well would rotate/translate twice.
  for (const node of model.children) pose(node, robot.links[node.name]);
}

function disposeTree(...roots: Object3D[]) {
  // All six players and the drop preview share the same immutable buffers.
  const geometry = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  for (const root of roots)
    root.traverse((node) => {
      if (!(node instanceof Mesh)) return;
      geometry.add(node.geometry);
      for (const material of Array.isArray(node.material)
        ? node.material
        : [node.material]) {
        materials.add(material);
        if (material.map) textures.add(material.map);
      }
    });
  for (const item of [...geometry, ...materials, ...textures]) item.dispose();
}

function marker(root: Group, color: number) {
  const ring = new Mesh(
    new RingGeometry(0.295, 0.335, 56),
    new MeshBasicMaterial({ color }),
  );
  ring.position.z = 0.01;
  // A small triangle on the ring makes a turned player readable even from above.
  const heading = new Mesh(new RingGeometry(0, 0.085, 3), ring.material);
  heading.position.set(0.4, 0, 0.01);
  root.add(ring, heading);
  return ring;
}

function arrow() {
  const group = new Group();
  const fill = new MeshBasicMaterial({
    color: 0xffd26c,
    depthTest: false,
    depthWrite: false,
    transparent: true,
  });
  const bar = new Mesh(new PlaneGeometry(1, 0.06), fill);
  bar.position.x = 0.5;
  const tip = new Mesh(new RingGeometry(0, 0.14, 3), fill);
  tip.position.x = 1;
  tip.renderOrder = bar.renderOrder = 10;
  group.add(bar, tip);
  return group;
}

function teamPlayer(
  id: string,
  template: Group,
  shadow: Mesh,
  labels: HTMLElement,
) {
  const body = template.clone();
  const blue = id.startsWith("blue");
  const color = blue ? 0x60baff : 0xff778d;
  body.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    node.userData.pick = id;
    if (node.material.name === "k1_jersey") {
      const jersey: MeshStandardMaterial = node.material.clone();
      jersey.color.set(blue ? 0x368cec : 0xe54764);
      node.material = jersey;
    }
  });
  const base = new Group();
  const ring = marker(base, color);
  base.add(shadow.clone());
  const tag = document.createElement("span");
  tag.dataset.player = id;
  tag.dataset.team = blue ? "blue" : "red";
  tag.className = "sim3d-player-tag";
  tag.textContent = id.slice(-1);
  tag.hidden = true;
  labels.append(tag);
  const group = new Group();
  group.add(base, body);
  group.visible = false;
  return {
    id,
    group,
    body,
    base,
    tag,
    ring,
    color,
    anchor: new Vector3(),
    label: new Vector3(),
    screen: new Vector3(),
  };
}

export function createMatchScene(host: HTMLElement) {
  const graph = new Scene();
  const ambient = new HemisphereLight(0xfffcf6, 0xc0caca, 1.9);
  ambient.position.set(0, 0, 1);
  const key = new DirectionalLight(0xfff7ea, 2.1);
  key.position.set(-5, -4, 8);
  const rim = new DirectionalLight(0xcfe8ff, 1.9);
  rim.position.set(3, 5, 4);
  graph.background = new Color("#0c1a21");
  const ball = football();
  ball.userData.pick = "ball";
  const shadow = contactShadow();
  shadow.position.z = 0.004;
  const ballShadow = shadow.clone();
  ballShadow.scale.set(0.32, 0.43, 1);
  const halo = new Mesh(
    new RingGeometry(0.125, 0.157, 40),
    new MeshBasicMaterial({ color: 0xffda73 }),
  );
  ball.visible = halo.visible = ballShadow.visible = false;
  graph.add(pitch(), ambient, key, rim, ball, halo, ballShadow);
  const labels = document.createElement("div");
  labels.className = "sim3d-player-tags";
  labels.setAttribute("aria-hidden", "true");
  const axes = document.createElement("div");
  axes.className = "sim3d-axes";
  axes.innerHTML = "<span>X</span><span>Y</span>";
  labels.append(axes);
  let heading: number | undefined;
  host.append(labels);
  const players = new Map<string, ReturnType<typeof teamPlayer>>();
  const ghostMaterial = new MeshBasicMaterial({
    color: 0x9cfff0,
    transparent: true,
    opacity: 0.55,
    depthWrite: false,
  });
  const ballGhost = new Mesh(ball.geometry, ghostMaterial);
  const ghostTarget = new Mesh(
    new RingGeometry(0.28, 0.335, 48),
    ghostMaterial,
  );
  const forceArrow = arrow();
  ballGhost.visible = forceArrow.visible = ghostTarget.visible = false;
  graph.add(ballGhost, forceArrow, ghostTarget);
  let live: Frame | undefined;
  let template: Group | undefined;
  let ghost: Group | undefined;
  const load = new AbortController();
  const ballScreen = new Vector3();
  const ballEdge = new Vector3();

  async function loadModel() {
    // All GLB buffers are embedded; no remote resources and no local Python.
    const response = await fetch("/sim-3d/k1.glb", { signal: load.signal });
    if (!response.ok) throw new Error("Missing K1 model");
    const model = (
      await new GLTFLoader().parseAsync(await response.arrayBuffer(), "")
    ).scene;
    if (load.signal.aborted) {
      disposeTree(model);
      return;
    }
    template = model;
    if (model.children.length !== 23 || !model.getObjectByName("Trunk"))
      throw new Error("Invalid K1 model");
    ghost = model.clone();
    ghost.traverse((node) => {
      if (node instanceof Mesh) node.material = ghostMaterial;
    });
    ghost.visible = false;
    graph.add(ghost);
    for (const team of ["blue", "red"])
      for (let slot = 1; slot <= 3; slot++) {
        const id = team + "-" + slot;
        const item = teamPlayer(id, model, shadow, labels);
        players.set(id, item);
        graph.add(item.group);
      }
  }

  function update(snapshot: Frame) {
    if (
      !template ||
      snapshot.robots.some(
        (r) =>
          !players.has(r.id) ||
          template!.children.some((node) => !Object.hasOwn(r.links, node.name)),
      )
    )
      return false;
    live = snapshot;
    for (const player of players.values())
      if (
        player.group.visible &&
        !snapshot.robots.some((r) => r.id === player.id)
      ) {
        player.group.visible = false;
        player.tag.hidden = true;
      }
    for (const robot of snapshot.robots) {
      const player = players.get(robot.id)!;
      player.group.visible = true;
      applyLinks(player.body, robot);
      player.base.position.set(robot.position[0], robot.position[1], 0);
      player.base.rotation.z = robot.yaw ?? 0;
      player.anchor.fromArray(robot.position);
      let high = robot.position[2];
      for (const node of player.body.children)
        high = Math.max(high, node.position.z);
      player.anchor.z = high + 0.19;
      const crashed = robot.codeStatus === "crashed";
      const warn = robot.fallen || robot.codeStatus === "delayed";
      player.ring.material.color.set(
        crashed ? 0xf94256 : warn ? 0xffbe40 : player.color,
      );
      const status = crashed ? "crashed" : warn ? "warning" : "normal";
      if (player.tag.dataset.status !== status)
        player.tag.dataset.status = status;
    }
    ball.visible = true;
    pose(ball, snapshot.ball);
    ballShadow.visible = true;
    ballShadow.position.set(ball.position.x, ball.position.y, 0.004);
    halo.position.set(ball.position.x, ball.position.y, 0.01);
    return true;
  }

  function project(p: Vector3, camera: Camera, width: number, height: number) {
    p.project(camera);
    p.x = ((p.x + 1) * width) / 2;
    p.y = ((1 - p.y) * height) / 2;
  }
  function decorate(
    camera: Camera,
    width: number,
    height: number,
    selected: string,
    hover: string,
  ) {
    if (!live) return;
    // Arrow keys and the inspector use world axes, not camera-relative ones.
    // Show their horizontal bearing independently of view elevation.
    const matrix = camera.matrixWorld.elements;
    const overhead = camera instanceof OrthographicCamera;
    if (axes.hidden !== overhead) axes.hidden = overhead;
    const yaw = Math.atan2(matrix[1], matrix[0]);
    if (yaw !== heading) {
      heading = yaw;
      axes.style.setProperty("--bearing", yaw + "rad");
    }
    project(ballScreen.copy(ball.position), camera, width, height);
    project(
      ballEdge
        .setFromMatrixColumn(camera.matrixWorld, 0)
        .multiplyScalar(0.157)
        .add(ball.position),
      camera,
      width,
      height,
    );
    const pixels = Math.abs(ballEdge.x - ballScreen.x);
    const showBall = selected === "ball" || hover === "ball";
    // Preserve the real ball size. The marker stays legible at full-pitch scale.
    halo.visible = showBall || pixels < 11;
    halo.scale.setScalar(
      Math.max(showBall ? 1.15 : 1, (showBall ? 10 : 7) / Math.max(1, pixels)),
    );
    halo.material.color.set(showBall ? 0xffda73 : 0x173524);
    // Reserve all pick targets before placing any badge. Even the very first
    // badge must not cover the last robot in a tightly packed formation.
    const occupied: Vector3[] = [ballScreen];
    for (const robot of live.robots) {
      const centre = players.get(robot.id)!.screen;
      project(centre.fromArray(robot.position), camera, width, height);
      if (Math.abs(centre.z) <= 1) occupied.push(centre);
    }
    function available(x: number, y: number) {
      return (
        x >= 13 &&
        x <= width - 13 &&
        y >= 13 &&
        y <= height - 13 &&
        !occupied.some(
          (pt) => Math.abs(x - pt.x) < 24 && Math.abs(y - pt.y) < 24,
        )
      );
    }
    for (const player of players.values()) {
      if (!player.group.visible) continue;
      const { id, ring, screen, tag, label, anchor } = player;
      const active = selected === id,
        hot = hover === id;
      ring.scale.setScalar(active ? 1.19 : hot ? 1.1 : 1);
      tag.classList.toggle("selected", active);
      tag.classList.toggle("hovered", hot);
      project(label.copy(anchor), camera, width, height);
      label.y = Math.min(label.y - 15, screen.y - 28);
      // Keep the number next to its owner instead of stacking labels above
      // unrelated players. In a crowd, hide it rather than steal a click.
      if (!available(label.x, label.y)) {
        if (available(screen.x + 28, screen.y))
          label.set(screen.x + 28, screen.y, screen.z);
        else if (available(screen.x - 28, screen.y))
          label.set(screen.x - 28, screen.y, screen.z);
        else if (overhead && available(screen.x, screen.y + 28))
          label.set(screen.x, screen.y + 28, screen.z);
        else label.z = Infinity;
      }
      const hidden = Math.abs(label.z) > 1;
      if (tag.hidden !== hidden) tag.hidden = hidden;
      if (hidden) continue;
      occupied.push(label);
      tag.style.transform =
        "translate(" +
        Math.round(label.x) +
        "px," +
        Math.round(label.y) +
        "px) translate(-50%,-50%)";
    }
  }

  function pick(camera: FieldCamera, cursor: Point) {
    if (!live) return "";
    const distance = (point: Vector3) =>
      Math.abs(point.z) > 1
        ? Infinity
        : Math.hypot(point.x - cursor.x, point.y - cursor.y);
    const targets: Object3D[] = [ball];
    let best = distance(ballScreen);
    let id = best <= 11 ? "ball" : "";
    for (const player of players.values()) {
      if (!player.group.visible) continue;
      if (!player.tag.hidden && distance(player.label) <= 12) return player.id;
      const d = distance(player.screen);
      if (d < best && d <= 12) {
        id = player.id;
        best = d;
      }
      targets.push(player.body);
    }
    // Reserve a small hit target even for the 15.7 cm ball when zoomed out.
    return (
      camera.ray.intersectObjects(targets, true)[0]?.object.userData.pick ?? id
    );
  }

  function clearPreview() {
    if (ghost) ghost.visible = false;
    ballGhost.visible = ghostTarget.visible = forceArrow.visible = false;
  }

  function preview(id: string, point: Place) {
    if (!live || !ghost) return;
    ghostMaterial.color.set(point.blocked ? 0xff5353 : 0x9cfff0);
    ghostTarget.position.set(point.x, point.y, 0.012);
    ghostTarget.scale.setScalar(id === "ball" ? 0.55 : 1);
    ghostTarget.visible = true;
    if (id === "ball") {
      ballGhost.position.set(point.x, point.y, 0.0785);
      ballGhost.visible = true;
    } else {
      const robot = live.robots.find((player) => player.id === id)!;
      applyLinks(ghost, robot);
      ghost.position.set(
        point.x - robot.position[0],
        point.y - robot.position[1],
        0,
      );
      ghost.visible = true;
    }
  }
  function push(position: readonly number[], dx: number, dy: number) {
    forceArrow.position.fromArray(position);
    forceArrow.rotation.z = Math.atan2(dy, dx);
    forceArrow.scale.set(Math.max(0.12, Math.min(2, Math.hypot(dx, dy))), 1, 1);
    forceArrow.visible = true;
  }
  function releaseGraphics() {
    // Remove the previous context's GPU handles and dispose listeners.
    // Three re-uploads the same CPU buffers on the next restored draw.
    disposeTree(graph, ...(template ? [template] : []));
  }
  function dispose() {
    load.abort();
    labels.remove();
    releaseGraphics();
    graph.clear();
    players.clear();
  }

  return {
    graph,
    loadModel,
    update,
    decorate,
    pick,
    preview,
    push,
    clearPreview,
    releaseGraphics,
    dispose,
  };
}
