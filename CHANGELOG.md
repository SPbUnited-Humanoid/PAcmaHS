# История изменений PAcmaHS

## В разработке

## 0.2.1

**Platform limitations.** On Windows x64, Ubuntu x64 and macOS arm64, connecting to a physical Booster K1, receiving live camera and telemetry data, and sending commands to the robot remain unavailable. DualSense input changes control values in the app.

Changes since [v0.2.0](https://github.com/SPbUnited-Humanoid/PAcmaHS/releases/tag/v0.2.0).

- On Windows, the Inno Setup wizard installs PAcmaHS for the current user and includes WebView2 for offline installation. It migrates previous NSIS installations while preserving the application profile and saved layouts.
- On Apple Silicon Macs, the DMG opens a Finder window with an arrow from PAcmaHS to Applications.
- The Windows and macOS installers include the native K1 telemetry helper for future testing on the robot.

### Русский

**Ограничения по платформам.** На Windows x64, Ubuntu x64 и macOS arm64 подключение к физическому Booster K1, живые камера и телеметрия и отправка команд роботу пока недоступны. DualSense меняет значения ввода в приложении.

Изменения с [v0.2.0](https://github.com/SPbUnited-Humanoid/PAcmaHS/releases/tag/v0.2.0).

- На Windows мастер Inno Setup устанавливает PAcmaHS для текущего пользователя. Если WebView2 отсутствует, мастер устанавливает его из пакета без сети. При обновлении с NSIS сохраняются профиль приложения и раскладки.
- На Mac с Apple Silicon образ открывает окно Finder со стрелкой от PAcmaHS к папке «Программы».
- В пакеты Windows и macOS включён нативный помощник телеметрии K1 для дальнейшей проверки на роботе.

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
