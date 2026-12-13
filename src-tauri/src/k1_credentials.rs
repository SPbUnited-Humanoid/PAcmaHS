use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

const SERVICE: &str = "PAcmaHS Booster K1 SSH";
const DEFAULT_USER: &str = "booster";

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SshRequest {
    Saved,
    Password { username: String, password: String },
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConnectError {
    Credentials {
        username: String,
        message: &'static str,
    },
    Connection {
        message: String,
    },
}

impl ConnectError {
    pub fn credentials(username: String, message: &'static str) -> Self {
        Self::Credentials { username, message }
    }
}
impl From<&str> for ConnectError {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}
impl From<String> for ConnectError {
    fn from(message: String) -> Self {
        Self::Connection { message }
    }
}

pub struct Credentials {
    pub username: String,
    password: Zeroizing<String>,
}
impl Credentials {
    pub fn new(username: String, password: String) -> Result<Self, ConnectError> {
        let password = Zeroizing::new(password);
        if !crate::k1_bootstrap::valid_username(&username) {
            return Err("Проверь имя пользователя SSH.".into());
        }
        if password.is_empty() || password.len() > 256 {
            return Err("Проверь длину пароля SSH.".into());
        }
        Ok(Self { username, password })
    }

    pub fn secret_copy(&self) -> Zeroizing<String> {
        self.password.clone()
    }
}

pub async fn load(key: String) -> Result<Credentials, ConnectError> {
    tokio::task::spawn_blocking(move || {
        let need = |message| ConnectError::credentials(DEFAULT_USER.into(), message);
        let entry = keyring::Entry::new(SERVICE, &key)
            .map_err(|_| need("Системное хранилище недоступно. Введи данные SSH."))?;
        let record = Zeroizing::new(entry.get_password().map_err(|error| match error {
            keyring::Error::NoEntry => need("Введи данные SSH для этого робота."),
            _ => need("Не удалось прочитать системное хранилище. Введи данные SSH."),
        })?);
        let (user, secret) = record
            .split_once('\n')
            .ok_or_else(|| need("Сохранённые данные повреждены. Введи их заново."))?;
        Credentials::new(user.into(), secret.into())
            .map_err(|_| need("Сохранённые данные повреждены. Введи их заново."))
    })
    .await
    .unwrap_or_else(|_| {
        Err(ConnectError::credentials(
            DEFAULT_USER.into(),
            "Не удалось прочитать системное хранилище.",
        ))
    })
}

pub async fn save(key: String, credentials: Credentials) -> bool {
    tokio::task::spawn_blocking(move || {
        let Ok(entry) = keyring::Entry::new(SERVICE, &key) else {
            return false;
        };
        let record = Zeroizing::new(format!(
            "{}\n{}",
            credentials.username,
            credentials.password.as_str()
        ));
        entry.set_password(&record).is_ok()
    })
    .await
    .unwrap_or(false)
}

pub async fn remove(key: String) {
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(entry) = keyring::Entry::new(SERVICE, &key) {
            let _ = entry.delete_credential();
        }
    })
    .await;
}
