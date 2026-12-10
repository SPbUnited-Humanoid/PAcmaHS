# Среда разработки

Откройте терминал в корне проекта и выполните `make help`. Справка показывает, какая команда нужна для разработки, проверки или сборки и что получится на выходе. После подготовки среды выполните `make doctor`. Если Make недоступен, используйте [прямые команды npm](#команды-без-make).

## Требования

На всех трёх ОС нужны Node.js 24 LTS с npm и Rust 1.92 или новее через [rustup](https://rustup.rs/). В стандартный профиль rustup входит rustfmt. Если вы выбрали минимальный профиль, добавьте его командой `rustup component add rustfmt`.

### Windows

Установите Microsoft C++ Build Tools с рабочей нагрузкой **Desktop development with C++** (MSVC и Windows SDK). Для Rust выберите набор инструментов MSVC. Для окна нужен Microsoft Edge WebView2 Runtime. Если его нет, установите Evergreen Runtime. [Инструкция Tauri для Windows](https://v2.tauri.app/start/prerequisites/#windows)

Для Make установите MSYS2 и в оболочке **MSYS2 MSYS** выполните `pacman -S --needed make`. Открывайте проект в этой оболочке. Если она не видит установленные в Windows Node.js и Rust, запустите `msys2_shell.cmd -msys -use-full-path` из каталога MSYS2 или добавьте каталоги с инструментами в `PATH` оболочки. Для сборки NSIS нужны нативные Windows Node.js и Rust MSVC. Команды без Make можно выполнить в PowerShell на Windows. [Пакет GNU Make](https://packages.msys2.org/packages/make) · [Настройка PATH в MSYS2](https://www.msys2.org/wiki/MSYS2-introduction/)

### Ubuntu

На Ubuntu 24.04 LTS установите WebKitGTK 4.1 и системные зависимости Tauri. [Инструкция Tauri для Linux](https://v2.tauri.app/start/prerequisites/#linux)

```sh
sudo apt update
sudo apt install make build-essential pkg-config curl wget file libssl-dev libxdo-dev libdbus-1-dev \
  libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
```

### macOS

Установите инструменты командной строки Xcode командой `xcode-select --install`. В них входит Make. Если уже установлен полный Xcode, откройте его один раз, чтобы завершить настройку. [Инструкция Tauri для macOS](https://v2.tauri.app/start/prerequisites/#macos)

## Запуск и сборка

Выполните `make deps`, чтобы установить зависимости из `package-lock.json`, и `make dev`, чтобы открыть окно в режиме разработки. Перед проверкой автономного запуска закройте dev-сеанс. Выполните `make build`, затем `make run`. Бинарник `pacmahs` (`pacmahs.exe` на Windows) появится в `src-tauri/target/release/`.

## Установщики

Выполните `make bundle` на ОС, для которой нужен пакет. Цель использует конфигурацию Desktop CI и архитектуру текущей оболочки. Если нужная цель Rust ещё не установлена, добавьте её через `rustup target add <target>`. Готовый пакет ищите в `src-tauri/target/<target>/release/bundle/`. [Desktop CI](../.github/workflows/desktop-ci.yml) собирает неподписанные пакеты и сохраняет их как артефакты GitHub Actions.

`make install` берёт самый свежий пакет в этом каталоге. В Windows откроется мастер NSIS. На Ubuntu команда покажет, как передать локальный `.deb` в `dpkg`. На macOS откроется образ. Чтобы установить приложение, перетащите `PAcmaHS.app` из образа в Applications.

Для проверки установки остановите Vite и откройте приложение из места установки. Если ОС блокирует неподписанную сборку, зафиксируйте это при проверке.

## Команды без Make

В корне проекта проверьте `node --version`, `npm --version`, `rustc --version` и `cargo --version`. Системные зависимости перечислены в разделе [«Требования»](#требования).

| Действие                               | Команда                |
| -------------------------------------- | ---------------------- |
| Установить зависимости из lock-файла   | `npm ci`               |
| Открыть окно в режиме разработки       | `npm run dev`          |
| Отформатировать файлы проекта          | `npm run format`       |
| Проверить форматирование               | `npm run format:check` |
| Проверить TypeScript и компиляцию Rust | `npm run check`        |
| Собрать бинарник для текущей ОС        | `npm run build`        |

Для запуска готового бинарника на Ubuntu или macOS выполните `./src-tauri/target/release/pacmahs`. В PowerShell выполните `.\src-tauri\target\release\pacmahs.exe`.

Для сборки установщика используйте команду Desktop CI для своей ОС. Если архитектура отличается, укажите соответствующую цель Rust. Например, на Intel Mac используйте `x86_64-apple-darwin`.

| ОС          | Команда                                                                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows x64 | `npm exec --no -- tauri build --config src-tauri/tauri.bundle.conf.json --target x86_64-pc-windows-msvc --bundles nsis --no-sign --ci -- --locked`  |
| Ubuntu x64  | `npm exec --no -- tauri build --config src-tauri/tauri.bundle.conf.json --target x86_64-unknown-linux-gnu --bundles deb --no-sign --ci -- --locked` |
| macOS arm64 | `npm exec --no -- tauri build --config src-tauri/tauri.bundle.conf.json --target aarch64-apple-darwin --bundles dmg --no-sign --ci -- --locked`     |

Откройте `*-setup.exe` или `.dmg` из каталога сборки. На Ubuntu передайте путь к файлу локального пакета в `sudo dpkg -i -- <путь-к-файлу.deb>`.
