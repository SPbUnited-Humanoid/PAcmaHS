import { icon } from "./icons";
import type { Panel } from "../layout";

export function createPanelFrame(
  id: Panel,
  title: string,
  trustedMarkup: string,
) {
  const card = document.createElement("article");
  card.className = "panel";
  card.dataset.panel = id;
  card.setAttribute("aria-label", title);

  const handle = document.createElement("header");
  handle.className = "panel-header";
  handle.title = "Перетащить панель к краю другой панели";
  const grip = document.createElement("span");
  grip.className = "grip";
  grip.setAttribute("aria-hidden", "true");
  grip.innerHTML = `<span class="grip-dots">⠿</span><span class="grip-icon">${icon(id === "k1control" ? "motion" : id)}</span>`;
  const heading = document.createElement("strong");
  heading.textContent = title;
  const close = document.createElement("button");
  close.className = "close";
  close.type = "button";
  close.setAttribute("aria-label", "Закрыть панель " + title);
  close.textContent = "×";
  handle.append(grip, heading, close);

  const content = document.createElement("div");
  content.className = "panel-content";
  content.innerHTML = trustedMarkup;
  card.append(handle, content);
  return { card, handle, close };
}
