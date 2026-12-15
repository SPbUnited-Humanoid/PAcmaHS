import {
  BoxGeometry,
  CanvasTexture,
  CylinderGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  SphereGeometry,
  SRGBColorSpace,
  Vector3,
  Float32BufferAttribute,
  RepeatWrapping,
} from "three";

// NUSim k1_scene_robocup_middle.xml, in metres. Only the paint is a texture:
// the goal posts, ball and all articulated bodies are real 3D geometry.
export function pitch() {
  const scale = 128;
  const canvas = document.createElement("canvas");
  canvas.width = 16 * scale;
  canvas.height = 11 * scale;
  const paint = canvas.getContext("2d")!;
  paint.translate(canvas.width / 2, canvas.height / 2);
  paint.scale(scale, -scale);
  paint.fillStyle = "#225742";
  paint.fillRect(-8, -5.5, 16, 11);
  for (let x = -7; x < 7; x++) {
    paint.fillStyle = x % 2 ? "#337a55" : "#357f59";
    paint.fillRect(x, -4.5, 1, 9);
  }
  paint.strokeStyle = "#e7f4e3";
  paint.lineWidth = 0.05;
  paint.beginPath();
  paint.rect(-7, -4.5, 14, 9);
  paint.moveTo(0, -4.5);
  paint.lineTo(0, 4.5);
  paint.moveTo(1.5, 0);
  paint.arc(0, 0, 1.5, 0, 2 * Math.PI);
  for (const sign of [-1, 1]) {
    const x = sign * 7;
    paint.rect(x, -3, -sign * 3, 6);
    paint.rect(x, -2, -sign, 4);
    for (const y of [-4.5, 4.5]) {
      paint.moveTo(x - sign * 0.5, y);
      paint.arc(
        x,
        y,
        0.5,
        sign > 0 ? Math.PI : 0,
        (-Math.sign(y) * Math.PI) / 2,
        sign * y < 0,
      );
    }
  }
  for (const x of [-5, 0, 5]) {
    paint.moveTo(x - 0.05, 0);
    paint.lineTo(x + 0.05, 0);
    paint.moveTo(x, -0.05);
    paint.lineTo(x, 0.05);
  }
  paint.stroke();
  // Subtle ground contact for each goal, baked into the static surface.
  paint.lineWidth = 0.09;
  paint.strokeStyle = "#102a2060";
  for (const x of [-7, 7]) {
    paint.beginPath();
    paint.moveTo(x, -1.3);
    paint.lineTo(x + 0.52, -1.3 + 0.36);
    paint.lineTo(x + 0.52, 1.3 + 0.36);
    paint.lineTo(x, 1.3);
    paint.stroke();
  }
  const grass = new CanvasTexture(canvas);
  grass.colorSpace = SRGBColorSpace;
  grass.anisotropy = 4;
  const field = new Group();
  const base = new Mesh(
    new BoxGeometry(16, 11, 0.12),
    new MeshBasicMaterial({ color: "#173e32" }),
  );
  base.position.z = -0.072;
  const markings = new Mesh(
    new PlaneGeometry(16, 11),
    new MeshBasicMaterial({ map: grass }),
  );
  markings.position.z = 0.001;
  // Texture rather than GL lines: at shallow angles WebKit's MSAA may
  // otherwise leave segments of the grid visible through the pitch.
  const tile = document.createElement("canvas");
  tile.width = tile.height = 64;
  const lines = tile.getContext("2d")!;
  lines.fillStyle = "#0c1a21";
  lines.fillRect(0, 0, 64, 64);
  lines.fillStyle = "#1c343e";
  lines.fillRect(0, 0, 1, 64);
  lines.fillRect(0, 0, 64, 1);
  const surface = new CanvasTexture(tile);
  surface.colorSpace = SRGBColorSpace;
  surface.wrapS = surface.wrapT = RepeatWrapping;
  surface.repeat.set(36, 36);
  const grid = new Mesh(
    new PlaneGeometry(36, 36),
    new MeshBasicMaterial({ map: surface }),
  );
  grid.position.z = -0.14;
  field.add(base, markings, grid);
  const post = new CylinderGeometry(0.05, 0.05, 1.8, 16);
  const bar = new CylinderGeometry(0.05, 0.05, 2.6, 16);
  const white = new MeshStandardMaterial({ color: "#f2f6f7", roughness: 0.74 });
  for (const x of [-7, 7]) {
    for (const y of [-1.3, 1.3]) {
      const upright = new Mesh(post, white);
      upright.rotation.x = Math.PI / 2;
      upright.position.set(x, y, 0.9);
      field.add(upright);
    }
    const crossbar = new Mesh(bar, white);
    crossbar.position.set(x, 0, 1.8);
    field.add(crossbar);
  }
  return field;
}

export function football() {
  // Simplified 12-patch pattern. Vertex colours rotate with the live quaternion.
  const sphere = new SphereGeometry(0.0785, 64, 40);
  const points = sphere.getAttribute("position");
  const colors = new Float32Array(3 * points.count);
  const patches: Vector3[] = [];
  const golden = (1 + Math.sqrt(5)) / 2;
  for (const a of [-1, 1])
    for (const b of [-golden, golden]) {
      patches.push(
        new Vector3(0, a, b).normalize(),
        new Vector3(a, b, 0).normalize(),
        new Vector3(b, 0, a).normalize(),
      );
    }
  const normal = new Vector3();
  for (let i = 0; i < points.count; i++) {
    normal.fromBufferAttribute(points, i).normalize();
    const spot = patches.some((p) => p.dot(normal) > 0.947);
    colors.fill(spot ? 0.01 : 0.94, i * 3, i * 3 + 3);
  }
  sphere.setAttribute("color", new Float32BufferAttribute(colors, 3));
  return new Mesh(sphere, new MeshStandardMaterial({ vertexColors: true }));
}

export function contactShadow() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext("2d")!;
  const fade = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  fade.addColorStop(0, "#041915a0");
  fade.addColorStop(0.52, "#0419154d");
  fade.addColorStop(1, "#04191500");
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, 128, 128);
  const material = new MeshBasicMaterial({
    map: new CanvasTexture(canvas),
    transparent: true,
    depthWrite: false,
  });
  return new Mesh(new PlaneGeometry(0.85, 0.58), material);
}
