import { mountSimulator3D } from "./window";

// This entry never starts the main shell, updates or robot connections.
void mountSimulator3D(document.body)
  .then((dispose) =>
    window.addEventListener("pagehide", dispose, { once: true }),
  )
  .catch((error: unknown) => {
    const message = document.createElement("p");
    message.setAttribute("role", "alert");
    message.textContent =
      error instanceof Error ? error.message : "Не удалось открыть 3D-сцену.";
    document.body.replaceChildren(message);
    console.error(error);
  });
