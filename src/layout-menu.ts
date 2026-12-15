import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Entry = { choice: string; label: string; selected: boolean };
type Model = {
  entries: Entry[];
  hasSavedSelection: boolean;
  panels: {
    id: string;
    label: string;
    opened: boolean;
    unavailable: boolean;
  }[];
  transient: boolean;
  demo: boolean;
};

export function createLayoutMenu(run: (action: string) => void) {
  let requested: Model | undefined;
  let listening = false;
  let sending = false;
  let lastSent = "";
  let revision = 0;

  async function flush(): Promise<void> {
    if (!listening || sending || !requested) return;
    const model = requested;
    const signature = revision + ":" + JSON.stringify(model);
    if (signature === lastSent) return;
    sending = true;
    try {
      await invoke("sync_layout_menu", model);
      lastSent = signature;
      document.body.setAttribute("data-native-layouts", "");
    } catch {
      lastSent = "";
      // A broken native bridge must not take away the browser controls.
      document.body.removeAttribute("data-native-layouts");
    } finally {
      sending = false;
      if (revision + ":" + JSON.stringify(requested) !== signature)
        void flush();
    }
  }

  return {
    sync(model: Model, force = false) {
      if (force) revision++;
      requested = model;
      void flush();
    },
    async start() {
      if (!isTauri()) return;
      try {
        await listen<string>("workspace-layout-action", ({ payload }) => {
          if (typeof payload === "string") run(payload);
        });
        listening = true;
        await flush();
      } catch {
        // Retain the toolbar if event permissions or the native bridge fail.
      }
    },
  };
}
