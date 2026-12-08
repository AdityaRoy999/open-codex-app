import CryptoKit
import UIKit
import UserNotifications
import WebKit

// Install the delegate before a notification can launch the app. This is local
// delivery only: a suspended WKWebView cannot observe new server completions.
@MainActor
final class CodexAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = CodexNotifications.shared
        return true
    }
}

private struct CodexNotificationOrigin: Equatable {
    let scheme: String
    let host: String
    let port: Int

    init?(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let rawHost = url.host?.lowercased(), !rawHost.isEmpty, rawHost.utf8.count <= 253 else { return nil }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        self.scheme = scheme
        self.host = host
        self.port = url.port ?? (scheme == "https" ? 443 : 80)
        guard (1...65535).contains(port) else { return nil }
    }

    // No path, pairing token, credentials, or other URL query data is retained.
    var key: String { "\(scheme)://\(host.contains(":") ? "[\(host)]" : host):\(port)" }

    func matches(_ securityOrigin: WKSecurityOrigin) -> Bool {
        let sourceScheme = securityOrigin.protocol.lowercased()
        let sourcePort = securityOrigin.port == 0 ? (sourceScheme == "https" ? 443 : 80) : securityOrigin.port
        let sourceHost = securityOrigin.host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        return scheme == sourceScheme && host == sourceHost && port == sourcePort
    }
}

private struct CodexCompletion {
    let threadID: String
    let turnID: String
    let title: String
    let body: String

    init?(_ payload: [String: Any]) {
        guard payload.count <= 8, payload["action"] as? String == "completed",
              let threadID = payload["threadId"] as? String, Self.validID(threadID),
              let turnID = payload["turnId"] as? String, Self.validID(turnID),
              let status = payload["status"] as? String, ["completed", "failed"].contains(status),
              let title = Self.text(payload["title"], limit: 120),
              let body = Self.text(payload["body"], limit: 300) else { return nil }
        self.threadID = threadID
        self.turnID = turnID
        self.title = title
        self.body = body
    }

    static func validID(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf8.count <= 200 else { return false }
        return value.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
                || $0 == 45 || $0 == 46 || $0 == 58 || $0 == 95
        }
    }

    private static func text(_ raw: Any?, limit: Int) -> String? {
        guard let value = raw as? String, value.utf8.count <= 4096 else { return nil }
        let cleaned = value.components(separatedBy: .controlCharacters).joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        return String(cleaned.prefix(limit))
    }

    static func identifier(origin: String, threadID: String, turnID: String) -> String {
        "codex.completion." + digest([origin, threadID, turnID])
    }

    static func digest(_ parts: [String]) -> String {
        // Length prefixes prevent collisions from separators inside IDs.
        let data = Data(parts.map { "\($0.utf8.count):\($0)" }.joined().utf8)
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

private struct CodexNotificationRoute: Equatable {
    let eventID: String
    let origin: String
    let threadID: String

    init(origin: String, threadID: String) {
        self.eventID = UUID().uuidString
        self.origin = origin
        self.threadID = threadID
    }

    init?(_ saved: [String: String]) {
        guard let eventID = saved["eventID"], UUID(uuidString: eventID) != nil,
              let origin = saved["origin"], origin.utf8.count <= 320,
              let url = URL(string: origin), CodexNotificationOrigin(url)?.key == origin,
              let threadID = saved["threadID"], CodexCompletion.validID(threadID) else { return nil }
        self.eventID = eventID
        self.origin = origin
        self.threadID = threadID
    }

    var saved: [String: String] { ["eventID": eventID, "origin": origin, "threadID": threadID] }
}

// All mutable state is confined to the main queue. Notification-center callbacks
// may arrive on a background queue and always hop back before touching it.
@MainActor
final class CodexNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = CodexNotifications()
    private static let recentKey = "codex_native_recent_completions_v1"
    private static let routeKey = "codex_native_pending_notification_v1"
    private let center = UNUserNotificationCenter.current()
    private let defaults = UserDefaults.standard
    private weak var webView: WKWebView?
    private var origin: CodexNotificationOrigin?
    private var pageRevision = UUID()
    private var frontendReady = false
    private var permissionRequestInFlight = false
    private var permissionRevision = UUID()
    private var pendingRoute: CodexNotificationRoute?
    private var navigationInFlight: UUID?
    private var scheduling = Set<String>()
    private var recent: [String]

    private override init() {
        recent = Array((UserDefaults.standard.stringArray(forKey: CodexNotifications.recentKey) ?? [])
            .filter { $0.hasPrefix("codex.completion.") && $0.utf8.count <= 100 }.suffix(512))
        if let saved = UserDefaults.standard.dictionary(forKey: CodexNotifications.routeKey) as? [String: String] {
            pendingRoute = CodexNotificationRoute(saved)
        }
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(becameActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    func attach(to webView: WKWebView, serverURL: URL) {
        self.webView = webView
        origin = CodexNotificationOrigin(serverURL)
        pageStarted(in: webView)
    }

    func detach(from webView: WKWebView) {
        guard self.webView === webView else { return }
        pageStarted(in: webView)
        self.webView = nil
        origin = nil
    }

    func pageStarted(in webView: WKWebView) {
        guard self.webView === webView else { return }
        pageRevision = UUID()
        frontendReady = false
        navigationInFlight = nil
        permissionRevision = UUID()
    }

    func pageFinished(in webView: WKWebView) {
        guard self.webView === webView else { return }
        // Document loading can finish before authentication, data loading, and
        // initial chat selection. Only the frontend's status handshake is ready.
        publishStatus()
        openPendingRoute()
    }

    private func isTrusted(_ webView: WKWebView) -> Bool {
        guard self.webView === webView, let url = webView.url,
              let current = CodexNotificationOrigin(url), let origin = origin else { return false }
        return origin == current
    }

    func receive(_ message: WKScriptMessage) {
        guard message.name == "codexNotifications", message.frameInfo.isMainFrame,
              let webView = message.webView, isTrusted(webView),
              let origin = origin, origin.matches(message.frameInfo.securityOrigin),
              let sourceURL = message.frameInfo.request.url, CodexNotificationOrigin(sourceURL) == origin,
              let payload = message.body as? [String: Any], payload.count <= 8,
              let action = payload["action"] as? String else { return }
        switch action {
        case "status":
            // Contract: send this at the end of initApp(), after awaiting auth,
            // data, and initial chat selection. Permission snapshots never set it.
            frontendReady = true
            publishStatus()
            openPendingRoute()
        case "requestPermission":
            // Only the frontend's explicit Enable menu click sends this action.
            requestPermission()
        case "completed":
            guard let completion = CodexCompletion(payload) else { return }
            schedule(completion, origin: origin, webView: webView)
        default:
            break
        }
    }

    private func requestPermission() {
        guard !permissionRequestInFlight, let webView = webView, isTrusted(webView),
              UIApplication.shared.applicationState == .active else { return }
        permissionRequestInFlight = true
        permissionRevision = UUID()
        let requestRevision = permissionRevision
        let revision = pageRevision
        center.getNotificationSettings { [weak self] settings in
            DispatchQueue.main.async {
                guard let self = self else { return }
                guard settings.authorizationStatus == .notDetermined,
                      self.permissionRevision == requestRevision, self.pageRevision == revision,
                      let currentWebView = self.webView, self.isTrusted(currentWebView),
                      UIApplication.shared.applicationState == .active else {
                    self.permissionRequestInFlight = false
                    self.publishStatus()
                    return
                }
                self.center.requestAuthorization(options: [.alert, .sound]) { _, _ in
                    DispatchQueue.main.async {
                        self.permissionRequestInFlight = false
                        self.publishStatus()
                    }
                }
            }
        }
    }

    nonisolated private static func permission(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .authorized, .provisional, .ephemeral: return "granted"
        case .denied: return "denied"
        case .notDetermined: return "default"
        @unknown default: return "default"
        }
    }

    private func publishStatus() {
        // Do not disable the frontend's opt-in with a stale/default status
        // while the system permission prompt is still waiting for the user.
        guard !permissionRequestInFlight, let webView = webView, isTrusted(webView) else { return }
        let revision = pageRevision
        let permissionRevision = self.permissionRevision
        center.getNotificationSettings { [weak self, weak webView] settings in
            let permission = Self.permission(settings.authorizationStatus)
            DispatchQueue.main.async {
                guard let self = self, let webView = webView,
                      !self.permissionRequestInFlight, self.permissionRevision == permissionRevision,
                      self.pageRevision == revision, self.isTrusted(webView) else { return }
                webView.callAsyncJavaScript("window.codexNativeNotificationStatus?.({permission, supported: true});", arguments: ["permission": permission], in: nil, in: .page, completionHandler: nil)
            }
        }
    }

    private func schedule(_ completion: CodexCompletion, origin: CodexNotificationOrigin, webView: WKWebView) {
        let identifier = CodexCompletion.identifier(origin: origin.key, threadID: completion.threadID, turnID: completion.turnID)
        guard !recent.contains(identifier), scheduling.count < 64, scheduling.insert(identifier).inserted else { return }
        let revision = pageRevision
        // This never asks permission. The frontend emits completed only while
        // the user has opted in; native validates every message independently.
        center.getNotificationSettings { [weak self, weak webView] settings in
            let granted = Self.permission(settings.authorizationStatus) == "granted"
            DispatchQueue.main.async {
                guard let self = self else { return }
                guard granted, let webView = webView, self.pageRevision == revision,
                      self.isTrusted(webView), self.origin == origin else {
                    self.scheduling.remove(identifier)
                    return
                }
                let content = UNMutableNotificationContent()
                content.title = completion.title
                content.body = completion.body
                content.sound = .default
                content.threadIdentifier = "codex.thread." + CodexCompletion.digest([origin.key, completion.threadID])
                content.userInfo = ["codexOrigin": origin.key, "codexThreadId": completion.threadID, "codexTurnId": completion.turnID]
                let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
                self.center.add(request) { [weak self] error in
                    DispatchQueue.main.async {
                        guard let self = self else { return }
                        self.scheduling.remove(identifier)
                        guard error == nil else { return }
                        self.recent.append(identifier)
                        self.recent = Array(self.recent.suffix(512))
                        self.defaults.set(self.recent, forKey: Self.recentKey)
                    }
                }
            }
        }
    }

    @objc private func becameActive() {
        publishStatus()
        openPendingRoute()
    }

    private func openPendingRoute() {
        guard frontendReady, navigationInFlight == nil,
              UIApplication.shared.applicationState == .active,
              let route = pendingRoute, route.origin == origin?.key,
              let webView = webView, isTrusted(webView), !webView.isLoading else { return }
        let revision = pageRevision
        let attempt = UUID()
        navigationInFlight = attempt
        webView.callAsyncJavaScript("""
            if (document.readyState !== 'complete' || typeof window.codexOpenNotificationThread !== 'function') return false;
            const result = await window.codexOpenNotificationThread(threadId);
            return result !== false;
            """, arguments: ["threadId": route.threadID], in: nil, in: .page) { [weak self, weak webView] result in
                guard let self = self, let webView = webView,
                      self.navigationInFlight == attempt else { return }
                self.navigationInFlight = nil
                guard self.pageRevision == revision, self.isTrusted(webView) else { return }
                if case .success(let value) = result, value as? Bool == true, self.pendingRoute == route {
                    self.pendingRoute = nil
                    self.defaults.removeObject(forKey: Self.routeKey)
                }
                // Another tap can replace the route while JS is awaiting I/O.
                if let pending = self.pendingRoute, pending != route { self.openPendingRoute() }
            }
    }

    nonisolated private static func route(from request: UNNotificationRequest) -> CodexNotificationRoute? {
        let info = request.content.userInfo
        guard let origin = info["codexOrigin"] as? String, origin.utf8.count <= 320,
              let url = URL(string: origin), CodexNotificationOrigin(url)?.key == origin,
              let threadID = info["codexThreadId"] as? String, CodexCompletion.validID(threadID),
              let turnID = info["codexTurnId"] as? String, CodexCompletion.validID(turnID),
              request.identifier == CodexCompletion.identifier(origin: origin, threadID: threadID, turnID: turnID) else { return nil }
        return CodexNotificationRoute(origin: origin, threadID: threadID)
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler(Self.route(from: notification.request) == nil ? [] : [.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let route = Self.route(from: response.notification.request) else {
            completionHandler()
            return
        }
        DispatchQueue.main.async {
            self.pendingRoute = route
            self.defaults.set(route.saved, forKey: Self.routeKey)
            self.openPendingRoute()
            completionHandler()
        }
    }
}
