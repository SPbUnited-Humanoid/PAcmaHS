import { invoke, isTauri } from "@tauri-apps/api/core";
import type { SimulatorPlayer } from "./sim-match";

type Readout<T> =
  | { status: "unavailable"; reason: string }
  | {
      status: "available" | "demo";
      sample: { receivedAtMs: number; value: T };
    };

export type JointReading = {
  index: number;
  name: string;
  positionRad: number;
  velocityRadS: number | null;
  estimatedTorqueNm: number | null;
  motorModeRaw: number | null;
  motorTemperatureRaw: number | null;
};

export type K1Snapshot = {
  connection: {
    status: string;
    reason?: string | null;
    source?: string | null;
  };
  profile?: K1Profile;
  stockPreviewAtMs?: number;
  simulatorPlayer?: SimulatorPlayer;
  simulatorCameraSession?: number;
  credentialWarning?: string;
  joints: Readout<JointReading[]>;
  camera: Readout<{ jpegBase64: string; fps?: number | null }>;
  odometry: Readout<{ x: number; y: number; theta: number }>;
  temperatures: Readout<{ index: number; celsius: number }[]>;
  battery: Readout<{
    percent: number;
    voltageV: number | null;
    currentA: number | null;
  }>;
  head: { feedback: Readout<{ pitchRad: number; yawRad: number }> };
  imu: Readout<{ rpy: number[]; gyro: number[]; acc: number[] }>;
};

export const valueOf = <T>(reading?: Readout<T>): T | undefined =>
  reading && reading.status !== "unavailable"
    ? reading.sample.value
    : undefined;

export async function switchFixture(
  enabled: boolean,
): Promise<K1Snapshot | null> {
  if (!isTauri()) return null; // visual-only browser fallback
  if (!enabled) {
    const next = await invoke<K1Snapshot>("k1_disconnect");
    if (next.connection.status !== "disconnected")
      throw new Error("K1 disconnect not confirmed");
    return next;
  }
  const snapshot = await invoke<K1Snapshot>("k1_connect", {
    request: { source: "demo" },
  });
  if (snapshot.connection.status !== "demo")
    throw new Error("K1 demo fixture unavailable");
  return snapshot;
}

export const canUseSimulator = isTauri;
export const connectSimulator = (): Promise<K1Snapshot> =>
  invoke("k1_connect", { request: { source: "simulator" } });

export type SimulatorCameraFrame = {
  sequence: number;
  player: SimulatorPlayer | null;
  jpegBase64: string;
  fps: number | null;
};
export type SimulatorCameraPoll = {
  active: boolean;
  frame: SimulatorCameraFrame | null;
};
export const nextSimulatorCamera = (
  sessionId: number,
  after: number | null,
): Promise<SimulatorCameraPoll> =>
  invoke("k1_next_simulator_camera", { sessionId, after });

export type K1Profile = {
  id: string;
  label: string;
  serialNumber?: string;
  canPrepareBridges?: boolean;
};
export type K1Profiles = { profiles: K1Profile[]; readerAvailable: boolean };
export const addK1Profile = (
  label: string,
  address: string,
): Promise<K1Profile> => invoke("k1_add_profile", { label, address });
export const renameK1Profile = (
  robotId: string,
  label: string,
): Promise<K1Profile> => invoke("k1_rename_profile", { robotId, label });
export const removeK1Profile = (robotId: string): Promise<void> =>
  invoke("k1_remove_profile", { robotId });
export type K1SerialRead =
  | { status: "deferred" }
  | { status: "unavailable" }
  | { status: "verified"; serial: string }
  | { status: "mismatch" };
export const readK1Serial = (robotId: string): Promise<K1SerialRead> =>
  invoke("k1_read_serial", { robotId });
export const availableK1Profiles = (): Promise<K1Profiles | null> =>
  isTauri() ? invoke("k1_list_profiles") : Promise.resolve(null);
export type K1SshRequest =
  { kind: "saved" } | { kind: "password"; username: string; password: string };

export const connectK1Profile = (
  robotId: string,
  ssh?: K1SshRequest,
): Promise<K1Snapshot> =>
  invoke("k1_connect_pinned", ssh ? { robotId, ssh } : { robotId });
export const currentK1Snapshot = (): Promise<K1Snapshot> =>
  invoke("k1_get_snapshot");

export type K1AgentInventory = {
  agents: { id: string; name: string }[];
  activeAgentId: string | null;
};

export const readK1Agents = (robotId: string): Promise<K1AgentInventory> =>
  invoke("k1_read_agents", { robotId });

export type LiveK1Mode = "DAMP" | "PREP" | "WALK" | "SOCCER" | "CUSTOM";
export type LiveK1Action = "stand" | "wave" | "dance";
export type LiveK1Status = {
  mode: LiveK1Mode | null;
  modes: LiveK1Mode[];
  actions: LiveK1Action[];
  walk: boolean;
  head: boolean;
};
export type LiveK1Axes = {
  walk?: { x: number; y: number; turn: number };
  head?: { x: number; y: number };
};
export type LiveK1Command =
  | { type: "status" }
  | { type: "stop"; centerHead?: boolean }
  | { type: "mode"; mode: LiveK1Mode; expectedMode: LiveK1Mode }
  | { type: "action"; action: LiveK1Action; expectedMode: LiveK1Mode }
  | ({ type: "axes"; expectedMode: LiveK1Mode } & LiveK1Axes);
export type LiveK1Session = {
  sessionId: string;
  serial: string;
  firmware: string;
  status: LiveK1Status;
};
export const openLiveK1 = (
  robotId: string,
  ssh?: K1SshRequest,
): Promise<LiveK1Session> =>
  invoke("k1_motion_open", ssh ? { robotId, ssh } : { robotId });
export const exchangeLiveK1 = (
  sessionId: string,
  command: LiveK1Command,
): Promise<{ status: LiveK1Status; accepted: boolean; refusal?: string }> =>
  invoke("k1_motion_exchange", { sessionId, command });
export const closeLiveK1 = (sessionId: string): Promise<void> =>
  invoke("k1_motion_close", { sessionId });
