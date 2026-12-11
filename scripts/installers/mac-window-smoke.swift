// Launch the installed copy via LaunchServices, not the inner Mach-O.
// Running with a fresh process prevents mistaking an open user session for this check.
import AppKit
import CoreGraphics

func visibleWindow(for pid: pid_t) -> Bool {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    guard let windows = list as? [[String: Any]] else { return false }
    return windows.contains { window in
        guard window[kCGWindowOwnerPID as String] as? pid_t == pid,
              window[kCGWindowLayer as String] as? Int == 0,
              let bounds = window[kCGWindowBounds as String] as? [String: CGFloat],
              let width = bounds["Width"], let height = bounds["Height"] else { return false }
        return width >= 400 && height >= 400
    }
}

@MainActor
func verify(_ url: URL) async throws {
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.createsNewApplicationInstance = true
    configuration.activates = false
    let app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    guard app.bundleURL?.resolvingSymlinksInPath() == url.resolvingSymlinksInPath() else {
        throw NSError(domain: "LaunchServices returned a different bundle", code: 1)
    }
    var consecutive = 0
    for _ in 0..<100 {
        if app.isTerminated { break }
        consecutive = app.isFinishedLaunching && visibleWindow(for: app.processIdentifier) ? consecutive + 1 : 0
        if consecutive >= 21 { break }
        try await Task.sleep(nanoseconds: 250_000_000)
    }
    let passed = !app.isTerminated && consecutive >= 21
    if !app.isTerminated {
        app.terminate()
        for _ in 0..<20 {
            if app.isTerminated { break }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
        if !app.isTerminated { app.forceTerminate() }
    }
    guard passed else { throw NSError(domain: "No stable visible PAcmaHS window", code: 2) }
    print("LaunchServices opened the copied PAcmaHS app and its window stayed visible for 5 seconds.")
}

do {
    try await verify(URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true))
} catch {
    FileHandle.standardError.write(Data("macOS smoke failed: \(error)\n".utf8))
    exit(1)
}
