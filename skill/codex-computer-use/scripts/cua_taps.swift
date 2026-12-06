#!/usr/bin/env swift
// ============================================================
// cua_taps.swift — 列出 Computer Use 服务挂在具体 App 上的键盘事件拦截器
// 消费：CGGetEventTapList（只读）；可选参数 = 目标 App 的 pid 或 bundle id
// 产出：每个残留拦截器一行；有残留退出码 1，干净退出码 0
// ============================================================
//
// 用法：swift <skill 目录>/scripts/cua_taps.swift [pid|bundle-id]
// 不带参数列出服务挂在所有 App 上的拦截器。
// 服务对正在操作的 App 按 pid 挂非被动拦截器；会话结束后应当消失。
// 同一个 App 上残留两个时，每次按键会被投递两次。

import AppKit
import CoreGraphics

let serviceName = "SkyComputerUseService"
let keyMask: UInt64 = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue)

func targetPID(_ argument: String?) -> pid_t? {
    guard let argument else { return nil }
    if let pid = pid_t(argument) { return pid }
    return NSRunningApplication.runningApplications(withBundleIdentifier: argument).first?.processIdentifier
}

func isService(_ pid: pid_t) -> Bool {
    NSRunningApplication(processIdentifier: pid)?.executableURL?.lastPathComponent == serviceName
}

func label(_ pid: pid_t) -> String {
    NSRunningApplication(processIdentifier: pid)?.localizedName ?? "pid \(pid)"
}

let filter = targetPID(CommandLine.arguments.dropFirst().first)
var count: UInt32 = 0
CGGetEventTapList(0, nil, &count)
var taps = [CGEventTapInformation](repeating: CGEventTapInformation(), count: Int(count))
CGGetEventTapList(count, &taps, &count)

let residual = taps.prefix(Int(count)).filter { tap in
    tap.enabled
        && (tap.eventsOfInterest & keyMask) != 0
        && tap.processBeingTapped != 0
        && isService(tap.tappingProcess)
        && (filter == nil || tap.processBeingTapped == filter)
}
for tap in residual {
    print("tap \(tap.eventTapID) service=\(tap.tappingProcess) target=\(tap.processBeingTapped) (\(label(tap.processBeingTapped)))")
}
print(residual.isEmpty ? "clean" : "\(residual.count) residual tap(s)")
exit(residual.isEmpty ? 0 : 1)
