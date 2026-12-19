import { icon } from "./icons";
import { behaviorMapPage } from "../behavior-map";
import { dualSenseIndicator } from "../dualsense";
import { appearanceMarkup } from "./appearance";
import k1HeadIcon from "./assets/booster-k1-head.svg";

export const shellMarkup = `
  <div class="shell">
    <main>
      <header class="console-bar">
        <div class="source-bar">
          <button type="button" id="source-toggle" popovertarget="connection" aria-label="Источник">${icon("source")}Источник ${icon("down")}</button>
          <aside id="connection" class="sidebar k1-sidebar" popover aria-label="Источники данных">
            <button id="k1-simulator" type="button" aria-haspopup="dialog" aria-controls="simulator-dialog" hidden>${icon("simulator")}Симулятор K1</button>
            <button id="demo" type="button" aria-pressed="false">${icon("demo")}Открыть демо</button>
            <div class="source-section">
              <strong>Роботы K1</strong>
              <button class="robot" id="robot" type="button" aria-haspopup="dialog" aria-controls="k1-new-dialog" aria-label="Новый робот" title="Добавить робота или изменить список"><img class="robot-icon" src="${k1HeadIcon}" width="18" height="18" alt="" />Новый робот</button>
            </div>
            <p id="k1-profile-message" role="status"></p>
            <div id="k1-robots" class="k1-robots" role="group" aria-label="Сохранённые роботы"></div>
            <form id="k1-profile-form" hidden>
              <select id="k1-profile" aria-label="Выбранный робот" hidden></select>
              <button type="submit" class="primary">Подключиться</button>
              <button type="button" id="k1-ssh-connect" hidden>Подключиться по SSH</button>
            </form>
          </aside>
          <button id="state" type="button" popovertarget="session-details">Нет подключения</button>
          <section id="session-details" popover aria-label="Состояние источника"></section>
          <button id="k1-stop" type="button" hidden>Отключиться</button>
          <button id="simulator-stop" type="button" hidden>Выключить</button>
        </div>
        <nav class="tabs" aria-label="Рабочая область">
          <button data-page="dashboard">${icon("dashboard")}Booster K1</button>
          <button data-page="behavior-map">${icon("behavior")}Карта поведения</button>
          <button type="button" id="appearance-open" aria-label="Оформление" title="Оформление">${icon("appearance")}</button>
        </nav>
      </header>
      <section id="dashboard">
        <header class="toolbar">
          <label data-web-layout-menu>Раскладка <select id="layouts" aria-label="Выбрать раскладку"></select></label>
          <button id="repair-storage" hidden>Восстановить сохранение…</button>
          <button id="reload-workspace" hidden>Открыть сохранённое…</button>
          <button data-web-layout-menu id="save">Сохранить как…</button>
          <button data-web-layout-menu id="update" hidden>Обновить</button>
          <button data-web-layout-menu id="delete" hidden>Удалить раскладку</button>
          <select data-web-layout-menu id="add" aria-label="Добавить панель"></select>
          <span class="space"></span>
          <details class="backup" id="backup"><summary>${icon("backup")}Резервная копия</summary><div><button data-web-layout-menu id="export">Экспорт JSON</button><button data-web-layout-menu id="import">Импорт JSON</button><select id="raw-copies" aria-label="Исходный файл раскладок" hidden></select><button id="export-raw" hidden>Скачать исходник</button></div></details>
          <input type="file" id="file" accept=".json,application/json" hidden />
        </header>
        <div class="canvas" id="canvas"><div id="dock"></div></div>
      </section>

      ${behaviorMapPage}
    </main>
  </div>
  <footer><span id="notice" role="status"></span><span class="input-state">Джойстики · команды отключены</span>${dualSenseIndicator}</footer>
  ${appearanceMarkup}
  <dialog id="simulator-dialog" aria-labelledby="simulator-title">
    <form method="dialog">
      <h2 id="simulator-title">${icon("simulator")}Симулятор K1</h2>
      <p id="simulator-intro">Локальный стенд работает до выхода из PAcmaHS.</p>
      <p id="simulator-build" hidden>Docker загрузит ориентировочно 200–300 МБ и соберёт образ. Нужен интернет. С кэшем объём загрузки меньше.</p>
      <p id="simulator-busy" hidden>Чтобы начать локальный матч, отключи текущий источник.</p>
      <p id="simulator-demo" hidden>Для настройки матча нужно выйти из демо. Симулятор останется выключенным.</p>
      <div id="simulator-match">
        <div class="sim-model-heading">
          <span id="sim-model-label">Модель</span>
          <span class="sim-model-help">
            <button type="button" aria-label="Чем отличаются модели" aria-describedby="sim-model-tip">?</button>
            <span id="sim-model-tip" role="tooltip"><strong>Облегчённая:</strong> встроенный контроллер знает положение мяча; подходит для 1×1 и 3×3. <strong>Реальная:</strong> vision, brain и GameController со снимка K1. Мяч ищется по виртуальной камере, а походка и физика остаются в MuJoCo. Сейчас один робот, нужен локальный образ RoboCup. Ориентир на Mac: +0,6 ядра и +184 МиБ при 5 кадрах/с.</span>
          </span>
        </div>
        <div id="sim-models" role="group" aria-labelledby="sim-model-label">
          <button type="button" id="sim-model-light" aria-pressed="true">Облегчённая</button>
          <button type="button" id="sim-model-snapshot" aria-pressed="false">Реальная · код K1</button>
        </div>
        <p id="sim-model-note" hidden>Один робот. Камера и телеметрия доступны; поле и 3D пока только в облегчённой модели.</p>
        <div id="sim-light-match">
        <p id="sim-format-label">Формат</p>
        <div id="sim-formats" role="group" aria-labelledby="sim-format-label"></div>
        <p><span id="sim-workers-label">Роботы с контроллером</span><span id="sim-lineup" aria-hidden="true"></span><output id="sim-worker-count" aria-label="Количество роботов с контроллером"></output></p>
        <div id="sim-workers" role="group" aria-labelledby="sim-workers-label"></div>
        <small>Остальные роботы удерживают позу.</small>
        </div>
      </div>
      <div>
        <button id="simulator-cancel" value="cancel">Отмена</button>
        <button id="simulator-configure" value="configure" class="primary" hidden>Выйти из демо и настроить симулятор</button>
        <button id="simulator-start" value="start" class="primary" autofocus>Запустить матч</button>
        <button id="simulator-prepare" value="prepare" class="primary" hidden>Запустить после подготовки</button>
      </div>
      <section>
        <p><code>127.0.0.1:8765</code><br>Только чтение телеметрии</p>
        <button id="simulator-connect" value="connect">Подключить внешний стенд</button>
      </section>
    </form>
  </dialog>
  <dialog id="simulator-download-dialog" aria-labelledby="simulator-download-title">
    <h2 id="simulator-download-title">Подготовка симулятора K1</h2>
    <p id="simulator-download-overall-label">Общий прогресс · оценка</p>
    <div class="simulator-overall-row">
      <progress id="simulator-download-overall" max="100" value="0" aria-labelledby="simulator-download-overall-label"></progress>
      <span id="simulator-download-percent" aria-hidden="true">0%</span>
    </div>
    <p id="simulator-download-overall-detail"></p>
    <p id="simulator-download-stage" role="status"></p>
    <progress id="simulator-download-progress" aria-labelledby="simulator-download-stage"></progress>
    <p id="simulator-download-detail"></p>
    <form method="dialog">
      <div><button id="simulator-download-cancel" value="cancel">Отменить запуск</button></div>
    </form>
  </dialog>
  <dialog id="k1-new-dialog" aria-labelledby="k1-new-title">
    <h2 id="k1-new-title">Роботы K1</h2>
    <div class="k1-manage-tabs" aria-label="Управление списком">
      <button type="button" id="k1-tab-new" aria-pressed="true">Новый робот</button>
      <button type="button" id="k1-tab-saved" aria-pressed="false">Сохранённые</button>
    </div>
    <form id="k1-new-form">
      <label>Имя <input id="k1-new-name" value="Booster K1" maxlength="80" required></label>
      <label>IP-адрес <input id="k1-new-address" placeholder="Например, 192.168.1.20" maxlength="15" inputmode="decimal" autocomplete="off" required></label>
      <p>Робот и компьютер должны быть в одной локальной сети.</p>
      <p id="k1-new-error" role="status"></p>
      <div><button id="k1-new-cancel" type="button">Отмена</button><button id="k1-new-submit" class="primary" type="submit">Добавить и подключить</button></div>
    </form>
    <form id="k1-saved-form" hidden>
      <label>Робот <select id="k1-saved-profile"></select></label>
      <label>Имя <input id="k1-saved-name" maxlength="80" required></label>
      <p id="k1-saved-status" role="status"></p>
      <div id="k1-delete-warning" hidden>
        <p>Удалить робота из списка PAcmaHS? На самом роботе ничего не изменится.</p>
        <button type="button" id="k1-delete-no">Не удалять</button>
        <button type="button" id="k1-delete-yes">Удалить из списка</button>
      </div>
      <div><button type="button" id="k1-saved-close">Закрыть</button><button type="button" id="k1-saved-delete">Удалить…</button><button type="submit" class="primary" id="k1-saved-save">Сохранить имя</button></div>
    </form>
  </dialog>
  <dialog id="k1-ssh-dialog" aria-labelledby="k1-ssh-title">
    <form id="k1-ssh-form">
      <h2 id="k1-ssh-title">Подключение по SSH</h2>
      <p id="k1-ssh-target"></p>
      <label>Имя пользователя <input id="k1-ssh-user" value="booster" autocomplete="username" maxlength="32" required></label>
      <label>Пароль <input id="k1-ssh-password" type="password" maxlength="256" autocomplete="off" required></label>
      <p id="k1-ssh-working" role="status" hidden><span class="k1-spinner" aria-hidden="true"></span> Подключаюсь к K1…</p>
      <p id="k1-ssh-error" role="alert"></p>
      <div><button id="k1-ssh-cancel" type="button">Отмена</button><button id="k1-ssh-submit" class="primary" type="submit">Подключиться</button></div>
    </form>
  </dialog>
  <dialog id="confirm-dialog" aria-labelledby="confirm-label"><form method="dialog"><p id="confirm-label"></p><div><button value="cancel" autofocus>Отмена</button><button value="accept" class="primary">Подтвердить</button></div></form></dialog>
  <dialog id="import-dialog" aria-labelledby="import-title"><form method="dialog"><h2 id="import-title">Импорт раскладок</h2><p>Выбери ранее сохранённый JSON.</p><div><button value="cancel">Отмена</button><button type="button" class="primary" id="choose-import">Выбрать файл…</button></div></form></dialog>
  <dialog id="save-dialog"><form><h2>Сохранить раскладку</h2><label>Название<input id="name" maxlength="60" required autocomplete="off"></label><p id="save-error" role="status"></p><div><button type="button" id="cancel">Отмена</button><button class="primary">Сохранить</button></div></form></dialog>
`;
