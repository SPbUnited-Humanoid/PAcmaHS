# PAcmaHS

## Точки входа

- [index.html](index.html) загружает [src/main.ts](src/main.ts), точку входа интерфейса. Настройки Vite находятся в [vite.config.ts](vite.config.ts).
- Нативное приложение стартует из [src-tauri/src/main.rs](src-tauri/src/main.rs). Окно и команды запуска фронтенда заданы в [src-tauri/tauri.conf.json](src-tauri/tauri.conf.json).

## Проверки

Из корня проекта выполните `npm run format:check` и `npm run check`. Вторая команда проверяет TypeScript и выполняет `cargo check --locked`.

`npm run dev` открывает окно через сервер Vite. Для проверки сборки завершите dev-запуск, выполните `npm run build` и откройте полученный исполняемый файл напрямую. Проверка установленной сборки требует запуска приложения из места установки. Текущая конфигурация собирает отдельный исполняемый файл. [Порядок проверки на целевых ОС](.agents/skills/pacmshs-desktop-release/SKILL.md)
