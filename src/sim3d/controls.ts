import { icon } from "../ui/icons";
import { speeds } from "./session";

const keyHelp = [
  ["Вращать камеру", "ЛКМ на поле"],
  ["Сдвинуть камеру", "ПКМ или средняя кнопка"],
  ["Масштаб", "Колесо"],
  ["Общий вид", "Home"],
  ["Выбрать объект", "ЛКМ по объекту"],
  ["Переместить", "Перетащить объект"],
  ["Сдвиг на 0,1 / 0,5 м", "Стрелки / Shift + стрелки"],
  ["Толкнуть во время игры", "Shift + перетаскивание"],
  ["Отменить жест", "Esc"],
  ["Пауза / продолжить", "Пробел"],
  ["Шаг на паузе", "."],
];

export const markup = `
<header>
  <div class="sim3d-clock">
    <strong data-field="state" role="status">Подключение</strong>
    <time data-field="time" title="Время матча">––:––.––</time>
  </div>
  <div role="group" aria-label="Время симуляции" class="sim3d-transport">
    <button data-action="pause" class="sim3d-primary" title="Пауза или продолжение матча · Пробел" disabled>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2h3v12H3zm7 0h3v12h-3z"/></svg>
      <span>Пауза</span>
    </button>
    <button data-action="step" title="Следующий шаг · 20 мс на паузе" disabled>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2l9 6-9 6zm10 0h2v12h-2z"/></svg>Шаг
    </button>
    <label>Скорость
      <select data-action="speed" aria-label="Скорость симуляции" title="Целевая скорость. При нехватке ресурсов симуляция замедляется, шаги не пропускаются." disabled>
        ${speeds.map((s) => `<option value="${s}" ${s === 1 ? "selected" : ""}>×${String(s).replace(".", ",")}</option>`).join("")}
      </select>
    </label>
  </div>
  <button data-action="restart" title="Вернуть матч к стартовым позициям и обнулить время" disabled>${icon("backup")}Сбросить матч</button>
</header>
<section class="sim3d-stage" aria-label="Сцена 3D">
  <div class="sim3d-tools">
    <div role="group" aria-label="Камера">
      <button data-action="free" aria-pressed="true" title="Свободная камера">Свободная</button>
      <button data-action="top" aria-pressed="false" title="Вид на поле сверху">Сверху</button>
      <button data-action="follow" aria-pressed="false" title="Следить за выбранным объектом">Следить</button>
    </div>
    <button data-action="center" title="Общий вид · Home" aria-label="Общий вид">${icon("head")}</button>
    <div role="group" aria-label="Действие мыши">
      <button data-action="move" aria-pressed="true" disabled>Перенос</button>
      <button data-action="force" aria-pressed="false" title="Потяни и отпусти объект · Shift" disabled>Толчок</button>
    </div>
  </div>
  <div class="sim3d-scene">
    <div class="sim3d-viewport"></div>
    <div class="sim3d-message" role="status" data-field="message">Подключение к матчу…</div>
  </div>
</section>
<aside aria-label="Управление матчем">
  <div class="sim3d-section">
    <div class="sim3d-heading">
      <h2>Состав</h2>
      <button data-action="add" title="Добавить робота" disabled><span aria-hidden="true">+</span> Добавить</button>
    </div>
    <div class="sim3d-roster" role="group" aria-label="Объекты на поле"></div>
  </div>
  <div class="sim3d-section" data-field="inspector" hidden>
    <div class="sim3d-heading">
      <h2 data-field="selected"></h2>
      <button class="sim3d-remove" data-action="remove" aria-label="Удалить робота" title="Удалить выбранного робота" disabled>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 5h14m-10 0V2.5h6V5M5 5l1 12h8l1-12m-6 3v6m2-6v6"/>
        </svg>
      </button>
    </div>
    <div class="sim3d-coords" aria-label="Положение в метрах">
      <span>X <b data-field="x"></b></span><span>Y <b data-field="y"></b></span><span>Z <b data-field="z"></b></span>
    </div>
    <div class="sim3d-player" data-field="player">
      <div class="sim3d-pair">
        <select data-action="mode" aria-label="Режим робота" disabled>
          <option value="active">Рабочий</option><option value="static">Статичный</option>
        </select>
        <button data-action="upright" title="Поставить выбранного робота на ноги" disabled>На ноги</button>
      </div>
      <div class="sim3d-yaw">
        <button data-action="left" aria-label="Повернуть влево на 15 градусов" disabled>↶ 15°</button>
        <span data-field="yaw" title="Курс относительно оси X"></span>
        <button data-action="right" aria-label="Повернуть вправо на 15 градусов" disabled>15° ↷</button>
      </div>
      <div data-field="code" class="sim3d-note"></div>
    </div>
    <div class="sim3d-push" role="group" aria-label="Толчок вдоль оси поля">
      <select data-action="axis" aria-label="Направление толчка">
        ${["+X", "−X", "+Y", "−Y", "+Z", "−Z"].map((axis, i) => `<option value="${i}">${axis}</option>`).join("")}
      </select>
      <label><input data-action="strength" aria-label="Сила толчка, Н" type="number" required step="1" min="1" max="100" value="15"/> Н</label>
      <button data-action="push" title="Короткий толчок вдоль выбранной оси поля" disabled>Толкнуть</button>
    </div>
  </div>
  <div class="sim3d-section">
    <h2>Расстановка</h2>
    <div class="sim3d-pair">
      <select data-action="preset" aria-label="Расстановка" disabled></select>
      <button data-action="apply" disabled>Применить</button>
    </div>
  </div>
</aside>
<footer>
  <div data-field="error" role="alert"></div>
  <span data-field="feedback" role="status"></span>
  <span data-field="hint">ЛКМ · вращение &nbsp; ПКМ · панорама &nbsp; Колесо · масштаб</span>
  <button data-action="help" title="Управление и горячие клавиши">Управление <kbd>?</kbd></button>
</footer>

<dialog data-dialog="help" aria-labelledby="sim3d-help-title">
  <h2 id="sim3d-help-title">Управление сценой</h2>
  <dl>${keyHelp.map(([action, key]) => `<dt>${action}</dt><dd>${key}</dd>`).join("")}</dl>
  <form method="dialog"><button autofocus>Закрыть</button></form>
</dialog>
<dialog data-dialog="confirm" aria-labelledby="sim3d-confirm-title">
  <h2 id="sim3d-confirm-title"></h2><p></p>
  <form method="dialog"><button autofocus value="cancel">Отмена</button><button data-action="confirm" value="accept"></button></form>
</dialog>
<dialog data-dialog="add" aria-labelledby="sim3d-add-title">
  <h2 id="sim3d-add-title">Добавить робота</h2>
  <label>Команда<select data-action="team"><option value="blue">Синие</option><option value="red">Красные</option></select></label>
  <label>Режим<select data-action="initial"><option value="static">Статичный</option><option value="active">Рабочий</option></select></label>
  <form method="dialog"><button value="cancel">Отмена</button><button data-action="create" class="sim3d-primary" value="accept">Добавить</button></form>
</dialog>`;
