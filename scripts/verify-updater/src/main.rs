use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use std::{env, error::Error, fs};

fn decode(encoded: &str) -> Result<String, Box<dyn Error>> {
    Ok(String::from_utf8(STANDARD.decode(encoded)?)?)
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut args = env::args().skip(1);
    let version = args.next().ok_or("missing release version")?;
    let key = PublicKey::decode(&decode(&env::var("PACMAHS_UPDATER_PUBLIC_KEY")?)?)?;
    if args.len() == 0 {
        return Err("missing updater packages".into());
    }
    while let Some(file) = args.next() {
        let encoded = args.next().ok_or("missing signature")?;
        let signature = Signature::decode(&decode(&encoded)?)?;
        // Same verification as tauri-plugin-updater 2.14.1 (updater.rs, verify_signature).
        // Only a verified global signature authenticates the tab-separated version field.
        key.verify(&fs::read(&file)?, &signature, true)
            .map_err(|e| format!("{file}: invalid updater signature: {e}"))?;
        let signed_version = signature
            .trusted_comment()
            .split('\t')
            .find_map(|field| field.strip_prefix("version:"));
        // PAcmaHS always builds with a canonical numeric version, without a 'v' prefix.
        if signed_version != Some(version.as_str()) {
            return Err(format!(
                "{file}: missing or mismatched signed version (expected {version})"
            )
            .into());
        }
    }
    Ok(())
}
