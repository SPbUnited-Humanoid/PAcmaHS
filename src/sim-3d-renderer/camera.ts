import {
  OrthographicCamera,
  PerspectiveCamera,
  Plane,
  Raycaster,
  Vector2,
  Vector3,
} from "three";

export type Sim3dCameraMode = "free" | "top" | "follow";
export type Point = { x: number; y: number };
const ground = new Plane(new Vector3(0, 0, 1), 0);
const elevation = Math.PI * 0.262;
const angle = 38;
const halfField = { x: 8.15, y: 5.65 };
const tangent = Math.tan((angle * Math.PI) / 360);
const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

// Local camera only. +X points right and +Y away from the initial camera, +Z up.
// An orthographic top view keeps every link exactly above its field coordinates.
export class FieldCamera {
  mode: Sim3dCameraMode = "free";
  readonly ray = new Raycaster();
  readonly target = new Vector3();
  private top = new OrthographicCamera(-1, 1, 1, -1, 0.02, 150);
  private view = new PerspectiveCamera(angle, 1, 0.02, 150);
  private yaw = 0;
  private tilt = elevation;
  private distance = 1;
  private unit = 1;
  private fitted = true;
  private cursor = new Vector2();

  get lens() {
    return this.mode === "top" ? this.top : this.view;
  }

  resize(width: number, height: number) {
    this.view.aspect = width / height;
    if (this.fitted) this.fit();
    this.align();
  }

  private fit() {
    // At the near touchline the pitch is wider in screen space than at centre.
    const overhead = this.mode === "top";
    const scale = Math.max(
      halfField.y * (overhead ? 1 : Math.sin(this.tilt)),
      halfField.x / this.view.aspect,
    );
    const depth = overhead ? 0 : Math.cos(this.tilt);
    this.distance = scale / tangent + halfField.y * depth;
    // Centre the projected touchlines, rather than the centre spot. The near
    // half of a perspective field occupies a little more of the window.
    this.target.y = (-(halfField.y ** 2) * depth) / this.distance;
    this.distance += this.target.y * depth;
    this.fitted = true;
  }

  setMode(mode: Sim3dCameraMode, heading = 0) {
    this.mode = mode;
    this.yaw = 0;
    this.tilt = elevation;
    this.target.set(0, 0, 0);
    if (mode === "follow") {
      this.distance = 4.2;
      this.tilt = 0.5;
      // Start on the front three-quarter view. The camera thereafter follows
      // translation, not body rotation: a turning K1 never spins the view.
      this.yaw = heading + 0.78;
      this.fitted = false;
    } else this.fit();
    this.align();
  }

  follow(position: readonly number[], ball: boolean) {
    if (this.mode !== "follow") return;
    this.target.set(
      position[0],
      position[1],
      Math.max(ball ? 0.1 : 0.15, position[2]),
    );
    this.align();
  }

  private align() {
    const camera = this.lens;
    this.unit = this.distance * tangent;
    if (camera === this.top) {
      this.top.right = this.unit * this.view.aspect;
      this.top.left = -this.top.right;
      this.top.top = this.unit;
      this.top.bottom = -this.unit;
      camera.position.copy(this.target);
      camera.position.z += 30;
      camera.up.set(0, 1, 0);
    } else {
      const c = Math.cos(this.tilt),
        s = Math.sin(this.tilt);
      const x = Math.sin(this.yaw),
        y = -Math.cos(this.yaw);
      // Explicit up vector avoids a pole singularity at the top-view transition.
      camera.up.set(-x * s, -y * s, c);
      camera.position
        .set(x * c, y * c, s)
        .multiplyScalar(this.distance)
        .add(this.target);
    }
    camera.lookAt(this.target);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }

  orbit(dx: number, dy: number) {
    if (this.mode === "top") {
      this.mode = "free";
      this.tilt = Math.PI / 2;
    }
    this.fitted = false;
    this.yaw -= dx * 0.006;
    this.tilt = clamp(this.tilt + dy * 0.006, 0.08, Math.PI / 2);
    this.align();
  }

  pan(dx: number, dy: number, height: number) {
    if (this.mode === "follow") this.mode = "free";
    const unit = (2 * this.unit) / height;
    const c = Math.cos(this.yaw),
      s = Math.sin(this.yaw);
    this.target.x = clamp(this.target.x - (dx * c + dy * s) * unit, -8, 8);
    this.target.y = clamp(this.target.y + (dy * c - dx * s) * unit, -5.5, 5.5);
    this.fitted = false;
    this.align();
  }

  zoom(amount: number, pointable: boolean) {
    const from =
      pointable && this.mode !== "follow" ? this.groundPoint() : null;
    this.distance = clamp(
      this.distance * Math.exp(clamp(amount, -500, 500) * 0.0016),
      0.5,
      Math.max(55, 30 / this.view.aspect),
    );
    this.fitted = false;
    this.align();
    if (from) {
      this.ray.setFromCamera(this.cursor, this.lens);
      const to = this.groundPoint();
      if (to) {
        this.target.x = clamp(this.target.x + from.x - to.x, -8, 8);
        this.target.y = clamp(this.target.y + from.y - to.y, -5.5, 5.5);
        this.align();
      }
    }
  }

  point(event: MouseEvent, rect: DOMRect) {
    const x = (event.clientX - rect.left) / rect.width,
      y = (event.clientY - rect.top) / rect.height;
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return false;
    this.cursor.set(x * 2 - 1, 1 - y * 2);
    this.ray.setFromCamera(this.cursor, this.lens);
    return true;
  }
  groundPoint() {
    return this.ray.ray.intersectPlane(ground, new Vector3());
  }
}
