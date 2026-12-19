const strokes = {
  source: "M3 5h14v10H3z M7 18h6 M10 15v3 M6 10h2l2-3 2 5 1-2h1",
  down: "M5 8l5 5 5-5",
  dashboard: "M2 3h16v14H2z M8 3v14 M8 11h10",
  behavior: "M8 2h4v4H8z M2 14h5v4H2z M13 14h5v4h-5z M10 6v4 M4.5 14v-4h11v4",
  appearance:
    "M3 6h3m4 0h7M3 14h7m4 0h3 M10 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0 M14 14a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  audio: "M3 8h3l4-3v10l-4-3H3z M13 8a3 3 0 0 1 0 4 M15 5.5a6 6 0 0 1 0 9",
  simulator:
    "M2 4h16v12H2z M10 4v12 M2 8h2v4H2 M18 8h-2v4h2 M13 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  demo: "M5 3l12 7-12 7z",
  robocup:
    "M5 2v12m10-11v4c0 3-3 5-6 5H5m2-8a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm10 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM7 16a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  joints: "M3 4h2m3 0h9M3 10h2m3 0h9M3 16h2m3 0h9",
  camera: "M2 5h11v10H2z M13 9l5-3v8l-5-3",
  motion: "M10 2v16M2 10h16M7 5l3-3 3 3M5 7l-3 3 3 3M15 7l3 3-3 3M7 15l3 3 3-3",
  head: "M10 1v4m0 10v4M1 10h4m10 0h4M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0M9 10h2",
  battery: "M2 5h14v10H2z M18 8v4 M5 8v4 M8 8v4",
  temperatures: "M8 11V4a2 2 0 0 1 4 0v7a4 4 0 1 1-4 0zM10 9v6 M15 5h2m-2 3h1",
  motors: "M10 2l7 4v8l-7 4-7-4V6z M13 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  backup: "M3 8V3m0 5h5M3 8a7 7 0 1 1 1 6M10 6v5l3 1",
};
export function icon(name: keyof typeof strokes) {
  return `<svg class="ui-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${strokes[name]}"/></svg>`;
}
