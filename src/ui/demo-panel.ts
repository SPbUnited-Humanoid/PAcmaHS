import { invoke, isTauri } from "@tauri-apps/api/core";
import { simulatorPlayerLabel } from "../sim-match";
import "./demo-panel.css";

type RepoRef = {
  name: string;
  label: string;
  kind: "branch" | "tag";
  sha: string;
};
type Catalog = { url: string; defaultRef: string | null; refs: RepoRef[] };
type Revision = { sha: string; date: string; title: string };
type Prepared = { url: string; sha: string; path: string };

export type DemoTarget = {
  sessionId: string;
  matchEpoch: number;
  playerId: string;
  generation: number;
};

type Source =
  | { kind: "offline" }
  | { kind: "robot"; id: string; label: string }
  | {
      kind: "sim";
      session: string | null;
      playerId?: string;
      generation?: number;
      matchEpoch?: number;
    };

type Run = {
  phase: "stopped" | "starting" | "running" | "stopping" | "failed";
  runId?: string;
  sha?: string;
  message?: string;
  canStart?: boolean;
};

const defaultUrl = "https://github.com/SPbUnited-Humanoid/robocup_demo";
const storageKey = "pacmahs.robocup.repository.v1";
const gitUrl =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]+\/?$/i;

function savedRepository(): { url: string; ref?: string; selected?: Revision } {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (typeof saved?.url === "string" && gitUrl.test(saved.url)) {
      return {
        url: saved.url,
        ref: typeof saved.ref === "string" ? saved.ref : undefined,
        selected:
          /^[a-f0-9]{40}$/.test(saved?.selected?.sha ?? "") &&
          typeof saved.selected.title === "string" &&
          typeof saved.selected.date === "string"
            ? saved.selected
            : undefined,
      };
    }
  } catch {
    // The local settings store is optional; the panel still works.
  }
  return { url: defaultUrl };
}

function message(error: unknown, fallback: string): string {
  const value =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : "";
  if (!value || /command .*not found|not allowed|denied by scope/i.test(value))
    return fallback;
  return value.slice(0, 360);
}

const dates = new Intl.DateTimeFormat("ru", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

function revisionDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : dates.format(date);
}

const labels = {
  stopped: "Код не запущен",
  starting: "Запуск RoboCup Demo",
  running: "RoboCup Demo запущен",
  stopping: "Остановка RoboCup Demo",
  failed: "Сбой RoboCup Demo",
} as const;

export function bindDemoPanel(getTarget: () => Promise<DemoTarget | null>) {
  const view = document.createElement("section");
  view.className = "robocup-panel";
  view.setAttribute("aria-label", "Версии и запуск RoboCup Demo");
  view.innerHTML = `
    <form class="robocup-repository">
      <label>Репозиторий GitHub
        <input type="text" inputmode="url" autocomplete="off" spellcheck="false" maxlength="250" required>
      </label>
      <button type="submit">Получить версии</button>
    </form>
    <p class="robocup-access"></p>
    <label class="robocup-refs" hidden>Ветка или тег <select></select></label>
    <p class="robocup-no-tags" hidden>Тегов нет.</p>
    <div class="robocup-commits" role="group" aria-label="Последние коммиты" hidden></div>
    <div class="robocup-pin" hidden>
      <span></span><button type="button">Скопировать SHA</button>
      <input type="text" readonly aria-label="Полный SHA" hidden>
    </div>
    <div class="robocup-actions">
      <button type="button" class="robocup-prepare">Подготовить версию</button>
      <button type="button" class="robocup-open">Открыть в VS Code</button>
    </div>
    <p class="robocup-progress" role="status" hidden></p>
    <p class="robocup-error" role="alert" hidden></p>
    <section class="robocup-target" aria-label="Выбранная цель">
      <strong class="robocup-target-name"></strong>
      <p class="robocup-target-status" role="status"></p>
      <div class="robocup-target-error" role="alert" hidden></div>
      <div class="robocup-actions">
        <button type="button" class="robocup-deploy" disabled hidden>Обновить на роботе</button>
        <button type="button" class="robocup-open-robot" disabled hidden>Открыть на роботе</button>
        <button type="button" class="robocup-start primary">Запустить</button>
        <button type="button" class="robocup-stop">Остановить</button>
      </div>
    </section>
  `;
  const el = <T extends HTMLElement = HTMLElement>(selector: string) =>
    view.querySelector<T>(selector)!;
  const form = el<HTMLFormElement>("form");
  const input = el<HTMLInputElement>("form input");
  const refresh = el<HTMLButtonElement>("form button");
  const refs = el<HTMLSelectElement>(".robocup-refs select");
  const refsLabel = el(".robocup-refs");
  const noTags = el(".robocup-no-tags");
  const access = el(".robocup-access");
  const commits = el(".robocup-commits");
  const pin = el(".robocup-pin");
  const shaInput = el<HTMLInputElement>(".robocup-pin input");
  const prepare = el<HTMLButtonElement>(".robocup-prepare");
  const open = el<HTMLButtonElement>(".robocup-open");
  const start = el<HTMLButtonElement>(".robocup-start");
  const stop = el<HTMLButtonElement>(".robocup-stop");
  const progress = el(".robocup-progress");
  const error = el(".robocup-error");
  const runError = el(".robocup-target-error");
  const targetStatus = el(".robocup-target-status");
  const native = isTauri();
  const saved = savedRepository();
  input.value = saved.url;

  let catalog: Catalog | undefined;
  let selectedRef = "";
  let revisions: Revision[] = [];
  let selected: Revision | undefined;
  let prepared: Prepared | undefined;
  let catalogBusy = false;
  let refOptionsKey = "";
  let commitRowsKey = "";

  let source: Source = { kind: "offline" };
  let sourceKey = "offline";
  let sourceRevision = 0;
  let target: DemoTarget | null = null;
  let run: Run | null = null;
  let runIssue = "";
  let runtimeAction: "start" | "stop" | undefined;
  let statusPending = false;
  let timer: number | undefined;

  function setText(node: HTMLElement, value: string) {
    if (node.textContent !== value) node.textContent = value;
  }
  function feedback(node: HTMLElement, value: string) {
    setText(node, value);
    node.hidden = !value;
  }
  function synchronized() {
    return !!catalog && input.value.trim() === catalog.url;
  }
  function preparedSelection() {
    return (
      synchronized() &&
      prepared?.url === catalog?.url &&
      prepared?.sha === selected?.sha &&
      !!prepared
    );
  }
  function remember() {
    if (!catalog) return;
    try {
      localStorage.setItem(
        storageKey,
        JSON.stringify({ url: catalog.url, ref: selectedRef, selected }),
      );
    } catch {
      // Settings may be unavailable in the browser preview.
    }
  }

  function paintRun() {
    const physical = source.kind === "robot";
    el(".robocup-deploy").hidden = !physical;
    el(".robocup-open-robot").hidden = !physical;
    const name =
      source.kind === "robot"
        ? source.label
        : source.kind === "sim"
          ? target?.playerId || source.playerId
            ? "Симулятор · " +
              simulatorPlayerLabel(target?.playerId ?? source.playerId!)
            : "Симулятор"
          : "Робот или симулятор не подключён";
    setText(el(".robocup-target-name"), name);
    const description = !native
      ? "Действия доступны в настольном приложении PAcmaHS."
      : source.kind === "robot"
        ? "Установка, открытие и запуск на K1 пока недоступны."
        : source.kind === "offline"
          ? "Версии можно подготовить на этом компьютере."
          : !source.session
            ? "Для запуска нужен локальный матч с полем."
            : !target
              ? "Ждём подтверждения выбранного игрока."
              : runtimeAction
                ? runtimeAction === "start"
                  ? "Отправляем запрос запуска…"
                  : "Отправляем запрос остановки…"
                : run
                  ? labels[run.phase] +
                    (run.sha ? " · " + run.sha.slice(0, 8) : "") +
                    (run.message ? ". " + run.message : "")
                  : runIssue || "Проверяем состояние игрока…";
    setText(targetStatus, description);
    start.disabled =
      !native ||
      catalogBusy ||
      !!runtimeAction ||
      !target ||
      !preparedSelection() ||
      !run ||
      run.canStart === false ||
      !["stopped", "failed"].includes(run.phase);
    stop.disabled =
      !native ||
      !!runtimeAction ||
      !target ||
      !run?.runId ||
      !["starting", "running", "failed"].includes(run.phase);
    start.title = start.disabled
      ? !target
        ? description
        : !preparedSelection()
          ? "Сначала подготовь выбранную версию."
          : description
      : "";
    stop.title = stop.disabled ? description : "";
  }

  function paintCatalog() {
    const connected = synchronized();
    setText(
      access,
      !native
        ? "Подключение к GitHub работает в настольном приложении PAcmaHS."
        : connected
          ? "GitHub подключён."
          : "Для приватной репы используется доступ Git на этом компьютере.",
    );
    refresh.disabled = !native || catalogBusy;
    refresh.textContent = connected ? "Обновить версии" : "Получить версии";
    view.setAttribute("aria-busy", String(catalogBusy));
    refsLabel.hidden = !connected || !catalog?.refs.length;
    refs.disabled = !connected || catalogBusy;
    const optionsKey = JSON.stringify(
      catalog?.refs.map(({ name, label, kind }) => [name, label, kind]) ?? [],
    );
    if (optionsKey !== refOptionsKey) {
      refOptionsKey = optionsKey;
      const groups = [
        ["branch", "Ветки"],
        ["tag", "Теги"],
      ] as const;
      refs.replaceChildren(
        ...groups.flatMap(([kind, label]) => {
          const choices =
            catalog?.refs.filter((ref) => ref.kind === kind) ?? [];
          if (!choices.length) return [];
          const group = document.createElement("optgroup");
          group.label = label;
          group.append(
            ...choices.map((ref) => new Option(ref.label, ref.name)),
          );
          return [group];
        }),
      );
    }
    refs.value = selectedRef;
    noTags.hidden =
      !connected || !!catalog?.refs.some((ref) => ref.kind === "tag");

    commits.hidden = !connected || revisions.length === 0;
    const rowsKey = JSON.stringify(revisions);
    if (rowsKey !== commitRowsKey) {
      commitRowsKey = rowsKey;
      commits.replaceChildren(
        ...revisions.map((revision) => {
          const row = document.createElement("button");
          row.type = "button";
          row.dataset.sha = revision.sha;
          row.title = revision.title + "\n" + revision.sha;
          const hash = document.createElement("code");
          hash.textContent = revision.sha.slice(0, 8);
          const title = document.createElement("span");
          title.textContent = revision.title;
          const time = document.createElement("time");
          time.dateTime = revision.date;
          time.textContent = revisionDate(revision.date);
          row.append(hash, title, time);
          row.addEventListener("click", () => {
            if (!synchronized() || catalogBusy) return;
            selected = revision;
            shaInput.hidden = true;
            feedback(progress, "");
            feedback(error, "");
            remember();
            paintCatalog();
          });
          return row;
        }),
      );
    }
    for (const row of commits.querySelectorAll("button")) {
      row.setAttribute(
        "aria-pressed",
        String(row.dataset.sha === selected?.sha),
      );
      row.disabled = !connected || catalogBusy;
    }
    pin.hidden = !connected || !selected;
    const pinned =
      !!selected && !revisions.some((row) => row.sha === selected?.sha);
    const pinLabel = el(".robocup-pin span");
    setText(
      pinLabel,
      selected
        ? "Выбрано " +
            selected.sha.slice(0, 8) +
            (pinned ? " · вне списка" : "")
        : "",
    );
    pinLabel.title = selected?.sha ?? "";
    shaInput.value = selected?.sha ?? "";
    prepare.disabled = !native || !connected || !selected || catalogBusy;
    open.disabled = !native || !preparedSelection() || catalogBusy;
    open.title = open.disabled ? "Сначала подготовь выбранную версию." : "";
    paintRun();
  }

  async function loadHistory(
    url: string,
    refName: string,
    previous?: Revision,
  ) {
    const history = await invoke<Revision[]>("demo_repo_history", {
      url,
      refName,
    });
    if (input.value.trim() !== url) return;
    revisions = history.slice(0, 10);
    selected = previous ?? revisions[0];
    remember();
    feedback(progress, revisions.length ? "" : "В этой ссылке нет коммитов.");
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!native || catalogBusy) return;
    feedback(error, "");
    feedback(progress, "");
    const requestedUrl = input.value.trim();
    if (!gitUrl.test(requestedUrl)) {
      feedback(
        error,
        "Укажи URL репозитория github.com по HTTPS или SSH без токена и пароля.",
      );
      return;
    }
    catalogBusy = true;
    feedback(progress, "Получаем ветки и теги…");
    paintCatalog();
    try {
      const result = await invoke<Catalog>("demo_repo_catalog", {
        url: requestedUrl,
      });
      if (input.value.trim() !== requestedUrl) return;
      const sameRepo = result.url === catalog?.url;
      const useSaved = !catalog && result.url === saved.url;
      const existing = sameRepo
        ? selectedRef
        : useSaved
          ? saved.ref
          : undefined;
      const ref =
        result.refs.find((row) => row.name === existing)?.name ??
        result.defaultRef ??
        result.refs[0]?.name ??
        "";
      const previous = sameRepo
        ? selected
        : useSaved && ref === saved.ref
          ? saved.selected
          : undefined;
      catalog = result;
      input.value = result.url;
      selectedRef = ref;
      revisions = [];
      selected = previous;
      if (ref) {
        feedback(progress, "Получаем историю коммитов…");
        paintCatalog();
        await loadHistory(result.url, ref, previous);
      } else {
        remember();
        feedback(progress, "В репозитории пока нет веток и тегов.");
      }
    } catch (reason) {
      feedback(progress, "");
      feedback(
        error,
        message(reason, "Не удалось получить версии. Проверь доступ к GitHub."),
      );
    } finally {
      catalogBusy = false;
      paintCatalog();
    }
  });

  refs.addEventListener("change", async () => {
    if (!catalog || !synchronized() || catalogBusy) return;
    const url = catalog.url;
    selectedRef = refs.value;
    selected = undefined;
    revisions = [];
    shaInput.hidden = true;
    catalogBusy = true;
    feedback(error, "");
    feedback(progress, "Получаем историю коммитов…");
    paintCatalog();
    try {
      await loadHistory(url, selectedRef);
    } catch (reason) {
      feedback(progress, "");
      feedback(error, message(reason, "Не удалось получить историю коммитов."));
    } finally {
      catalogBusy = false;
      paintCatalog();
    }
  });

  input.addEventListener("input", () => {
    feedback(error, "");
    feedback(progress, "");
    paintCatalog();
  });

  el(".robocup-pin button").addEventListener("click", async () => {
    const sha = selected?.sha;
    if (!sha) return;
    try {
      await navigator.clipboard.writeText(sha);
      if (selected?.sha === sha) feedback(progress, "SHA скопирован.");
    } catch {
      if (selected?.sha !== sha) return;
      shaInput.hidden = false;
      shaInput.focus();
      shaInput.select();
    }
  });

  prepare.addEventListener("click", async () => {
    if (prepare.disabled || !catalog || !selected) return;
    const { url } = catalog;
    const { sha } = selected;
    catalogBusy = true;
    feedback(error, "");
    feedback(progress, "Получаем эту версию и файлы Git LFS…");
    paintCatalog();
    try {
      const result = await invoke<Prepared>("demo_repo_prepare", { url, sha });
      if (result.url !== url || result.sha !== sha)
        throw new Error("Подготовленная версия не совпала с выбранной.");
      prepared = result;
      if (synchronized())
        feedback(progress, "Версия подготовлена · " + sha.slice(0, 8));
    } catch (reason) {
      if (synchronized()) {
        feedback(progress, "");
        feedback(error, message(reason, "Не удалось подготовить версию."));
      }
    } finally {
      catalogBusy = false;
      paintCatalog();
    }
  });

  open.addEventListener("click", async () => {
    if (open.disabled || !prepared) return;
    const { url, sha } = prepared;
    catalogBusy = true;
    feedback(error, "");
    paintCatalog();
    try {
      await invoke("demo_repo_open_vscode", { url, sha });
      if (synchronized()) feedback(progress, "Версия открыта в VS Code.");
    } catch (reason) {
      if (synchronized())
        feedback(error, message(reason, "Не удалось открыть VS Code."));
    } finally {
      catalogBusy = false;
      paintCatalog();
    }
  });

  function scheduleStatus() {
    if (
      timer !== undefined ||
      !native ||
      source.kind !== "sim" ||
      !source.session ||
      !view.isConnected
    )
      return;
    timer = window.setTimeout(() => {
      timer = undefined;
      void readStatus();
    }, 1400);
  }

  async function readStatus() {
    if (
      !!runtimeAction ||
      statusPending ||
      !native ||
      source.kind !== "sim" ||
      !source.session ||
      !view.isConnected ||
      view.closest("#dashboard")?.hasAttribute("hidden")
    ) {
      scheduleStatus();
      return;
    }
    const here = sourceRevision;
    const sessionId = source.session;
    statusPending = true;
    try {
      const next = await getTarget();
      if (here !== sourceRevision || runtimeAction) return;
      if (
        !next ||
        next.sessionId !== sessionId ||
        (source.playerId && source.playerId !== next.playerId) ||
        (source.generation !== undefined &&
          source.generation !== next.generation) ||
        (source.matchEpoch !== undefined &&
          source.matchEpoch !== next.matchEpoch)
      ) {
        target = null;
        run = null;
        return;
      }
      if (JSON.stringify(next) !== JSON.stringify(target)) {
        target = next;
        run = null;
        paintRun();
      }
      const result = await invoke<Run>("demo_run_status", { target: next });
      if (here === sourceRevision && !runtimeAction) {
        run = result;
        runIssue = "";
      }
    } catch (reason) {
      if (here === sourceRevision && !runtimeAction) {
        runIssue = message(reason, "Запуск RoboCup в этом стенде недоступен.");
        run = null;
      }
    } finally {
      statusPending = false;
      paintRun();
      scheduleStatus();
    }
  }

  async function operate(action: "start" | "stop") {
    if ((action === "start" ? start : stop).disabled || !target) return;
    const key = sourceRevision;
    const args =
      action === "start"
        ? { url: prepared?.url, sha: prepared?.sha, target }
        : { target, runId: run?.runId };
    runtimeAction = action;
    feedback(runError, "");
    paintRun();
    try {
      const result = await invoke<Run>("demo_run_" + action, args);
      if (key === sourceRevision) {
        run = result;
        runIssue = "";
      }
    } catch (reason) {
      if (key === sourceRevision)
        feedback(
          runError,
          message(reason, "Состояние процесса не подтверждено."),
        );
    } finally {
      runtimeAction = undefined;
      paintRun();
      void readStatus();
    }
  }

  start.addEventListener("click", () => void operate("start"));
  stop.addEventListener("click", () => void operate("stop"));
  paintCatalog();
  return {
    view,
    setSource(next: Source) {
      const nextKey = JSON.stringify(next);
      if (sourceKey !== nextKey) {
        source = next;
        sourceKey = nextKey;
        ++sourceRevision;
        target = null;
        run = null;
        runIssue = "";
        feedback(runError, "");
        if (timer !== undefined) window.clearTimeout(timer);
        timer = undefined;
        paintRun();
      }
      scheduleStatus();
    },
  };
}
