#!/usr/bin/env bash
set -eo pipefail

use_color() {
    [[ -t "$1" && ${TERM-} != dumb && ! ${NO_COLOR+x} ]]
}

message() {
    local label=$1 color=$2
    shift 2
    if use_color 1; then
        printf '\033[%sm%s\033[0m %s\n' "$color" "$label" "$*"
    else
        printf '%s %s\n' "$label" "$*"
    fi
}

fail() {
    message 'Ошибка' 31 "$*" >&2
    exit 1
}

dev() {
    if use_color 1 && use_color 2; then
        exec npm run dev
    fi

    # Tauri forces Cargo colors. Strip terminal escapes from stderr and leave stdout attached.
    unset FORCE_COLOR
    { NO_COLOR=1 npm_config_color=false npm run dev 2>&1 1>&3 |
        LC_ALL=C awk '{ gsub(/\033\[[0-9;]*[mK]/, ""); print; fflush() }' >&2; } 3>&1
}

# Keep the bundle kinds and installer patterns in sync with .github/workflows/desktop-ci.yml.
case $(uname -s) in
    MSYS_NT-*) platform=windows; target_suffix=pc-windows-msvc; bundle_kind=inno; installer_pattern='*-setup.exe' ;;
    Linux)    platform=linux;   target_suffix=unknown-linux-gnu; bundle_kind=deb; installer_pattern='*.deb' ;;
    Darwin)   platform=macos;   target_suffix=apple-darwin; bundle_kind=dmg; installer_pattern='*.dmg' ;;
    *) fail 'Поддерживаются Windows в MSYS2 MSYS, Ubuntu и macOS. См. docs/development.md.' ;;
esac

arch=$(uname -m)
case $arch in
    arm64|aarch64) arch=aarch64 ;;
    x86_64) ;;
    *) fail "Архитектура $arch не поддерживается. См. docs/development.md." ;;
esac

target="$arch-$target_suffix"
target_dir=${CARGO_TARGET_DIR:-target}
if [[ $platform == windows && -n ${CARGO_TARGET_DIR-} ]]; then
    target_dir=$(cygpath -u -- "$target_dir")
fi
case $target_dir in
    /*) ;;
    *) target_dir="src-tauri/$target_dir" ;;
esac
bundle_dir="$target_dir/$target/release/bundle/$bundle_kind"

probe() {
    local hint=$1
    shift
    if ! "$@" >/dev/null 2>&1; then
        message 'Ошибка' 31 "$hint" >&2
        missing=1
    fi
}

has_ubuntu_package() {
    [[ $(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null) == installed ]]
}

has_macos_tools() {
    xcode-select -p && xcrun --find clang && xcrun --sdk macosx --show-sdk-path
}

has_msvc_host() {
    rustc -vV | grep '^host: .*pc-windows-msvc[[:space:]]*$' >/dev/null
}

has_msvc() (
    local scratch
    scratch=$(mktemp -d) || return 1
    trap 'rm -rf -- "$scratch"' EXIT
    # Linking a minimal Rust program also checks that the Windows SDK is usable.
    printf 'fn main() {}\n' | rustc --target "$target" - -o "$scratch/probe.exe"
)

has_webview2() {
    local client='Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' hive
    for hive in HKLM HKCU; do
        if MSYS2_ARG_CONV_EXCL='*' reg.exe query "${hive}\\${client}" /v pv /reg:32 2>/dev/null |
            awk '$1 == "pv" && $2 == "REG_SZ" && $3 ~ /[1-9]/ { present = 1 } END { exit !present }'; then
            return 0
        fi
    done
    return 1
}

doctor() {
    local missing=0 package node_version npm_version rust_version cargo_version rust_min
    local major minor min_major min_minor
    # Match the Node engines in package.json and read the Rust minimum from Cargo.toml.
    rust_min=$(sed -nE 's/^rust-version[[:space:]]*=[[:space:]]*"([0-9]+\.[0-9]+)".*/\1/p' src-tauri/Cargo.toml)
    [[ $rust_min =~ ^([0-9]+)\.([0-9]+)$ ]] || fail 'Не удалось прочитать минимальную версию Rust из Cargo.toml.'
    min_major=${BASH_REMATCH[1]}
    min_minor=${BASH_REMATCH[2]}

    if node_version=$(node --version 2>/dev/null) && [[ $node_version =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+$ ]]; then
        major=${BASH_REMATCH[1]}
        minor=${BASH_REMATCH[2]}
        if (( 10#$major >= 24 || (10#$major == 22 && 10#$minor >= 12) )); then
            message 'Инфо' 36 "Node.js $node_version."
        else
            message 'Ошибка' 31 "Node.js $node_version не подходит. Поддерживаются 22.12+ в ветке 22 или 24+. Рекомендуется Node.js 24 LTS." >&2
            missing=1
        fi
    else
        message 'Ошибка' 31 'Не удалось определить версию Node.js. Установите Node.js 24 LTS и проверьте PATH.' >&2
        missing=1
    fi

    if npm_version=$(npm --version 2>/dev/null); then
        message 'Инфо' 36 "npm $npm_version."
    else
        message 'Ошибка' 31 'npm недоступен. Установите Node.js с npm и проверьте PATH.' >&2
        missing=1
    fi

    if rust_version=$(rustc --version 2>/dev/null) && [[ $rust_version =~ ^rustc[[:space:]]+([0-9]+)\.([0-9]+)\.[0-9]+([[:space:]]|$) ]]; then
        major=${BASH_REMATCH[1]}
        minor=${BASH_REMATCH[2]}
        if (( 10#$major > 10#$min_major || (10#$major == 10#$min_major && 10#$minor >= 10#$min_minor) )); then
            message 'Инфо' 36 "$rust_version."
        else
            message 'Ошибка' 31 "Найден $rust_version. Требуется Rust $rust_min или новее." >&2
            missing=1
        fi
    else
        message 'Ошибка' 31 "Не удалось определить версию стабильного Rust. Требуется Rust $rust_min или новее." >&2
        missing=1
    fi

    if cargo_version=$(cargo --version 2>/dev/null); then
        message 'Инфо' 36 "$cargo_version."
    else
        message 'Ошибка' 31 'Cargo недоступен. Установите набор инструментов stable через rustup и проверьте PATH.' >&2
        missing=1
    fi
    if cargo --version >/dev/null 2>&1; then
        probe 'rustfmt недоступен. Выполните rustup component add rustfmt.' cargo fmt --version
    fi

    case $platform in
        windows)
            if rustc --version >/dev/null 2>&1; then
                if has_msvc_host; then
                    probe "Не удалось скомпоновать программу для $target. Проверьте Visual Studio Build Tools с нагрузкой Desktop development with C++ и Windows SDK. При необходимости выполните rustup target add $target." has_msvc
                else
                    message 'Ошибка' 31 "Для Windows нужен Rust MSVC. Выполните rustup default stable-$target." >&2
                    missing=1
                fi
            fi
            probe 'WebView2 Runtime не найден. Установите Microsoft Edge WebView2 Evergreen Runtime.' has_webview2
            ;;
        linux)
            for package in build-essential pkg-config libwebkit2gtk-4.1-dev libayatana-appindicator3-dev \
                libssl-dev librsvg2-dev libxdo-dev libdbus-1-dev libudev-dev; do
                probe "Пакет $package отсутствует. См. команды apt в docs/development.md." has_ubuntu_package "$package"
            done
            probe 'Компилятор C недоступен. Проверьте build-essential и PATH.' command -v cc
            probe 'Для сборки помощника K1 нужен CMake. Установите пакет cmake.' cmake --version
            probe 'Для проверки помощника K1 нужен Python 3. Установите пакет python3.' python3 --version
            probe 'pkg-config недоступен. Проверьте пакет pkg-config и PATH.' command -v pkg-config
            ;;
        macos)
            probe 'Clang или SDK macOS недоступны. Выполните xcode-select --install или завершите настройку Xcode.' has_macos_tools
            probe 'hdiutil недоступен. Проверьте системные инструменты macOS и PATH.' command -v hdiutil
            ;;
    esac

    (( missing == 0 )) || return 1
    message 'Готово' 32 'Инструменты разработки найдены.'
}

find_installer() {
    local candidate
    installer=
    for candidate in "$bundle_dir"/$installer_pattern; do
        [[ -f $candidate ]] || continue
        if [[ -z $installer || $candidate -nt $installer ]]; then
            installer=$candidate
        fi
    done
    [[ -n $installer ]]
}

run() {
    local binary="$target_dir/${CARGO_BUILD_TARGET:+$CARGO_BUILD_TARGET/}release/pacmahs"
    if [[ $platform == windows ]]; then
        binary+=.exe
    fi
    [[ -f $binary && -x $binary ]] || fail "Исполняемый файл недоступен ($binary). Выполните make build."
    exec "$binary"
}

bundle() (
    local log
    log=$(mktemp) || fail 'Не удалось создать временный файл для вывода Tauri.'
    trap 'rm -f -- "$log"' EXIT
    case $platform in
        windows)
            powershell.exe -NoProfile -File scripts/installers/windows.ps1 stage &&
            powershell.exe -NoProfile -File scripts/installers/windows.ps1 bundle
            ;;
        macos) bash scripts/installers/macos.sh ;;
        linux)
            [[ $arch == x86_64 ]] || fail 'Пакет Ubuntu с помощником K1 поддерживается только на x86_64.'
            node scripts/stage-k1-reader.mjs &&
            npm exec --no -- tauri build --config src-tauri/tauri.bundle.conf.json \
                --config src-tauri/tauri.k1-linux.conf.json \
                --target "$target" --bundles "$bundle_kind" --no-sign --ci -- --locked
            ;;
    esac 2>&1 | tee "$log"
    find_installer || fail "Установщик не найден в $bundle_dir."
    if ! grep -Fq -e "/${installer##*/}" -e "\\${installer##*/}" "$log"; then
        message 'Готово' 32 "$installer"
    fi
)

install() {
    find_installer || fail "Готовый пакет не найден в $bundle_dir. Выполните make bundle."

    case $platform in
        windows) exec "$installer" ;;
        linux)
            local install_command
            printf -v install_command 'sudo apt install %q' "$(realpath "$installer")"
            message 'Инфо' 36 "Чтобы установить локальный пакет, выполните из корня проекта: $install_command"
            ;;
        macos)
            open "$installer"
            message 'Внимание' 33 'Открытие DMG ещё не устанавливает приложение. Перетащите PAcmaHS.app из образа в Applications.'
            ;;
    esac
}

case ${1-} in
    doctor|dev|run|bundle|install) "$1" ;;
    *) fail 'Выберите цель из make help.' ;;
esac
