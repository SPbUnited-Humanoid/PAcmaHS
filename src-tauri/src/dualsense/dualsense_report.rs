use super::Sample;

pub(super) fn decode(report: &[u8], session: u32) -> Option<Sample> {
    // Bluetooth's full state report has an extra header byte. Its short
    // compatibility report puts the triggers after the button bytes. L1 is
    // bit 0 of the second button byte, after the directional pad byte.
    let (sticks, triggers, shoulders) = match (report.first()?, report.len()) {
        (0x31, 78) => (&report[2..6], &report[6..8], report[10]),
        (0x01, 64) => (&report[1..5], &report[5..7], report[9]),
        (0x01, 10) => (&report[1..5], &report[8..10], report[6]),
        _ => return None,
    };
    let axis = |raw: u8| f32::from(raw) * (2.0 / 255.0) - 1.0;
    let trigger = |raw: u8| f32::from(raw) / 255.0;
    Some(Sample {
        session,
        walk_x: axis(sticks[0]),
        walk_y: -axis(sticks[1]),
        head_x: axis(sticks[2]),
        head_y: -axis(sticks[3]),
        left_trigger: trigger(triggers[0]),
        right_trigger: trigger(triggers[1]),
        left_shoulder: shoulders & 1 != 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_full_bluetooth_report_with_independent_triggers() {
        let mut bytes = [0; 78];
        bytes[..8].copy_from_slice(&[0x31, 0x02, 0, 0, 255, 255, 0, 255]);
        assert_eq!(
            decode(&bytes, 5),
            Some(Sample {
                session: 5,
                walk_x: -1.0,
                walk_y: 1.0,
                head_x: 1.0,
                head_y: -1.0,
                left_trigger: 0.0,
                right_trigger: 1.0,
                left_shoulder: false,
            })
        );
        bytes[6..8].copy_from_slice(&[255, 255]);
        bytes[9] = 1;
        assert!(!decode(&bytes, 6).unwrap().left_shoulder);
        bytes[10] = 1;
        let both_pressed = decode(&bytes, 6).unwrap();
        assert_eq!(both_pressed.session, 6);
        assert!(both_pressed.left_shoulder);
        assert_eq!(
            (both_pressed.left_trigger, both_pressed.right_trigger),
            (1.0, 1.0)
        );
        assert_eq!(decode(&bytes[..64], 5), None);
    }

    #[test]
    fn decodes_usb_and_short_bluetooth_reports() {
        let mut usb = [0; 64];
        usb[..7].copy_from_slice(&[1, 255, 0, 0, 255, 255, 0]);
        usb[8] = 1;
        assert!(!decode(&usb, 1).unwrap().left_shoulder);
        usb[9] = 1;
        let bluetooth = [1, 255, 0, 0, 255, 8, 5, 0, 255, 0];
        let expected = Some(Sample {
            session: 1,
            walk_x: 1.0,
            walk_y: 1.0,
            head_x: -1.0,
            head_y: -1.0,
            left_trigger: 1.0,
            right_trigger: 0.0,
            left_shoulder: true,
        });
        assert_eq!(decode(&usb, 1), expected);
        assert_eq!(decode(&bluetooth, 1), expected);
        usb[0] = 2;
        assert_eq!(decode(&usb, 1), None);
        assert_eq!(decode(&[], 1), None);
    }
}
