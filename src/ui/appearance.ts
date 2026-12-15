import "./appearance.css";
import { applyAppearance } from "../themes/apply";
import { accents, themes } from "../themes/catalog";
import {
  parseAppearance,
  readAppearance,
  writeAppearance,
} from "../themes/preferences";

export const appearanceMarkup = `
  <dialog id="appearance-dialog" aria-labelledby="appearance-heading">
    <h2 id="appearance-heading">Оформление</h2>
    <div class="appearance-options">
      <label for="appearance-theme">Интерфейс</label>
      <select id="appearance-theme"></select>
    </div>
    <fieldset id="appearance-accent">
      <legend>Акцент</legend>
      <div class="accent-swatches"></div>
      <p id="appearance-accent-name" aria-hidden="true"></p>
    </fieldset>
    <p id="appearance-simulator" hidden>Выбранные цвета вернутся после отключения симулятора.</p>
    <p id="appearance-status" role="status" hidden></p>
    <form method="dialog" class="appearance-actions">
      <button id="appearance-close" type="submit" class="primary">Готово</button>
    </form>
  </dialog>
`;

export function initializeAppearance() {
  let selected = readAppearance();
  let simulator = false;
  const apply = () =>
    applyAppearance(document.documentElement, selected, simulator);
  apply();
  return function bindAppearance() {
    const dialog =
      document.querySelector<HTMLDialogElement>("#appearance-dialog")!;
    const theme = dialog.querySelector<HTMLSelectElement>("#appearance-theme")!;
    const accent =
      dialog.querySelector<HTMLFieldSetElement>("#appearance-accent")!;
    const swatches = accent.querySelector<HTMLElement>(".accent-swatches")!;
    const accentName = accent.querySelector<HTMLElement>(
      "#appearance-accent-name",
    )!;
    const status = dialog.querySelector<HTMLElement>("#appearance-status")!;
    const trigger =
      document.querySelector<HTMLButtonElement>("#appearance-open")!;

    for (const { id, label } of themes) theme.add(new Option(label, id));
    const choices = [
      { id: "", label: "Как в теме", color: null },
      ...accents.map(({ id, label, tokens }) => ({
        id,
        label,
        color: tokens["--accent"],
      })),
    ];
    const radios = choices.map(({ id, label, color }) => {
      const choice = document.createElement("label");
      choice.className = "accent-choice";
      choice.dataset.accentChoice = id;
      choice.title = label;
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "appearance-accent";
      radio.value = id;
      radio.setAttribute("aria-label", label);
      const face = document.createElement("span");
      face.setAttribute("aria-hidden", "true");
      face.className = color ? "accent-swatch-color" : "accent-swatch-default";
      if (color) face.style.setProperty("--swatch", color);
      else face.textContent = label;
      choice.append(radio, face);
      swatches.append(choice);
      return radio;
    });
    const syncAccent = () => {
      const id = selected.accentId ?? "";
      for (const radio of radios) radio.checked = radio.value === id;
      accentName.textContent = id
        ? (choices.find((choice) => choice.id === id)?.label ?? "")
        : "";
    };

    const open = () => {
      if (document.querySelector("dialog[open]")) return;
      theme.value = selected.themeId;
      syncAccent();
      dialog.showModal();
    };
    const change = () => {
      selected = parseAppearance(
        JSON.stringify({
          version: 1,
          themeId: theme.value,
          accentId: radios.find((radio) => radio.checked)?.value || null,
        }),
      );
      apply();
      syncAccent();
      const saved = writeAppearance(selected);
      status.hidden = saved;
      status.textContent = saved
        ? ""
        : "Выбор действует до закрытия приложения: сохранить его не удалось.";
    };

    trigger.addEventListener("click", open);
    theme.addEventListener("change", change);
    accent.addEventListener("change", change);
    return {
      open,
      setSimulator(active: boolean) {
        if (simulator === active) return;
        simulator = active;
        dialog.querySelector<HTMLElement>("#appearance-simulator")!.hidden =
          !active;
        apply();
      },
    };
  };
}
