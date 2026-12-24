// Build with swiftc Vault.swift -o SuperJarvisVault, sign with the service's stable identity.
// Run in a dedicated macOS login session. Only the paired host PID may use this socket.
import AppKit
import Foundation
import Security
import LocalAuthentication
import Darwin

enum Failure: Error { case refused, cancelled }
func check(_ value: Bool) throws { if !value { throw Failure.refused } }
typealias Row = [String: Any]
let domain = "org.superjarvis.project-test.v1"
func item(_ id: String) -> Row {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: domain,
     kSecAttrAccount as String: id, kSecAttrSynchronizable as String: false]
}
// Serialize lifecycle operations for the same account. A late window must
// never create a secret after a compensating deletion has succeeded.
let lifecycle = NSLock()
let requests = DispatchGroup()
let dispatchLock = NSLock()
var retiring = false
func connected(_ fd: Int32) -> Bool {
    var byte: UInt8 = 0
    return recv(fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT) < 0 && errno == EAGAIN
}
func store(_ id: String, _ project: String, _ fd: Int32) throws {
    lifecycle.lock()
    defer { lifecycle.unlock() }
    try check(connected(fd))
    try DispatchQueue.main.sync {
        let alert = NSAlert()
        alert.messageText = "保存 DeepSeek 测试密钥"
        alert.informativeText = "项目 " + project + "\n密钥仅保存到本账户的钥匙串。"
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 360, height: 26))
        alert.accessoryView = field
        alert.addButton(withTitle: "保存")
        alert.addButton(withTitle: "取消")
        alert.window.initialFirstResponder = field
        NSApp.activate(ignoringOtherApps: true)
        let expiry = ProcessInfo.processInfo.systemUptime + 140
        let timer = Timer(timeInterval: 0.4, repeats: true) { _ in
            if !connected(fd) || ProcessInfo.processInfo.systemUptime >= expiry { NSApp.abortModal() }
        }
        RunLoop.main.add(timer, forMode: .modalPanel)
        defer { timer.invalidate(); field.stringValue = "" }
        guard alert.runModal() == .alertFirstButtonReturn else { throw Failure.cancelled }
        try check(connected(fd) && ProcessInfo.processInfo.systemUptime < expiry)
        let value = field.stringValue
        try check((16...512).contains(value.utf8.count) && value.utf8.allSatisfy { $0 > 32 && $0 < 127 })
        var query = item(id)
        query[kSecAttrLabel as String] = "SuperJarvis · " + project
        query[kSecValueData as String] = Data(value.utf8)
        try check(SecItemAdd(query as CFDictionary, nil) == errSecSuccess)
    }
}
func secret(_ id: String) throws -> String {
    var query = item(id), result: CFTypeRef?
    query[kSecReturnData as String] = true
    let context = LAContext()
    context.interactionNotAllowed = true
    query[kSecUseAuthenticationContext as String] = context
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
          let data = result as? Data, let value = String(data: data, encoding: .utf8), !value.isEmpty else { throw Failure.refused }
    return value
}
func readLineFrom(_ fd: Int32, limit: Int) throws -> Data {
    var input = Data(), bytes = [UInt8](repeating: 0, count: 8192)
    while input.count < limit {
        let size = Darwin.read(fd, &bytes, bytes.count)
        try check(size > 0 && input.count + size <= limit)
        if let end = bytes[..<size].firstIndex(of: 10) {
            try check(end == size - 1)
            input.append(contentsOf: bytes[..<end])
            return input
        }
        input.append(contentsOf: bytes[..<size])
    }
    throw Failure.refused
}
func sendRow(_ fd: Int32, _ value: Row) throws {
    var data = try JSONSerialization.data(withJSONObject: value)
    data.append(10)
    try data.withUnsafeBytes { raw in
        var offset = 0
        while offset < raw.count {
            let n = Darwin.write(fd, raw.baseAddress!.advanced(by: offset), raw.count - offset)
            try check(n > 0)
            offset += n
        }
    }
}
final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
// Store only reconciliation metadata, even when the host socket is gone.
func receiptFile(_ call: String) throws -> URL {
    try check(UUID(uuidString: call)?.uuidString.lowercased() == call)
    let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/SuperJarvisVault/receipts")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    return dir.appendingPathComponent(call)
}
func forward(_ fd: Int32, _ id: String, _ message: Row) throws {
    guard let body = message["body"] as? Row, let model = body["model"] as? String,
          ["deepseek-flash", "deepseek-v4-pro"].contains(model), body["messages"] is [Row] else { throw Failure.refused }
    guard let call = message["call"] as? String else { throw Failure.refused }
    let url = try receiptFile(call)
    try check(!FileManager.default.fileExists(atPath: url.path))
    let value = try secret(id)
    let settings = URLSessionConfiguration.ephemeral
    settings.httpCookieStorage = nil
    settings.urlCache = nil
    settings.urlCredentialStorage = nil
    settings.connectionProxyDictionary = [:]
    settings.timeoutIntervalForResource = 50
    let session = URLSession(configuration: settings, delegate: NoRedirect(), delegateQueue: nil)
    var request = URLRequest(url: URL(string: "https://api.deepseek.com/chat/completions")!)
    request.httpMethod = "POST"
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    request.setValue("Bearer " + value, forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    try sendRow(fd, ["ready": true])
    let command = try readLineFrom(fd, limit: 64)
    guard let text = String(data: command, encoding: .utf8), let deadline = Double(text), deadline.isFinite else { throw Failure.refused }
    let launch = DispatchSemaphore(value: 0)
    dispatchLock.lock()
    defer { dispatchLock.unlock() }
    try check(!retiring)
    requests.enter()
    let task = session.dataTask(with: request) { data, response, error in
        launch.wait()
        defer { close(fd); session.finishTasksAndInvalidate(); requests.leave() }
        guard error == nil, let http = response as? HTTPURLResponse, http.statusCode == 200,
              let bytes = data, bytes.count <= 524288,
              let result = try? JSONSerialization.jsonObject(with: bytes) as? Row,
              let compact = try? JSONSerialization.data(withJSONObject: result, options: .withoutEscapingSlashes),
              compact.range(of: Data(value.utf8)) == nil else {
            try? sendRow(fd, ["ok": false]); return
        }
        if let rid = result["id"] as? String, rid.range(of: "^[a-zA-Z0-9._:-]{1,160}$", options: .regularExpression) != nil,
           result["model"] as? String == model, let usage = result["usage"] as? Row,
           let input = usage["prompt_tokens"] as? Int, let output = usage["completion_tokens"] as? Int,
           let total = usage["total_tokens"] as? Int {
            let proof: Row = ["id": rid, "call": call, "model": model, "usage":
                ["prompt_tokens": input, "completion_tokens": output, "total_tokens": total]]
            try? JSONSerialization.data(withJSONObject: proof).write(to: url, options: .atomic)
        }
        try? sendRow(fd, ["ok": true, "result": result])
    }
    // A commit authorizes only immediate dispatch. Signal launch before the
    // host releases its revocation lock. No network response is awaited there.
    let remaining = deadline - Date().timeIntervalSince1970 * 1000
    guard connected(fd) && remaining > 0 && remaining <= 300 else {
        task.cancel()
        launch.signal()
        return
    }
    task.resume()
    var started: UInt8 = 1
    _ = Darwin.write(fd, &started, 1)
    launch.signal()
}
func handle(_ fd: Int32) {
    var asynchronous = false
    defer { if !asynchronous { close(fd) } }
    do {
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        let input = try readLineFrom(fd, limit: 1048576)
        guard let message = try JSONSerialization.jsonObject(with: input) as? Row,
              let id = message["id"] as? String, let uuid = UUID(uuidString: id), uuid.uuidString.lowercased() == id,
              let action = message["action"] as? String else { throw Failure.refused }
        switch action {
        case "create":
            guard let name = message["project"] as? String,
                  name.range(of: "^[a-z0-9_-]{1,48}$", options: .regularExpression) != nil else { throw Failure.refused }
            try store(id, name, fd)
        case "remove":
            lifecycle.lock()
            defer { lifecycle.unlock() }
            let status = SecItemDelete(item(id) as CFDictionary)
            try check(status == errSecSuccess || status == errSecItemNotFound)
        case "status": _ = try secret(id)
        case "receipt":
            let url = try receiptFile(id)
            if !FileManager.default.fileExists(atPath: url.path) {
                try sendRow(fd, ["ok": true, "result": NSNull()])
            } else {
                let data = try Data(contentsOf: url)
                let proof = try JSONSerialization.jsonObject(with: data)
                try sendRow(fd, ["ok": true, "result": proof])
            }
            return
        case "request":
            try forward(fd, id, message)
            asynchronous = true
            return
        default: throw Failure.refused
        }
        try sendRow(fd, ["ok": true])
    } catch Failure.cancelled { try? sendRow(fd, ["cancelled": true]) }
    catch { try? sendRow(fd, ["ok": false]) }
}
func serve() throws {
    let args = CommandLine.arguments
    guard args.count == 4, let user = uid_t(args[1]), user != getuid(), getuid() != 0,
          let pid = pid_t(args[2]), pid > 1, args[3].hasPrefix("/"), args[3].utf8.count < 104 else { throw Failure.refused }
    let path = args[3]
    let folder = (path as NSString).deletingLastPathComponent
    var info = stat()
    try check(lstat(folder, &info) == 0 && info.st_uid == getuid() && (info.st_mode & 0o022) == 0 &&
        (info.st_mode & S_IFMT) == S_IFDIR && (folder as NSString).resolvingSymlinksInPath == folder)
    signal(SIGPIPE, SIG_IGN)
    let server = socket(AF_UNIX, SOCK_STREAM, 0)
    try check(server >= 0)
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: path.utf8) }
    let status = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    try check(status == 0)
    try check(chmod(path, 0o666) == 0 && listen(server, 16) == 0)
    let monitor = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .global())
    monitor.setEventHandler {
        dispatchLock.lock()
        retiring = true
        unlink(path)
        shutdown(server, SHUT_RDWR)
        close(server)
        dispatchLock.unlock()
        // Already launched requests may still supply a durable usage receipt.
        _ = requests.wait(timeout: .now() + 60)
        exit(0)
    }
    monitor.resume()
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    DispatchQueue.global().async {
        while true {
            let fd = accept(server, nil, nil)
            if fd < 0 { if errno == EINTR { continue }; return }
            var peer: pid_t = 0, len = socklen_t(MemoryLayout<pid_t>.size)
            var uid: uid_t = 0, gid: gid_t = 0
            guard getpeereid(fd, &uid, &gid) == 0, uid == user,
                getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer, &len) == 0, peer == pid else {
                close(fd); continue
            }
            DispatchQueue.global().async { handle(fd) }
        }
    }
    withExtendedLifetime(monitor) { app.run() }
}
do { try serve() } catch { fputs("Vault unavailable. Check service identity, socket and paired host.\n", stderr); exit(1) }
