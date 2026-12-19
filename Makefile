.DEFAULT_GOAL := help
SHELL := /bin/sh
export PACMAHS_BRAIN_IMAGE ?= pacmahs-k1:brain
export PACMAHS_VISION_IMAGE ?= pacmahs-k1:vision
export PACMAHS_SIM_IMAGE ?= pacmahs-k1:sim

.PHONY: help doctor deps dev dev-ui format format-check check test-unit test-rust test-ui build run bundle install graph graph-update

help:
	@printf '%s\n' 'Команды PAcmaHS (make <цель>)' '' \
	  'Подготовка' \
	  '  help          Показать список команд и их результаты' \
	  '  doctor        Проверить инструменты и подсказать, чего не хватает' \
	  '  deps          Установить зависимости из package-lock.json в node_modules/' \
	  '' 'Разработка' \
	  '  dev           Открыть окно PAcmaHS на порту 1420 (один сеанс)' \
	  '  dev-ui        Открыть Vite на свободном порту без Tauri (URL в терминале)' \
	  '  format        Отформатировать файлы проекта через Prettier и rustfmt' \
	  '  format-check  Проверить форматирование файлов' \
	  '  check         Проверить типы TypeScript и компиляцию Rust' \
	  '  test-unit     Запустить модульные тесты Node.js' \
	  '  test-rust     Запустить тесты Rust' \
	  '  test-ui       Проверить интерфейс в Playwright (Chromium или PACMAHS_BROWSER=webkit)' \
	  '  graph         Построить локальную карту кода Graphify' \
	  '  graph-update  Обновить локальную карту, если она нужна в этой ветке' \
	  '' 'Симулятор Booster K1 (Linux-контейнеры Docker)' \
	  '  sim-build     Собрать изолированный NUSim с MuJoCo' \
	  '  sim-smoke     Сравнить физику с камерой и без неё, проверить JPEG' \
	  '  sim           Запустить локальную телеметрию K1 без рендера' \
	  '  sim-camera    Запустить локальную телеметрию и видео K1' \
	  '  sim-test      Проверить WebSocket и штатный читатель с NUSim' \
	  '  sim-panels    Проверить модули в Playwright на данных читателя' \
	  '  sim-scenario  Повторять появление и потерю мяча с камерой' \
	  '  sim-measure   Измерить частоты локальных потоков за 10 с модели' \
	  '  sim-brain     Проверить решения RoboCup Demo и остановку игры' \
	  '  sim-vision    Передать 40 кадров NUSim через vision в brain' \
	  '  sim-movement  Проверить ходьбу, поворот, остановку и обрыв Move' \
	  '  sim-odometry  Измерить ошибки одометрии в шести фазах' \
	  '  sim-loop      Проверить цикл камера → brain → походка → MuJoCo' \
	  '  sim-match     Показать тот же сценарий в PAcmaHS через локальный мост' \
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

dev-ui:
	@npm run dev:ui

format:
	@npm run format

format-check:
	@npm run format:check

check:
	@npm run check

test-unit:
	@npm run test:unit

test-rust:
	@npm run test:rust

test-ui:
	@npm run test:ui

build:
	@npm run build

.PHONY: sim-build sim-smoke sim sim-camera sim-test sim-panels sim-scenario sim-measure sim-brain sim-vision sim-vision-build sim-movement sim-loop sim-match sim-odometry
sim-build:
	docker build -t "$(PACMAHS_SIM_IMAGE)" sim/k1

sim-smoke: sim-build
	docker run --rm --network none --read-only --cap-drop ALL --entrypoint python "$(PACMAHS_SIM_IMAGE)" smoke.py

sim: sim-build
	node sim/k1/run.mjs

sim-camera: sim-build
	node sim/k1/run.mjs --camera

sim-test: sim-build
	npm run test:sim

sim-panels: sim-build
	node --test tests/k1-simulator.panels.mjs

sim-scenario: sim-build
	node sim/k1/run.mjs --camera --scenario

sim-measure: sim-build
	node sim/k1/run.mjs --measure

sim-brain:
	docker build --target fixtures -t "$(PACMAHS_BRAIN_IMAGE)" sim/k1/brain
	MSYS_NO_PATHCONV=1 docker run --rm --init --network none --read-only --cap-drop ALL --tmpfs /tmp:rw,size=64m "$(PACMAHS_BRAIN_IMAGE)"

sim-vision-build:
	docker build --target camera -t "$(PACMAHS_VISION_IMAGE)" sim/k1/brain

sim-vision: sim-build sim-vision-build
	docker run --rm --network none --read-only --cap-drop ALL "$(PACMAHS_SIM_IMAGE)" --camera --scenario --smoke | \
	  MSYS_NO_PATHCONV=1 docker run --rm --init -i --network none --read-only --cap-drop ALL --tmpfs /tmp:rw,size=64m "$(PACMAHS_VISION_IMAGE)" --vision

sim-movement: sim-build
	python3 sim/k1/check_movement.py "$(PACMAHS_SIM_IMAGE)"

sim-odometry: sim-build
	python3 sim/k1/check_odometry.py "$(PACMAHS_SIM_IMAGE)"

sim-loop: sim-build sim-vision-build
	python3 sim/k1/loop.py

sim-match: sim-build sim-vision-build
	bash -o pipefail -c 'python3 sim/k1/loop.py --stream | node sim/k1/watch.mjs'

graph:
	@graphify extract . --code-only --max-workers 4
	@graphify cluster-only . --no-label

graph-update:
	@if test -s graphify-out/graph.json; then graphify update .; else $(MAKE) graph; fi

.PHONY: sim-robot-build sim-robot-loop sim-robot-match
PACMAHS_ROBOT_IMAGE ?= pacmahs-k1:robot-snapshot
sim-robot-build:
	@test -n "$(K1_SNAPSHOT)" || { echo "Set K1_SNAPSHOT to the offline Booster K1 snapshot directory." >&2; exit 2; }
	bash sim/k1/brain/build-robot-snapshot.sh "$(K1_SNAPSHOT)" "$(PACMAHS_ROBOT_IMAGE)"

sim-robot-loop: sim-build sim-robot-build
	PACMAHS_VISION_IMAGE="$(PACMAHS_ROBOT_IMAGE)" python3 sim/k1/loop.py

sim-robot-match: sim-build sim-robot-build
	PACMAHS_VISION_IMAGE="$(PACMAHS_ROBOT_IMAGE)" bash -o pipefail -c 'python3 sim/k1/loop.py --play --stream | node sim/k1/watch.mjs'
