use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Write};
use std::net::Ipv4Addr;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::{SdkTarget, sdk_target};

const MAX_BYTES: u64 = 24 * 1024;

#[derive(Clone, Debug)]
pub(super) struct Participant(String);

impl Participant {
    fn parse(value: String) -> Result<Self, &'static str> {
        if value.len() != 32
            || !value.bytes().all(|b| b.is_ascii_hexdigit())
            || value.bytes().all(|b| b == b'0')
        {
            return Err("Invalid DDS participant GUID");
        }
        Ok(Self(value.to_ascii_lowercase()))
    }

    pub(super) fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RobotChoice {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub serial_number: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_prepare_bridges: bool,
}

pub(super) struct Binding {
    pub(super) choice: RobotChoice,
    pub(super) transport: Transport,
}

pub(super) enum Transport {
    Dds(SdkTarget, Participant, Option<Participant>),
    Studio(Ipv4Addr),
}

#[derive(Default)]
pub struct RobotBindings(HashMap<String, Binding>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u8,
    robots: Vec<Profile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Profile {
    id: String,
    label: String,
    serial_number: Option<String>,
    host_ipv4: Option<String>,
    domain_id: Option<u16>,
    low_state_guid: Option<String>,
    studio_bridge_ipv4: Option<Ipv4Addr>,
    battery_guid: Option<String>,
}

fn valid_label(value: &str) -> bool {
    !value.is_empty() && value.chars().count() <= 80 && !value.chars().any(char::is_control)
}
impl RobotBindings {
    /// Local, operator-provisioned pins. They are not automatic discovery or DDS
    /// authentication. User-added LAN profiles are not authenticated SSH pins.
    pub fn load(path: &Path) -> Result<Self, &'static str> {
        let file = match File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(_) => return Err("Cannot read robot bindings"),
        };
        if !file.metadata().is_ok_and(|m| m.is_file()) {
            return Err("Expected a regular robot bindings file");
        }
        let mut bytes = Vec::new();
        file.take(MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Cannot read robot bindings")?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err("Robot bindings file is too large");
        }
        Self::decode(&bytes)
    }

    pub fn add_studio_profile(
        path: &Path,
        label: &str,
        address: &str,
    ) -> Result<RobotChoice, &'static str> {
        let ip = address
            .trim()
            .parse::<Ipv4Addr>()
            .map_err(|_| "Введи локальный IPv4 робота.")?;
        let label = label.trim();
        if !ip.is_private() || !valid_label(label) {
            return Err("Нужны имя и локальный IPv4 робота.");
        }
        let id = format!("k1-{}", ip.to_string().replace('.', "-"));
        Self::edit(path, |robots| {
            if robots
                .iter()
                .any(|r| r["id"] == id || r["studioBridgeIpv4"] == ip.to_string())
            {
                return Err("Робот с этим адресом уже есть в списке.");
            }
            if robots.len() >= 32 {
                return Err("Список вмещает до 32 роботов.");
            }
            robots.push(serde_json::json!({"id":id,"label":label,"studioBridgeIpv4":ip}));
            Ok(())
        })?
        .binding(&id)
        .map(|p| p.choice.clone())
        .ok_or("Не удалось добавить профиль K1.")
    }

    pub fn rename_profile(path: &Path, id: &str, label: &str) -> Result<RobotChoice, &'static str> {
        let label = label.trim();
        if !valid_label(label) {
            return Err("Введи имя длиной до 80 символов.");
        }
        Self::edit(path, |robots| {
            let item = robots
                .iter_mut()
                .find(|r| r["id"] == id)
                .ok_or("Робот не найден.")?;
            item["label"] = serde_json::Value::String(label.into());
            Ok(())
        })?
        .binding(id)
        .map(|p| p.choice.clone())
        .ok_or("Робот не найден.")
    }

    pub fn remove_profile(path: &Path, id: &str) -> Result<(), &'static str> {
        Self::edit(path, |robots| {
            let index = robots
                .iter()
                .position(|r| r["id"] == id)
                .ok_or("Робот не найден.")?;
            robots.remove(index);
            Ok(())
        })
        .map(|_| ())
    }

    pub fn record_serial(
        path: &Path,
        id: &str,
        ip: Ipv4Addr,
        serial: &str,
    ) -> Result<(), &'static str> {
        if !super::valid_robot_serial(serial) {
            return Err("Некорректный серийный номер K1.");
        }
        Self::edit(path, |robots| {
            let item = robots
                .iter_mut()
                .find(|r| r["id"] == id && r["studioBridgeIpv4"] == ip.to_string())
                .ok_or("Профиль K1 изменился.")?;
            if item["serialNumber"]
                .as_str()
                .is_some_and(|old| old != serial)
            {
                return Err("Серийный номер по этому адресу изменился.");
            }
            item["serialNumber"] = serde_json::Value::String(serial.into());
            Ok(())
        })
        .map(|_| ())
    }

    fn edit(
        path: &Path,
        change: impl FnOnce(&mut Vec<serde_json::Value>) -> Result<(), &'static str>,
    ) -> Result<Self, &'static str> {
        static EDIT: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _edit = EDIT
            .lock()
            .map_err(|_| "Не удалось открыть список роботов.")?;
        let mut bytes = Vec::new();
        let mut raw = match File::open(path) {
            Ok(file) => {
                if !file.metadata().is_ok_and(|m| m.is_file()) {
                    return Err("Не удалось прочитать список роботов.");
                }
                file.take(MAX_BYTES + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| "Не удалось прочитать список роботов.")?;
                if bytes.len() as u64 > MAX_BYTES {
                    return Err("Список роботов слишком большой.");
                }
                Self::decode(&bytes)
                    .map_err(|_| "Существующий список роботов не читается. Он не был изменён.")?;
                serde_json::from_slice::<serde_json::Value>(&bytes)
                    .map_err(|_| "Не удалось прочитать список роботов.")?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                serde_json::json!({"version":1,"robots":[]})
            }
            Err(_) => return Err("Не удалось открыть список роботов."),
        };
        change(
            raw["robots"]
                .as_array_mut()
                .ok_or("Не удалось прочитать список роботов.")?,
        )?;
        let json =
            serde_json::to_vec_pretty(&raw).map_err(|_| "Не удалось записать список роботов.")?;
        if json.len() as u64 > MAX_BYTES {
            return Err("Список роботов слишком большой.");
        }
        let validated = Self::decode(&json).map_err(|_| "Неверные данные профиля K1.")?;
        let dir = path.parent().ok_or("Не найдена папка списка роботов.")?;
        std::fs::create_dir_all(dir).map_err(|_| "Не удалось открыть папку списка роботов.")?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)
            .map_err(|_| "Не удалось записать список роботов.")?;
        tmp.write_all(&json)
            .and_then(|_| tmp.as_file().sync_all())
            .map_err(|_| "Не удалось записать список роботов.")?;
        tmp.persist(path)
            .map_err(|_| "Не удалось сохранить список роботов.")?;
        Ok(validated)
    }

    fn decode(bytes: &[u8]) -> Result<Self, &'static str> {
        let manifest: Manifest =
            serde_json::from_slice(bytes).map_err(|_| "Invalid robot bindings JSON")?;
        if manifest.version != 1 || manifest.robots.len() > 32 {
            return Err("Unsupported robot bindings schema or too many profiles");
        }
        let mut ids = HashSet::new();
        let mut authorities = HashMap::new();
        let mut studio_addresses = HashSet::new();
        let mut entries = HashMap::new();
        for profile in manifest.robots {
            if profile.id.is_empty()
                || profile.id.len() > 64
                || !profile
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                || !ids.insert(profile.id.clone())
                || !valid_label(profile.label.trim())
                || profile
                    .serial_number
                    .as_deref()
                    .is_some_and(|value| !super::valid_robot_serial(value))
            {
                return Err("Invalid or duplicate robot profile");
            }

            let transport = if let Some(ip) = profile.studio_bridge_ipv4 {
                if !ip.is_private()
                    || !studio_addresses.insert(ip)
                    || profile.host_ipv4.is_some()
                    || profile.domain_id.is_some()
                    || profile.low_state_guid.is_some()
                    || profile.battery_guid.is_some()
                {
                    return Err("Invalid or mixed Studio bridge profile");
                }
                Transport::Studio(ip)
            } else {
                let host = profile.host_ipv4.ok_or("Missing DDS interface")?;
                let target = sdk_target(&host, profile.domain_id.unwrap_or(0))
                    .map_err(|_| "Invalid robot interface or DDS domain")?;
                let low =
                    Participant::parse(profile.low_state_guid.ok_or("Missing DDS participant")?)?;
                let battery = profile.battery_guid.map(Participant::parse).transpose()?;

                // The LowState and battery of one robot can share a participant,
                // but two different robots in one domain must never share a pin.
                for guid in std::iter::once(&low).chain(battery.as_ref()) {
                    let key = (target.domain_id, guid.0.clone());
                    if let Some(other) = authorities.insert(key, profile.id.clone())
                        && other != profile.id
                    {
                        return Err("A DDS participant belongs to more than one profile");
                    }
                }

                Transport::Dds(target, low, battery)
            };

            entries.insert(
                profile.id.clone(),
                Binding {
                    choice: RobotChoice {
                        id: profile.id,
                        label: profile.label.trim().into(),
                        serial_number: profile.serial_number,
                        can_prepare_bridges: matches!(transport, Transport::Studio(_)),
                    },
                    transport,
                },
            );
        }
        Ok(Self(entries))
    }

    pub fn choices(&self) -> Vec<RobotChoice> {
        let mut choices: Vec<_> = self.0.values().map(|b| b.choice.clone()).collect();
        choices.sort_by(|a, b| a.label.cmp(&b.label).then(a.id.cmp(&b.id)));
        choices
    }

    pub fn has_studio_profiles(&self) -> bool {
        self.0
            .values()
            .any(|binding| matches!(binding.transport, Transport::Studio(_)))
    }

    /// Reuse a locally pinned Studio endpoint for read-only native requests.
    /// The caller cannot supply a URL or override the robot's address.
    pub fn studio_bridge_ipv4(&self, id: &str) -> Option<Ipv4Addr> {
        match &self.binding(id)?.transport {
            Transport::Studio(ip) => Some(*ip),
            Transport::Dds(..) => None,
        }
    }

    pub(super) fn binding(&self, id: &str) -> Option<&Binding> {
        self.0.get(id)
    }

    #[cfg(test)]
    fn target(
        &self,
        id: &str,
    ) -> Option<(&RobotChoice, SdkTarget, &Participant, Option<&Participant>)> {
        let binding = self.binding(id)?;
        match &binding.transport {
            Transport::Dds(target, low, battery) => {
                Some((&binding.choice, *target, low, battery.as_ref()))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn manages_multiple_local_robots_without_losing_other_profiles() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("k1-bindings.json");
        let a = super::RobotBindings::add_studio_profile(&path, "Alpha", "192.168.10.11").unwrap();
        let b = super::RobotBindings::add_studio_profile(&path, "Beta", "192.168.10.12").unwrap();
        assert_ne!(a.id, b.id);
        assert!(super::RobotBindings::add_studio_profile(&path, "Other", "192.168.10.11").is_err());
        assert!(super::RobotBindings::add_studio_profile(&path, "Public", "192.0.2.10").is_err());
        let addr = "192.168.10.11".parse().unwrap();
        super::RobotBindings::record_serial(&path, &a.id, addr, "01032026080001").unwrap();
        assert!(super::RobotBindings::record_serial(&path, &a.id, addr, "01032026080002").is_err());
        let renamed = super::RobotBindings::rename_profile(&path, &a.id, "Spare").unwrap();
        assert_eq!(renamed.serial_number.as_deref(), Some("01032026080001"));
        super::RobotBindings::remove_profile(&path, &b.id).unwrap();
        let choices = super::RobotBindings::load(&path).unwrap().choices();
        assert_eq!(choices.len(), 1);
        assert_eq!(choices[0].label, "Spare");
        assert_eq!(choices[0].id, a.id);
    }

    use super::*;
    use serde_json::json;
    const A: &str = "0123456789ABCDEF0123456789ABCDEF";
    const B: &str = "00000000000000000000000000000001";

    fn profile(id: &str, low: &str, battery: Option<&str>) -> serde_json::Value {
        json!({"id":id,"label":id,"hostIpv4":"127.0.0.1","domainId":101,"lowStateGuid":low,"batteryGuid":battery})
    }

    fn decode(profiles: serde_json::Value) -> Result<RobotBindings, &'static str> {
        RobotBindings::decode(&serde_json::to_vec(&json!({"version":1,"robots":profiles})).unwrap())
    }

    #[test]
    fn only_lookup_configured_ids_and_keep_battery_independent() {
        let entries = decode(json!([profile("a", A, Some(B))])).unwrap();
        assert_eq!(entries.choices()[0].id, "a");
        let (choice, target, low, battery) = entries.target("a").unwrap();
        assert_eq!(choice.id, "a");
        assert_eq!(target.domain_id, 101);
        assert_eq!(low.as_str(), A.to_ascii_lowercase());
        assert_eq!(battery.unwrap().as_str(), B);
        assert!(entries.target("b").is_none());
    }

    #[test]
    fn studio_requires_private_ipv4_and_rejects_mixed_authorities() {
        let studio = json!({"id":"studio","label":"Studio","studioBridgeIpv4":"192.168.10.5"});
        let decoded = decode(json!([studio.clone()])).unwrap();
        assert!(decoded.has_studio_profiles());
        assert!(matches!(
            decoded.binding("studio").unwrap().transport,
            Transport::Studio(_)
        ));
        let mut mixed = studio.clone();
        mixed["lowStateGuid"] = json!(A);
        assert!(decode(json!([mixed])).is_err());
        let mut public = studio;
        public["studioBridgeIpv4"] = json!("203.0.113.1");
        assert!(decode(json!([public])).is_err());
    }

    #[test]
    fn reject_invalid_guids_duplicate_ids_and_cross_robot_reuse() {
        assert!(decode(json!([profile("a", "garbage", None)])).is_err());
        assert!(decode(json!([profile("a", A, None), profile("a", B, None)])).is_err());
        assert!(decode(json!([profile("a", A, Some(B)), profile("b", B, None)])).is_err());
        assert!(decode(json!([profile("a", A, Some(A))])).is_ok());
    }
}
