# PAcmaHS

Технический каркас десктопного проекта для гуманоидного футбола. Tauri 2 открывает окно на Rust, а Vite собирает его пустую страницу на TypeScript.

## Запуск

Подготовьте [среду разработки](#требования) для своей ОС. Из корня проекта установите зависимости и запустите приложение.

```sh
npm ci
npm run dev
```

Должно открыться одно пустое окно с заголовком **PAcmaHS**. Чтобы завершить запуск, закройте окно или нажмите Ctrl+C в терминале.

## Требования

На всех трёх ОС нужны Node.js 24 LTS с npm и Rust 1.92 или новее через [rustup](https://rustup.rs/). В стандартный профиль rustup входит rustfmt. Если вы выбрали минимальный профиль, добавьте его командой `rustup component add rustfmt`.

### Windows

Установите Microsoft C++ Build Tools с рабочей нагрузкой **Desktop development with C++** (MSVC и Windows SDK). Для Rust выберите набор инструментов MSVC. Для окна нужен Microsoft Edge WebView2 Runtime. Если его нет, установите Evergreen Runtime. [Инструкция Tauri для Windows](https://v2.tauri.app/start/prerequisites/#windows)

### Ubuntu

На Ubuntu 24.04 LTS установите WebKitGTK 4.1 и системные зависимости Tauri. [Инструкция Tauri для Linux](https://v2.tauri.app/start/prerequisites/#linux)

```sh
sudo apt update
sudo apt install build-essential pkg-config curl wget file libssl-dev libxdo-dev libdbus-1-dev \
  libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
```

### macOS

Установите инструменты командной строки Xcode командой `xcode-select --install`. Если уже установлен полный Xcode, откройте его один раз, чтобы завершить настройку. [Инструкция Tauri для macOS](https://v2.tauri.app/start/prerequisites/#macos)

## Команды

Запускайте команды из корня проекта.

| Команда                | Действие                                                |
| ---------------------- | ------------------------------------------------------- |
| `npm run dev`          | Открыть окно в режиме разработки                        |
| `npm run format`       | Отформатировать файлы проекта через Prettier и rustfmt  |
| `npm run format:check` | Проверить форматирование                                |
| `npm run typecheck`    | Проверить типы TypeScript                               |
| `npm run check`        | Проверить типы TypeScript и выполнить `cargo check`     |
| `npm run build`        | Собрать исполняемый файл для текущей ОС без установщика |

После сборки исполняемый файл `pacmahs` (`pacmahs.exe` на Windows) появится в `src-tauri/target/release/`. Версии зависимостей зафиксированы в `package-lock.json` и `src-tauri/Cargo.lock`.
