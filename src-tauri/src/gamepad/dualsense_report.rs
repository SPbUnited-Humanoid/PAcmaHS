pub fn decode(report: &[u8]) -> Option<[f32; 5]> {
    // Bluetooth's full state report has an extra header byte. Its short
    // compatibility report puts the triggers after the button bytes.
    let (sticks, triggers) = match (report.first()?, report.len()) {
        (0x31, 78) => (&report[2..6], &report[6..8]),
        (0x01, 64) => (&report[1..5], &report[5..7]),
        (0x01, 10) => (&report[1..5], &report[8..10]),
        _ => return None,
    };
    let axis = |raw: u8| f32::from(raw) * (2.0 / 255.0) - 1.0;
    Some([
        axis(sticks[0]),
        -axis(sticks[1]),
        axis(sticks[2]),
        -axis(sticks[3]),
        (f32::from(triggers[1]) - f32::from(triggers[0])) / 255.0,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_full_bluetooth_report_even_without_standard_axis_events() {
        let mut bytes = [0; 78];
        bytes[..8].copy_from_slice(&[0x31, 0x02, 0, 0, 255, 255, 0, 255]);
        assert_eq!(decode(&bytes), Some([-1.0, 1.0, 1.0, -1.0, 1.0]));
        bytes[6..8].copy_from_slice(&[255, 0]);
        assert_eq!(decode(&bytes).unwrap()[4], -1.0);
        assert_eq!(decode(&bytes[..64]), None);
    }

    #[test]
    fn decodes_usb_and_short_bluetooth_reports() {
        let mut usb = [0; 64];
        usb[..7].copy_from_slice(&[1, 255, 0, 0, 255, 255, 0]);
        let bluetooth = [1, 255, 0, 0, 255, 8, 4, 0, 255, 0];
        let expected = Some([1.0, 1.0, -1.0, -1.0, -1.0]);
        assert_eq!(decode(&usb), expected);
        assert_eq!(decode(&bluetooth), expected);
        usb[0] = 2;
        assert_eq!(decode(&usb), None);
        assert_eq!(decode(&[]), None);
    }
}
