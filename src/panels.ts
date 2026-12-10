import type { Panel } from "./layout";
import { valueOf, type K1Snapshot } from "./k1-client";

export type StatusTab = "Joints" | "Sensors" | "Services";
const jointNames = [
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
];

const offline = (label: string) =>
  '<div class="offline"><i></i>' + label + "</div>";
const grid = '<div class="control-grid" aria-hidden="true"><i></i></div>';

function chart(kind: "battery" | "temperature", demo: boolean): string {
  const values =
    kind === "battery"
      ? ["100%", "75%", "50%", "25%", "0%"]
      : ["55°", "50°", "45°", "40°", "35°"];
  const series =
    kind === "battery"
      ? [[31, 31, 34, 34, 36, 36, 41, 41, 46, 46]]
      : [
          [66, 64, 42, 43, 24, 21, 21, 36, 42, 48],
          [78, 71, 66, 50, 36, 36, 30, 42, 45, 50],
          [92, 82, 82, 66, 66, 55, 55, 52, 48, 47],
          [104, 100, 91, 91, 82, 72, 81, 69, 78, 75],
        ];
  return (
    '<div class="chart"><div class="chart-axis">' +
    values.map((v) => "<span>" + v + "</span>").join("") +
    '</div><div class="plot">' +
    (demo
      ? '<svg viewBox="0 0 270 120" preserveAspectRatio="none" role="img" aria-label="Демонстрационные данные">' +
        series
          .map(
            (line, i) =>
              '<polyline class="series series-' +
              i +
              '" points="' +
              line
                .map((y, x) => (x * 270) / (line.length - 1) + "," + y)
                .join(" ") +
              '"/>',
          )
          .join("") +
        "</svg>"
      : '<span class="no-series">Нет телеметрии</span>') +
    '</div><div class="chart-time"><span>−5 мин</span><span>−2 мин</span><span>Сейчас</span></div></div>'
  );
}

export function panelContent(
  id: Panel,
  demo: boolean,
  status: StatusTab,
  snapshot: K1Snapshot | null,
): string {
  const temp = new Map(
    (valueOf(snapshot?.temperatures) ?? []).map((j) => [j.index, j.celsius]),
  );
  const joints =
    valueOf(snapshot?.joints)?.map((j) =>
      j.name.replace(/[^a-zA-Z0-9_ -]/g, ""),
    ) ?? jointNames;
  const angles = valueOf(snapshot?.head.feedback);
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
    const check = '<span class="ok" title="Пример: норма">✓</span>';
    let content = "";
    if (status === "Joints") {
      content =
        '<table><thead><tr><th>Joint</th><th aria-label="Состояние CAN">CAN</th><th>°C</th><th>Limit</th></tr></thead><tbody>' +
        joints
          .map(
            (name, i) =>
              "<tr><td>" +
              name +
              "</td><td>" +
              (demo && !snapshot ? check : "—") +
              "</td><td>" +
              (snapshot
                ? (temp.get(i)?.toFixed(0) ?? "—")
                : demo
                  ? 35 + ((i * 7) % 13)
                  : "—") +
              "</td><td>" +
              (demo && !snapshot ? check : "—") +
              "</td></tr>",
          )
          .join("") +
        "</tbody></table>";
    } else {
      content = offline(
        status === "Sensors"
          ? "Состояние датчиков пока недоступно"
          : "Состояние сервисов пока недоступно",
      );
    }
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
      </svg><span class="camera-tag">ДЕМОНСТРАЦИОННЫЙ КАДР</span></div>`;
  }
  if (id === "motion" || id === "head") {
    const modes = id === "motion" ? ["X", "Y", "THETA"] : ["PITCH", "YAW"];
    return (
      '<div class="controller" aria-label="Управление заблокировано">' +
      '<div class="controller-pad">' +
      grid +
      (id === "motion"
        ? '<div class="rotate-grid" aria-hidden="true"><i></i></div>'
        : "") +
      '</div><dl class="readouts">' +
      modes
        .map(
          (name) =>
            "<div><dt>" +
            name +
            "</dt><dd>" +
            (demo
              ? name === "PITCH" && angles
                ? angles.pitchRad.toFixed(2) + " rad"
                : name === "YAW" && angles
                  ? angles.yawRad.toFixed(2) + " rad"
                  : "0.00"
              : "—") +
            "</dd></div>",
        )
        .join("") +
      '</dl><div class="control-note">Команды отключены</div></div>'
    );
  }
  return chart(id === "battery" ? "battery" : "temperature", demo);
}
