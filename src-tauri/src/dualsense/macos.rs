use super::{DUALSENSE_PRODUCTS, DualSense, SONY_VENDOR, dualsense_report};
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
use std::sync::Arc;

struct ReportHandler {
    reader: DualSense,
    active: Cell<Option<*mut c_void>>,
    session: Cell<u32>,
}

pub(super) fn read_dualsense(reader: DualSense) {
    let handler = ReportHandler {
        reader,
        active: Cell::new(None),
        session: Cell::new(0),
    };
    let context = NonNull::from(&handler).cast::<c_void>().as_ptr();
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
        while Arc::strong_count(&handler.reader.0) > 1 {
            let result = CFRunLoop::run_in_mode(Some(mode), 0.1, true);
            if matches!(
                result,
                CFRunLoopRunResult::Finished | CFRunLoopRunResult::Stopped
            ) {
                break;
            }
        }
        manager.close(kIOHIDOptionsTypeNone);
        handler.reader.record(None);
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
    let handler = unsafe { &*context.cast::<ReportHandler>() };
    let active = handler.active.get();
    if active.is_some_and(|device| device != sender) {
        return;
    }
    let bytes = unsafe { std::slice::from_raw_parts(bytes.as_ptr(), length as usize) };
    let session = handler
        .session
        .get()
        .wrapping_add(u32::from(active.is_none()));
    if let Some(sample) = dualsense_report::decode(bytes, session) {
        handler.active.set(Some(sender));
        handler.session.set(session);
        handler.reader.record(Some(sample));
    }
}

unsafe extern "C-unwind" fn device_removed(
    context: *mut c_void,
    _result: IOReturn,
    _sender: *mut c_void,
    device: NonNull<IOHIDDevice>,
) {
    let handler = unsafe { &*context.cast::<ReportHandler>() };
    if handler.active.get() == Some(device.as_ptr().cast()) {
        handler.active.set(None);
        handler.reader.record(None);
    }
}
