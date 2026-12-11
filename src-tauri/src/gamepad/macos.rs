use super::{DUALSENSE_PRODUCTS, GamepadSample, SONY_VENDOR, dualsense_report};
use objc2_core_foundation::{
    CFArray, CFDictionary, CFIndex, CFNumber, CFRunLoop, CFRunLoopRunResult, CFString,
    kCFRunLoopDefaultMode,
};
use objc2_io_kit::{
    IOHIDDevice, IOHIDManager, IOHIDReportType, IOReturn, kIOHIDOptionsTypeNone, kIOReturnSuccess,
};
use std::cell::Cell;
use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::{Mutex, Weak};

type ActiveReport = Cell<Option<(*mut c_void, [f32; 5])>>;

pub(super) fn read_gamepad(destination: Weak<Mutex<GamepadSample>>) {
    let active = ActiveReport::default();
    let context = NonNull::from(&active).cast::<c_void>().as_ptr();
    let manager = IOHIDManager::new(None, kIOHIDOptionsTypeNone);
    let vendor_key = CFString::from_static_str("VendorID");
    let product_key = CFString::from_static_str("ProductID");
    let vendor = CFNumber::new_i32(i32::from(SONY_VENDOR));
    let matchers = DUALSENSE_PRODUCTS.map(|id| {
        let product = CFNumber::new_i32(i32::from(id));
        CFDictionary::from_slices(&[&*vendor_key, &*product_key], &[&*vendor, &*product])
    });
    let matchers = CFArray::from_retained_objects(&matchers);
    let run_loop = CFRunLoop::current().expect("gamepad thread has a run loop");
    let mode = unsafe { kCFRunLoopDefaultMode }.expect("default run loop mode");

    // The manager invokes both callbacks on this thread. The context outlives
    // the registration and is dropped after the manager is unscheduled.
    unsafe {
        manager.set_device_matching_multiple(Some(matchers.as_opaque()));
        manager.register_input_report_callback(Some(input_report), context);
        manager.register_device_removal_callback(Some(device_removed), context);
        manager.schedule_with_run_loop(&run_loop, mode);
    }

    if manager.open(kIOHIDOptionsTypeNone) == kIOReturnSuccess {
        loop {
            let result = CFRunLoop::run_in_mode(Some(mode), 0.1, true);
            let Some(destination) = destination.upgrade() else {
                break;
            };
            if matches!(
                result,
                CFRunLoopRunResult::Finished | CFRunLoopRunResult::Stopped
            ) {
                *destination.lock().unwrap() = GamepadSample::Unavailable;
                break;
            }
            *destination.lock().unwrap() = match active.get() {
                Some((_, [left_x, left_y, right_x, right_y, rotation])) => {
                    GamepadSample::Connected {
                        name: "DualSense".into(),
                        left_x,
                        left_y,
                        right_x,
                        right_y,
                        rotation,
                    }
                }
                None => GamepadSample::Waiting,
            };
        }
        manager.close(kIOHIDOptionsTypeNone);
    } else if let Some(destination) = destination.upgrade() {
        *destination.lock().unwrap() = GamepadSample::Unavailable;
    }
    unsafe { manager.unschedule_from_run_loop(&run_loop, mode) };
}

unsafe extern "C-unwind" fn input_report(
    context: *mut c_void,
    result: IOReturn,
    sender: *mut c_void,
    _kind: IOHIDReportType,
    _id: u32,
    bytes: NonNull<u8>,
    length: CFIndex,
) {
    if result != kIOReturnSuccess || !matches!(length, 10 | 64 | 78) {
        return;
    }
    // IOKit owns both pointers during the callback.
    let active = unsafe { &*context.cast::<ActiveReport>() };
    if active.get().is_some_and(|(device, _)| device != sender) {
        return;
    }
    let bytes = unsafe { std::slice::from_raw_parts(bytes.as_ptr(), length as usize) };
    if let Some(axes) = dualsense_report::decode(bytes) {
        active.set(Some((sender, axes)));
    }
}

unsafe extern "C-unwind" fn device_removed(
    context: *mut c_void,
    _result: IOReturn,
    _sender: *mut c_void,
    device: NonNull<IOHIDDevice>,
) {
    let active = unsafe { &*context.cast::<ActiveReport>() };
    if active
        .get()
        .is_some_and(|(sender, _)| sender == device.as_ptr().cast())
    {
        active.set(None);
    }
}
