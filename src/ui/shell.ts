import { behaviorMapPage } from "../behavior-map";
import { dualSenseIndicator } from "../dualsense";
import { appearanceMarkup } from "./appearance";

export const shellMarkup = `
  <div class="shell">
    <aside class="sidebar"><span class="side-label">ROBOTS</span><button class="robot" id="robot">◈ <span>Booster K1<small>Телеметрия</small></span></button><span class="side-label">РАБОЧАЯ ОБЛАСТЬ</span></aside>
    <main>
      <nav class="tabs" aria-label="Рабочая область"><button data-page="dashboard">Booster K1</button><button data-page="connection">Подключение</button><button data-page="behavior-map">Карта поведения</button><button type="button" id="appearance-open" aria-label="Оформление" title="Оформление">Оформление</button></nav>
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
      <section id="connection" hidden><div class="connect-card"><p class="side-label">BOOSTER K1</p><h1>Источник телеметрии</h1><p>Только чтение. Команды на робота не отправляются.</p><p id="k1-profile-message" role="status"></p><form id="k1-profile-form" hidden><label>Робот <select id="k1-profile" required></select></label> <button type="submit" class="primary">Подключиться</button></form><div class="k1-source-actions">
          <button id="k1-stop" type="button" hidden>Отключиться</button>
          <button id="k1-simulator" type="button" aria-haspopup="dialog" aria-controls="simulator-dialog" hidden>Симулятор</button>
          <button id="preview" type="button">Открыть демо</button>
        </div></div></section>
      ${behaviorMapPage}
    </main>
  </div>
  <footer><span class="led"></span><span id="state">Нет подключения</span><span id="notice" role="status"></span>${dualSenseIndicator}</footer>
  ${appearanceMarkup}
  <dialog id="simulator-dialog" aria-labelledby="simulator-title">
    <form method="dialog">
      <h2 id="simulator-title">Симулятор K1</h2>
      <p>Запусти стенд в корне проекта: <code>make sim-camera</code> или <code>make sim</code> без видео.</p>
      <p>Локальный источник · <code>127.0.0.1:8765</code><br>Только чтение телеметрии.</p>
      <div>
        <button value="cancel">Отмена</button>
        <button id="simulator-connect" value="connect" class="primary" autofocus>Подключиться</button>
      </div>
    </form>
  </dialog>
  <dialog id="confirm-dialog" aria-labelledby="confirm-label"><form method="dialog"><p id="confirm-label"></p><div><button value="cancel" autofocus>Отмена</button><button value="accept" class="primary">Подтвердить</button></div></form></dialog>
  <dialog id="import-dialog" aria-labelledby="import-title"><form method="dialog"><h2 id="import-title">Импорт раскладок</h2><p>Выбери ранее сохранённый JSON.</p><div><button value="cancel">Отмена</button><button type="button" class="primary" id="choose-import">Выбрать файл…</button></div></form></dialog>
  <dialog id="save-dialog"><form><h2>Сохранить раскладку</h2><label>Название<input id="name" maxlength="60" required autocomplete="off"></label><p id="save-error" role="status"></p><div><button type="button" id="cancel">Отмена</button><button class="primary">Сохранить</button></div></form></dialog>
`;
