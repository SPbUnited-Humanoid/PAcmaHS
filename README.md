# PAcmaHS

Каркас десктопного приложения для гуманоидного футбола на Tauri 2, TypeScript и Rust.

## Запуск

Из корня проекта выполните `make help`, чтобы увидеть команды и результаты. Для первого запуска проверьте среду, установите зависимости и откройте приложение.

```sh
make doctor
make deps
make dev
```

Откроется пустое окно **PAcmaHS**. Если Make недоступен, выполните `npm ci` и `npm run dev`. [Подготовка среды для Windows, Ubuntu и macOS](docs/development.md)

## Структура

- [src/](src/) содержит фронтенд на TypeScript.
- [src-tauri/](src-tauri/) содержит код на Rust, конфигурацию Tauri и Cargo.lock.
