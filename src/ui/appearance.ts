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
      <label for="appearance-accent">Акцент</label>
      <select id="appearance-accent"></select>
    </div>
    <p id="appearance-status" role="status" hidden></p>
    <form method="dialog" class="appearance-actions">
      <button id="appearance-close" type="submit" class="primary">Готово</button>
    </form>
  </dialog>
`;

export function initializeAppearance() {
  let selected = readAppearance();
  applyAppearance(document.documentElement, selected);
  return function bindAppearance() {
    const dialog =
      document.querySelector<HTMLDialogElement>("#appearance-dialog")!;
    const theme = dialog.querySelector<HTMLSelectElement>("#appearance-theme")!;
    const accent =
      dialog.querySelector<HTMLSelectElement>("#appearance-accent")!;
    const status = dialog.querySelector<HTMLElement>("#appearance-status")!;
    const trigger =
      document.querySelector<HTMLButtonElement>("#appearance-open")!;

    for (const { id, label } of themes) theme.add(new Option(label, id));
    accent.add(new Option("Как в теме", ""));
    for (const { id, label } of accents) accent.add(new Option(label, id));

    const open = () => {
      if (document.querySelector("dialog[open]")) return;
      theme.value = selected.themeId;
      accent.value = selected.accentId ?? "";
      dialog.showModal();
    };
    const change = () => {
      selected = parseAppearance(
        JSON.stringify({
          version: 1,
          themeId: theme.value,
          accentId: accent.value || null,
        }),
      );
      applyAppearance(document.documentElement, selected);
      const saved = writeAppearance(selected);
      status.hidden = saved;
      status.textContent = saved
        ? ""
        : "Выбор действует до закрытия приложения: сохранить его не удалось.";
    };

    trigger.addEventListener("click", open);
    theme.addEventListener("change", change);
    accent.addEventListener("change", change);
    return open;
  };
}
