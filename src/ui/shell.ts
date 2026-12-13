import { behaviorMapPage } from "../behavior-map";
import { dualSenseIndicator } from "../dualsense";
import { appearanceMarkup } from "./appearance";
import k1HeadIcon from "./assets/booster-k1-head.svg";

export const shellMarkup = `
  <div class="shell">
    <aside class="sidebar">
      <span class="side-label">ROBOTS</span>
      <button class="robot" id="robot" type="button" aria-haspopup="dialog" aria-controls="k1-new-dialog" aria-label="Новый робот" title="Новый робот"><img class="robot-icon" src="${k1HeadIcon}" width="18" height="18" alt="" /><span>Booster K1<small>+ Новый робот</small></span></button>
      <div id="connection" class="k1-sidebar" aria-label="Подключение K1">
        <p id="k1-profile-message" role="status"></p>
        <div id="k1-robots" class="k1-robots" role="group" aria-label="Сохранённые роботы"></div>
        <form id="k1-profile-form" hidden>
          <select id="k1-profile" aria-label="Выбранный робот" hidden></select>
          <button type="submit" class="primary">Подключиться</button>
          <button type="button" id="k1-ssh-connect" hidden>Подключиться по SSH</button>
        </form>
        <button id="k1-stop" type="button" hidden>Отключиться</button>
        <button id="k1-simulator" type="button" aria-haspopup="dialog" aria-controls="simulator-dialog" hidden>Симулятор</button>
        <button id="simulator-stop" type="button" hidden>Выключить</button>
        <button id="preview" type="button">Открыть демо</button>
      </div>

    </aside>
    <main>
      <nav class="tabs" aria-label="Рабочая область"><button data-page="dashboard">Booster K1</button><button data-page="behavior-map">Карта поведения</button><button type="button" id="appearance-open" aria-label="Оформление" title="Оформление">Оформление</button></nav>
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
          <button data-web-layout-menu id="demo" aria-pressed="false">Демо</button>
          <details class="backup" id="backup"><summary>Резервная копия</summary><div><button data-web-layout-menu id="export">Экспорт JSON</button><button data-web-layout-menu id="import">Импорт JSON</button><select id="raw-copies" aria-label="Исходный файл раскладок" hidden></select><button id="export-raw" hidden>Скачать исходник</button></div></details>
          <input type="file" id="file" accept=".json,application/json" hidden />
        </header>
        <div class="canvas" id="canvas"><div id="dock"></div></div>
      </section>

      ${behaviorMapPage}
    </main>
  </div>
  <footer><span class="led"></span><span id="state">Нет подключения</span><span id="notice" role="status"></span>${dualSenseIndicator}</footer>
  ${appearanceMarkup}
  <dialog id="simulator-dialog" aria-labelledby="simulator-title">
    <form method="dialog">
      <h2 id="simulator-title">Симулятор K1</h2>
      <p id="simulator-intro">Локальный стенд с камерой и полем. При выходе из PAcmaHS он остановится.</p>
      <p id="simulator-build" hidden>Первая загрузка без кэша Docker: ориентировочно 200–300 МБ. Нужен интернет. При наличии кэша объём будет меньше. После загрузки Docker соберёт образ.</p>
      <p id="simulator-busy" hidden>Сначала отключи текущий источник, чтобы запустить новый стенд.</p>
      <div id="simulator-match">
        <p id="sim-format-label">Формат</p>
        <div id="sim-formats" role="group" aria-labelledby="sim-format-label"></div>
        <p><span id="sim-workers-label">Рабочие роботы</span><output id="sim-worker-count" aria-label="Количество рабочих роботов"></output></p>
        <div id="sim-workers" role="group" aria-labelledby="sim-workers-label"></div>
        <small>Рабочий робот запускает встроенный контроллер симулятора. Статичный только удерживает позу.</small>
      </div>
      <div>
        <button id="simulator-cancel" value="cancel">Отмена</button>
        <button id="simulator-start" value="start" class="primary" autofocus>Запустить</button>
        <button id="simulator-prepare" value="prepare" class="primary" hidden>Подготовить и запустить</button>
      </div>
      <section>
        <p>Стенд уже работает на <code>127.0.0.1:8765</code>? Можно подключиться только для чтения телеметрии.</p>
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
