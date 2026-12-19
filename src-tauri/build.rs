use std::{env, fs, path::PathBuf};

fn main() {
    // All three installers ship the same runtime inside PAcmaHS. Never search
    // the user's current directory for executable JS or a Docker build context.
    let mut files: Vec<String> = [
        "sim/k1/run.mjs",
        "sim/k1/run-snapshot.mjs",
        "sim/k1/controllers.mjs",
        "sim/k1/controller.mjs",
        "sim/k1/cdr.mjs",
        "sim/k1/bridge.mjs",
        "sim/k1/measure.mjs",
        "sim/k1/Dockerfile",
        "sim/k1/.dockerignore",
        "node_modules/ws/package.json",
        "node_modules/ws/LICENSE",
        "node_modules/ws/index.js",
        "node_modules/ws/wrapper.mjs",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    files.extend(
        ["demo-runtime.mjs", "demo-actor.py", "demo-build.Dockerfile"]
            .map(|file| format!("sim/k1/{file}")),
    );
    let ignore = fs::read_to_string("../sim/k1/.dockerignore").expect("K1 build context");
    for name in ignore.lines().filter_map(|s| s.strip_prefix('!')) {
        assert!(
            !name.is_empty()
                && !name.starts_with('.')
                && name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c)),
            "K1 Docker build inputs must be explicit, single file names"
        );
        files.push(format!("sim/k1/{name}"));
    }
    println!("cargo:rerun-if-changed=../node_modules/ws/lib");
    for entry in fs::read_dir("../node_modules/ws/lib").expect("Run npm ci before building PAcmaHS")
    {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|ext| ext == "js") {
            files.push(format!(
                "node_modules/ws/lib/{}",
                path.file_name().unwrap().to_str().unwrap()
            ));
        }
    }
    files.sort();
    let mut code = String::from("&[\n");
    for file in files {
        println!("cargo:rerun-if-changed=../{file}");
        code.push_str(&format!(
            "({file:?}, include_bytes!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/../{file}\")) as &[u8]),\n"
        ));
    }
    code.push(']');
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("sim_assets.rs"), code).unwrap();

    tauri_build::build();
}
