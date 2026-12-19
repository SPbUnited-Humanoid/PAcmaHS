import { k1ControlMarkup } from "./k1-control";
import { chart } from "./chart";
import { behaviorMapPanel } from "./behavior-map";
import type { Panel } from "./layout";
import { valueOf, type K1Snapshot } from "./k1-client";
import { joystickMarkup } from "./joystick";
import { isCrank } from "./motors/model";

export type StatusTab = "Joints" | "Sensors" | "Services";
const offlineJoints = [
  "head_yaw_joint",
  "head_pitch_joint",
  ...["left", "right"].flatMap((side) =>
    ["shoulder_pitch", "shoulder_roll", "elbow_pitch", "elbow_yaw"].map(
      (part) => side + "_" + part + "_joint",
    ),
  ),
  ...["left", "right"].flatMap((side) =>
    [
      "hip_pitch",
      "hip_roll",
      "hip_yaw",
      "knee_pitch",
      "ankle_pitch",
      "ankle_roll",
    ].map((part) => side + "_" + part + "_joint"),
  ),
].map((name, index) => ({
  name,
  index,
  positionRad: null,
  velocityRadS: null,
}));

const offline = (label: string) =>
  '<div class="offline"><i></i>' + label + "</div>";

function reading(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const formatted = value.toFixed(3);
  return formatted === "-0.000" ? "0.000" : formatted;
}

export function sensorContent(snapshot: K1Snapshot | null): string {
  const imu = valueOf(snapshot?.imu);
  const odometry = valueOf(snapshot?.odometry);
  let content = "";
  if (imu) {
    const rows = ["X · Roll", "Y · Pitch", "Z · Yaw"]
      .map(
        (axis, i) =>
          `<tr><td>${axis}</td><td>${reading(imu.rpy[i])}</td><td>${reading(imu.gyro[i])}</td><td>${reading(imu.acc[i])}</td></tr>`,
      )
      .join("");
    content += `<table aria-label="IMU"><thead><tr><th>IMU</th><th>Угол, рад</th><th>Гироскоп, рад/с</th><th>Ускорение, м/с²</th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  if (odometry) {
    content += `<table aria-label="Одометрия"><thead><tr><th>Одометрия</th><th>X, м</th><th>Y, м</th><th>θ, рад</th></tr></thead><tbody><tr><td title="Локальная система координат, не координаты на поле">Локальная СК</td><td>${reading(odometry.x)}</td><td>${reading(odometry.y)}</td><td>${reading(odometry.theta)}</td></tr></tbody></table>`;
  }
  return content || offline("Нет данных датчиков");
}

function jointContent(demo: boolean, snapshot: K1Snapshot | null): string {
  const temperatures = new Map(
    (valueOf(snapshot?.temperatures) ?? []).map((j) => [j.index, j.celsius]),
  );
  const joints = valueOf(snapshot?.joints) ?? offlineJoints;
  const example = demo && !snapshot;
  const check = example
    ? '<span class="ok" title="Пример: норма">✓</span>'
    : "—";
  const rows = joints
    .map(({ index, name, positionRad, velocityRadS }) => {
      const label = name.replace(/[^a-zA-Z0-9_ -]/g, "");
      // These rows are virtual ankle axes. Physical crank temperatures belong on the motor map.
      const celsius = isCrank(index)
        ? undefined
        : example
          ? 35 + ((index * 7) % 13)
          : temperatures.get(index);
      const values = [
        reading(positionRad),
        reading(velocityRadS),
        check,
        celsius?.toFixed(0) ?? "—",
        check,
      ];
      return `<tr><td>${label}</td>${values.map((v) => (v === "—" ? '<td class="missing">—</td>' : `<td>${v}</td>`)).join("")}</tr>`;
    })
    .join("");
  return `<table><thead><tr><th>Joint</th><th title="Положение сустава">q, рад</th><th title="Угловая скорость">dq, рад/с</th><th aria-label="Состояние CAN">CAN</th><th>°C</th><th>Limit</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export function panelContent(
  id: Panel,
  demo: boolean,
  status: StatusTab,
  snapshot: K1Snapshot | null,
): string {
  if (id === "k1control") return k1ControlMarkup();
  if (id === "simulator" || id === "audio" || id === "robocup") return "";
  if (id === "behavior") return behaviorMapPanel(demo);
  if (id === "motors") return '<div class="mi"></div>';
  if (id === "joints") {
    const tabs = (["Joints", "Sensors", "Services"] as const)
      .map(
        (name) =>
          '<button type="button" class="subtab" data-status="' +
          name +
          '" aria-pressed="' +
          (name === status) +
          '">' +
          name +
          "</button>",
      )
      .join("");
    const content =
      status === "Joints"
        ? jointContent(demo, snapshot)
        : status === "Sensors"
          ? sensorContent(snapshot)
          : offline("Диагностика сервисов недоступна");
    return (
      '<div class="subtabs">' +
      tabs +
      '</div><div class="table-scroll">' +
      content +
      "</div>"
    );
  }
  if (id === "camera") {
    if (!demo) return offline("Нет сигнала с камеры");
    return `<div class="camera-demo" role="img" aria-label="Условный кадр футбольного поля">
      <svg viewBox="0 0 620 246" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <defs><linearGradient id="turf" x2="0" y2="1"><stop stop-color="#455744"/><stop offset="1" stop-color="#283d31"/></linearGradient><pattern id="net" width="10" height="9" patternUnits="userSpaceOnUse"><path d="M0 9V0H10" fill="none" stroke="#747e72"/></pattern></defs>
        <rect width="620" height="246" fill="#242a2c"/><path d="M0 19H620M0 42H620M80 0V107M216 0V107M405 0V107M540 0V107" stroke="#383f41" fill="none"/>
        <path d="M0 97H620V246H0Z" fill="url(#turf)"/><path d="M0 243 192 113M620 243 428 113M0 219H620M0 138H620" fill="none" stroke="#a9b5a7" stroke-opacity=".67" stroke-width="2"/>
        <rect x="253" y="46" width="114" height="62" fill="url(#net)" stroke="#d1d2c8" stroke-width="4"/><ellipse cx="310" cy="199" rx="26" ry="9" fill="#263428"/><circle cx="310" cy="183" r="20" fill="#c98442"/><path d="m303 169 13 3 5 10-10 8-11-6zM296 189l-4 5m29-12 8 7m-18 1 4 11" fill="none" stroke="#523524" stroke-width="3"/>
      </svg><span class="camera-tag">Демо · условный кадр</span></div>`;
  }
  if (id === "motion" || id === "head")
    return joystickMarkup(id, valueOf(snapshot?.head.feedback));
  return chart(
    id === "battery" ? "battery" : "temperature",
    demo,
    demo && id === "battery" ? valueOf(snapshot?.battery)?.percent : undefined,
  );
}
