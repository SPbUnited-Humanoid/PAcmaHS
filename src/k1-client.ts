import { invoke, isTauri } from "@tauri-apps/api/core";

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
  profile?: { id: string; label: string };
  joints: Readout<JointReading[]>;
  camera: Readout<{ jpegBase64: string }>;
  odometry: Readout<{ x: number; y: number; theta: number }>;
  temperatures: Readout<{ index: number; celsius: number }[]>;
  battery: Readout<{ percent: number; voltageV: number; currentA: number }>;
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

export type K1Profiles = {
  profiles: { id: string; label: string }[];
  readerAvailable: boolean;
};

export const availableK1Profiles = (): Promise<K1Profiles | null> =>
  isTauri() ? invoke("k1_list_profiles") : Promise.resolve(null);
export const connectK1Profile = (robotId: string): Promise<K1Snapshot> =>
  invoke("k1_connect_pinned", { robotId });
export const currentK1Snapshot = (): Promise<K1Snapshot> =>
  invoke("k1_get_snapshot");
