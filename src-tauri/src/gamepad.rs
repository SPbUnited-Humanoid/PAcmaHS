#[cfg(any(target_os = "macos", test))]
mod dualsense_report;
#[cfg(target_os = "macos")]
mod macos;

#[cfg(not(target_os = "macos"))]
use gilrs::{Axis, Button, Gamepad, GilrsBuilder};
use serde::Serialize;
#[cfg(not(target_os = "macos"))]
use std::sync::Weak;
use std::sync::{Arc, Mutex};
use std::thread;
#[cfg(not(target_os = "macos"))]
use std::time::Duration;

#[cfg(target_os = "macos")]
use macos::read_gamepad;

const SONY_VENDOR: u16 = 0x054c;
const DUALSENSE_PRODUCTS: [u16; 2] = [0x0ce6, 0x0df2];

#[derive(Clone, PartialEq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum GamepadSample {
    Waiting,
    Unavailable,
    Connected {
        name: String,
        left_x: f32,
        left_y: f32,
        right_x: f32,
        right_y: f32,
        rotation: f32,
    },
}

pub struct GamepadInput(Arc<Mutex<GamepadSample>>);

impl GamepadInput {
    pub fn start() -> Self {
        let sample = Arc::new(Mutex::new(GamepadSample::Waiting));
        let destination = Arc::downgrade(&sample);
        if thread::Builder::new()
            .name("gamepad-input".into())
            .spawn(move || read_gamepad(destination))
            .is_err()
        {
            *sample.lock().unwrap() = GamepadSample::Unavailable;
        }
        Self(sample)
    }

    pub fn sample(&self) -> GamepadSample {
        self.0.lock().unwrap().clone()
    }
}

#[cfg(not(target_os = "macos"))]
fn is_dualsense(pad: &Gamepad<'_>) -> bool {
    pad.vendor_id() == Some(SONY_VENDOR)
        && pad
            .product_id()
            .is_some_and(|id| DUALSENSE_PRODUCTS.contains(&id))
}

#[cfg(not(target_os = "macos"))]
fn read_gamepad(destination: Weak<Mutex<GamepadSample>>) {
    let Ok(mut reader) = GilrsBuilder::new()
        .with_force_feedback(false)
        .with_default_filters(false)
        .build()
    else {
        if let Some(sample) = destination.upgrade() {
            *sample.lock().unwrap() = GamepadSample::Unavailable;
        }
        return;
    };

    // Keep draining native events even when the dashboard is unfocused.
    let mut selected = None;
    let mut previous = GamepadSample::Waiting;
    loop {
        reader.next_event_blocking(Some(Duration::from_millis(100)));
        while reader.next_event().is_some() {}
        let Some(destination) = destination.upgrade() else {
            return;
        };
        let pad = selected
            .and_then(|id| reader.connected_gamepad(id))
            .or_else(|| reader.gamepads().map(|(_, pad)| pad).find(is_dualsense));
        selected = pad.as_ref().map(Gamepad::id);
        let next = match pad {
            None => GamepadSample::Waiting,
            Some(pad) => controls(&pad),
        };
        if next != previous {
            *destination.lock().unwrap() = next.clone();
            previous = next;
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn controls(pad: &Gamepad<'_>) -> GamepadSample {
    let trigger = |button| pad.button_data(button).map_or(0.0, |data| data.value());
    GamepadSample::Connected {
        name: pad.os_name().into(),
        left_x: pad.value(Axis::LeftStickX),
        left_y: pad.value(Axis::LeftStickY),
        right_x: pad.value(Axis::RightStickX),
        right_y: pad.value(Axis::RightStickY),
        rotation: trigger(Button::RightTrigger2) - trigger(Button::LeftTrigger2),
    }
}
