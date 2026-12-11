use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

// The caller cannot supply a path or a filename. create_new never replaces a backup.
pub fn write_backup(dir: &Path, contents: &str, recovery: bool) -> io::Result<PathBuf> {
    let limit = if recovery { 16 * 1024 * 1024 } else { 200_000 };
    if contents.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "layout backup is too large",
        ));
    }
    let stem = if recovery {
        "PAcmaHS-recovery"
    } else {
        "PAcmaHS-layouts"
    };
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    for suffix in 0..32 {
        let path = dir.join(format!("{stem}-{ms}-{suffix}.json"));
        let mut file = match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        let result = file
            .write_all(contents.as_bytes())
            .and_then(|_| file.sync_all());
        drop(file);
        if let Err(e) = result {
            let _ = fs::remove_file(&path);
            return Err(e);
        }
        return Ok(path);
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not choose a new backup name",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_separate_exact_files_and_rejects_oversize_payloads() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("pacmahs-backup-{}-{nonce}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let first = write_backup(&dir, "{\"version\":1}", false).unwrap();
        let second = write_backup(&dir, "{}", false).unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read_to_string(first).unwrap(), "{\"version\":1}");
        assert_eq!(fs::read_to_string(second).unwrap(), "{}");
        let raw = write_backup(&dir, "неполный { JSON", true).unwrap();
        assert_eq!(fs::read_to_string(raw).unwrap(), "неполный { JSON");
        assert_eq!(
            write_backup(&dir, &"a".repeat(200_001), false)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 3);
        fs::remove_dir_all(dir).unwrap();
    }
}
