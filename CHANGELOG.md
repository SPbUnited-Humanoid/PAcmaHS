# История изменений PAcmaHS

## В разработке

### English

**Platform limitations:** In-app updating requires signed release assets. End-to-end upgrades and system notifications have not yet been verified on all three platforms. Ubuntu's system-wide Debian package may require system authorization.

- PAcmaHS checks for stable releases and offers an in-app update. The download card shows the transferred volume and speed.
- The release workflow can package signed updates for Windows x64, Ubuntu x64, and macOS arm64 once signing is configured.

- Added preview installers: an Inno Setup wizard for Windows and a drag-to-Applications DMG for Apple Silicon. They include the K1 telemetry helper. The Windows preview downloads WebView2 only if it is missing, and CI checks layout preservation when migrating from NSIS. Official installers and in-app updates are unchanged.

### Русский

**Ограничения по платформам:** Для обновления из приложения нужны подписанные пакеты. Полный переход между версиями и системные уведомления ещё не проверены на всех трёх платформах. Для системного пакета Ubuntu может потребоваться подтверждение прав.

- PAcmaHS проверяет стабильные релизы и предлагает обновление из приложения. Карточка загрузки показывает объём и скорость.
- После настройки подписи релизный процесс может собирать подписанные обновления для Windows x64, Ubuntu x64 и macOS arm64.
- Добавлены тестовые установщики: мастер Inno Setup для Windows и DMG с переносом в «Программы» для Apple Silicon. В оба входит помощник телеметрии K1. Установщик Windows скачивает WebView2 только при его отсутствии. CI проверяет сохранение раскладок при переходе с NSIS. Официальные установщики и обновление из приложения не изменились.

## 0.2.0

**Предварительный выпуск. Ограничения на Windows x64, Ubuntu x64 и macOS arm64:** живые камера и телеметрия Booster K1, подключение к роботу и отправка команд пока недоступны. DualSense меняет значения ввода в приложении, но не управляет роботом. Установщики не подписаны.

Изменения с [v0.1.0](https://github.com/SPbUnited-Humanoid/PAcmaHS/releases/tag/v0.1.0):

- Панель «Карта моторов K1»: 22 привода на официальной модели, числовые температуры в компактном режиме и настраиваемые пороги предупреждений.
- Раскладки перенесены в нативное меню приложения. При перетаскивании копия панели следует за курсором, место вставки подсвечивается отдельно, текст под указателем не выделяется.
- Поддержан ввод DualSense: левый стик задаёт ходьбу, правый управляет положением головы, разность R2 и L2 задаёт поворот. Ввод работает и при скрытых панелях; видимые экранные джойстики его отражают.
- Экранные джойстики плавно возвращаются к нулю при повторных жестах; отрицательная THETA не ломает раскладку.

## 0.1.0

**Первый предварительный выпуск PAcmaHS.** На Windows x64, Ubuntu x64 и macOS arm64 доступен демонстрационный режим. Подключение к физическому Booster K1, живые камера и телеметрия, а также отправка команд роботу в этот выпуск не входят. Установщики не подписаны.

- Рабочая область Booster K1 с панелями статуса, камеры, управления и графиками. Панели можно перемещать, закрывать и добавлять; на узком окне раскладка перестраивается.
- Именованные раскладки, отдельные размеры для компактного окна и резервные копии JSON. Нечитаемые данные не затираются автоматически.
- На демо-графиках можно посмотреть значения под курсором; экранные джойстики удерживают положение или возвращаются в ноль без отправки команд.
- Отдельная сборка и проверка запуска установщика на каждой ОС. Готовые проверенные пакеты доступны в артефактах GitHub Actions.
