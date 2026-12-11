use gilrs::{Axis, Button, EventType, GamepadId, Gilrs};
use serde::Serialize;
use std::{
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub session: u32,
    pub walk_x: f32,
    pub walk_y: f32,
    pub left_trigger: f32,
    pub right_trigger: f32,
    pub head_x: f32,
    pub head_y: f32,
}

#[derive(Default, Clone)]
pub struct DualSense(Arc<Mutex<Option<(Instant, Sample)>>>);

fn is_dualsense(vendor: Option<u16>, product: Option<u16>, name: &str) -> bool {
    match (vendor, product) {
        (Some(vendor), Some(product)) => vendor == 0x054c && matches!(product, 0x0ce6 | 0x0df2),
        // Some native backends omit VID/PID. Do not match generic wireless pads.
        _ => name.to_ascii_lowercase().contains("dualsense"),
    }
}

impl DualSense {
    pub fn snapshot(&self) -> Option<Sample> {
        let (at, sample) = (*self.0.lock().ok()?)?;
        (at.elapsed() < Duration::from_millis(250)).then_some(sample)
    }

    pub fn start(&self) {
        let state = self.clone();
        let _ = thread::Builder::new()
            .name("dualsense-input".into())
            .spawn(move || {
                let Ok(mut gilrs) = Gilrs::new() else {
                    return;
                };
                let mut active: Option<GamepadId> = None;
                let mut session = 0_u32;
                // Own Gilrs on this thread. Tauri IPC reads only the latest small sample.
                while Arc::strong_count(&state.0) > 1 {
                    while let Some(event) = gilrs.next_event() {
                        if Some(event.id) == active
                            && matches!(event.event, EventType::Disconnected)
                        {
                            active = None;
                        }
                    }
                    if active.is_none() {
                        active = gilrs.gamepads().find_map(|(id, pad)| {
                            is_dualsense(pad.vendor_id(), pad.product_id(), pad.name())
                                .then_some(id)
                        });
                        if active.is_some() {
                            session = session.wrapping_add(1);
                        }
                    }
                    let sample = active
                        .and_then(|id| gilrs.connected_gamepad(id))
                        .map(|pad| {
                            let trigger =
                                |button| pad.button_data(button).map_or(0., |data| data.value());
                            (
                                Instant::now(),
                                Sample {
                                    session,
                                    walk_x: pad.value(Axis::LeftStickX),
                                    walk_y: pad.value(Axis::LeftStickY),
                                    left_trigger: trigger(Button::LeftTrigger2),
                                    right_trigger: trigger(Button::RightTrigger2),
                                    head_x: pad.value(Axis::RightStickX),
                                    head_y: pad.value(Axis::RightStickY),
                                },
                            )
                        });
                    if let Ok(mut slot) = state.0.lock() {
                        *slot = sample;
                    }
                    if sample.is_none() {
                        active = None;
                    }
                    thread::sleep(Duration::from_millis(if active.is_some() {
                        16
                    } else {
                        100
                    }));
                }
            });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_sony_devices_without_mistaking_other_controllers() {
        assert!(is_dualsense(
            Some(0x054c),
            Some(0x0ce6),
            "Wireless Controller"
        ));
        assert!(is_dualsense(Some(0x054c), Some(0x0df2), ""));
        assert!(is_dualsense(None, None, "DualSense Wireless Controller"));
        assert!(!is_dualsense(None, None, "Wireless Controller"));
        assert!(!is_dualsense(
            Some(0x054c),
            Some(0x09cc),
            "Wireless Controller"
        ));
    }

    #[test]
    fn stalled_adapter_does_not_hold_an_old_input() {
        let device = DualSense::default();
        let sample = Sample {
            session: 1,
            walk_x: 1.,
            walk_y: 0.,
            left_trigger: 0.,
            right_trigger: 0.,
            head_x: 0.,
            head_y: 0.,
        };
        assert!(device.snapshot().is_none());
        *device.0.lock().unwrap() = Some((Instant::now(), sample));
        assert_eq!(device.snapshot().unwrap().walk_x, 1.);
        *device.0.lock().unwrap() = Some((Instant::now() - Duration::from_secs(1), sample));
        assert!(device.snapshot().is_none());
    }
}
