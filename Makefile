.DEFAULT_GOAL := help
SHELL := /bin/sh

.PHONY: help doctor deps dev format format-check check build run bundle install graph graph-update

help:
	@printf '%s\n' 'Команды PAcmaHS (make <цель>)' '' \
	  'Подготовка' \
	  '  help          Показать список команд и их результаты' \
	  '  doctor        Проверить инструменты и подсказать, чего не хватает' \
	  '  deps          Установить зависимости из package-lock.json в node_modules/' \
	  '' 'Разработка' \
	  '  dev           Открыть окно PAcmaHS в режиме разработки' \
	  '  format        Отформатировать файлы проекта через Prettier и rustfmt' \
	  '  format-check  Проверить форматирование файлов' \
	  '  check         Проверить типы TypeScript и компиляцию Rust' \
	  '  graph         Построить локальную карту кода Graphify' \
	  '  graph-update  Обновить локальную карту, если она нужна в этой ветке' \
	  '' 'Сборка и установка' \
	  '  build         Собрать бинарник в src-tauri/target/release/' \
	  '  run           Открыть окно из готового бинарника без Vite' \
	  '  bundle        Собрать установщик Inno Setup, .deb или .dmg для текущей ОС' \
	  '  install       Открыть готовый установщик или показать команду установки' \
	  '' 'Windows: GNU Make в оболочке MSYS2 MSYS. Настройка и команды без Make — docs/development.md.'

doctor dev run bundle install:
	@bash scripts/desktop.sh $@

deps:
	@npm ci

format:
	@npm run format

format-check:
	@npm run format:check

check:
	@npm run check

build:
	@npm run build


graph:
	@graphify extract . --code-only --max-workers 4
	@graphify cluster-only . --no-label

graph-update:
	@if test -s graphify-out/graph.json; then graphify update .; else $(MAKE) graph; fi
