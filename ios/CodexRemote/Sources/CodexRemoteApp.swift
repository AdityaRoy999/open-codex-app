import AVFoundation
import SafariServices
import SwiftUI
import UIKit
import WebKit

@main
struct CodexRemoteApp: App {
    @UIApplicationDelegateAdaptor(CodexAppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            ContentView()
                .preferredColorScheme(.dark)
        }
    }
}

final class ServerConfig: ObservableObject {
    private let key = "codex_remote_server_url"
    @Published var savedURL: String {
        didSet {
            UserDefaults.standard.set(savedURL, forKey: key)
        }
    }
    @Published var reloadNonce: UUID = UUID()

    init() {
        self.savedURL = UserDefaults.standard.string(forKey: "codex_remote_server_url") ?? ""
    }

    static func serverURL(from raw: String) -> URL? {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, cleaned.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }
        if !cleaned.contains("://") {
            cleaned = "http://" + cleaned
        }
        guard let parts = URLComponents(string: cleaned),
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = parts.host, !host.isEmpty,
              parts.port.map({ (1...65535).contains($0) }) ?? true,
              let url = parts.url else { return nil }
        return url
    }

    @discardableResult
    func connect(to raw: String) -> Bool {
        guard let url = Self.serverURL(from: raw) else { return false }
        savedURL = url.absoluteString
        reloadNonce = UUID()
        return true
    }
}

struct ContentView: View {
    @StateObject private var config = ServerConfig()
    @State private var urlDraft: String = ""
    @State private var showSetupSheet: Bool = false
    @State private var showQRScanner: Bool = false
    @State private var loadError: String? = nil
    @State private var setupError: String? = nil
    @State private var scannedURL: String? = nil

    private var activeURL: URL? {
        ServerConfig.serverURL(from: config.savedURL)
    }

    var body: some View {
        ZStack {
            Color(red: 18/255, green: 18/255, blue: 21/255)
                .ignoresSafeArea()

            if let target = activeURL {
                CodexWebView(url: target, nonce: config.reloadNonce) { err in
                    loadError = err
                } onOpenSettings: {
                    openSettings()
                }
                // The page owns device safe-area padding; keep SwiftUI keyboard avoidance.
                .ignoresSafeArea(.container, edges: .all)
            } else {
                ScrollView { connectCard }
            }

            if let err = loadError, activeURL != nil {
                VStack(spacing: 12) {
                    Text("Connection Issue")
                        .font(.headline)
                        .foregroundColor(.white)
                    Text(err)
                        .font(.caption)
                        .foregroundColor(.gray)
                        .multilineTextAlignment(.center)
                    HStack(spacing: 10) {
                        Button("Retry") {
                            loadError = nil
                            config.reloadNonce = UUID()
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.large)
                        .tint(.white)
                        .foregroundColor(.black)

                        Button("Change URL") {
                            openSettings()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.large)
                    }
                }
                .padding(20)
                .background(Color(red: 27/255, green: 27/255, blue: 33/255))
                .cornerRadius(16)
                .padding(24)
            }
        }
        .sheet(isPresented: $showSetupSheet) {
            NavigationView {
                ZStack {
                    Color(red: 18/255, green: 18/255, blue: 21/255).ignoresSafeArea()
                    ScrollView { connectCard }
                }
                .navigationTitle("Codex Host")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { showSetupSheet = false }
                    }
                }
            }
            .navigationViewStyle(.stack)
            .preferredColorScheme(.dark)
        }
        .onAppear {
            urlDraft = config.savedURL
        }
    }

    private func openSettings() {
        urlDraft = config.savedURL
        setupError = nil
        showSetupSheet = true
    }

    private func connect() {
        guard config.connect(to: urlDraft) else {
            setupError = "Enter a valid HTTP or HTTPS server URL, including its host and port if needed."
            return
        }
        setupError = nil
        loadError = nil
        showSetupSheet = false
    }

    private var connectCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 6) {
                Text("Codex Remote")
                    .font(.title2.bold())
                    .foregroundColor(.white)
                Text("Scan the QR code from your PC pairing dialog or enter your Wi-Fi / 4G Tunnel URL.")
                    .font(.subheadline)
                    .foregroundColor(.gray)
            }

            Text("Server URL")
                .font(.subheadline.weight(.semibold))

            TextField("http://192.168.1.10:8787", text: $urlDraft)
                .keyboardType(.URL)
                .autocapitalization(.none)
                .disableAutocorrection(true)
                .submitLabel(.go)
                .onSubmit { connect() }
                .accessibilityLabel("Server URL")
                .padding(12)
                .background(Color(red: 28/255, green: 28/255, blue: 35/255))
                .cornerRadius(12)
                .foregroundColor(.white)
                .font(.system(.body, design: .monospaced))

            if let error = setupError {
                Text(error)
                    .font(.subheadline)
                    .foregroundColor(.red)
                    .accessibilityLabel("Invalid server URL. " + error)
            }

            Button {
                connect()
            } label: {
                Text("Connect")
                    .font(.headline)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(Color.white)
                    .foregroundColor(.black)
                    .cornerRadius(12)
            }
            .disabled(urlDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

            Button {
                showQRScanner = true
            } label: {
                Label("Scan Pairing QR Code", systemImage: "qrcode.viewfinder")
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(Color(red: 35/255, green: 35/255, blue: 42/255))
                    .foregroundColor(.white)
                    .cornerRadius(12)
            }
        }
        .padding(22)
        .background(Color(red: 24/255, green: 24/255, blue: 29/255))
        .cornerRadius(20)
        .frame(maxWidth: 520)
        .padding(20)
        // Present from the visible card, including when it is already in the host sheet.
        .sheet(isPresented: $showQRScanner, onDismiss: {
            guard let scanned = scannedURL else { return }
            scannedURL = nil
            urlDraft = scanned
            connect()
        }) {
            QRScannerSheet { scanned in
                scannedURL = scanned
                showQRScanner = false
            } onCancel: {
                showQRScanner = false
            }
        }
    }
}

struct CodexWebView: UIViewRepresentable {
    private static let settingsHandler = "codexHostSettings"
    private static let notificationsHandler = "codexNotifications"
    let url: URL
    let nonce: UUID
    let onError: (String?) -> Void
    let onOpenSettings: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.ignoresViewportScaleLimits = true
        cfg.userContentController.add(context.coordinator, name: Self.settingsHandler)
        cfg.userContentController.add(context.coordinator, name: Self.notificationsHandler)
        // Let the page distinguish this layout from older, safe-area-constrained hosts.
        cfg.userContentController.addUserScript(WKUserScript(source: """
            window.__codexNativeLayout = Object.freeze({
                version: 1,
                edgeToEdge: true,
                safeAreaOwner: 'web'
            });
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.userContentController.addUserScript(WKUserScript(source: """
            (() => {
                const button = document.getElementById('native-host-settings');
                if (button) button.style.display = 'flex';
            })();
            """, injectionTime: .atDocumentEnd, forMainFrameOnly: true))

        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.isOpaque = false
        wv.backgroundColor = UIColor(red: 18/255, green: 18/255, blue: 21/255, alpha: 1)
        wv.scrollView.backgroundColor = wv.backgroundColor
        // Avoid adding native device insets on top of the page's env(safe-area-inset-*).
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.scrollView.contentInset = .zero
        wv.scrollView.automaticallyAdjustsScrollIndicatorInsets = false
        wv.scrollView.scrollIndicatorInsets = .zero
        wv.scrollView.bounces = true
        wv.scrollView.keyboardDismissMode = .interactive
        wv.allowsBackForwardNavigationGestures = true
        wv.navigationDelegate = context.coordinator
        wv.uiDelegate = context.coordinator
        context.coordinator.lastNonce = nonce
        CodexNotifications.shared.attach(to: wv, serverURL: url)
        wv.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
        return wv
    }

    func updateUIView(_ wv: WKWebView, context: Context) {
        context.coordinator.parent = self
        if context.coordinator.lastNonce != nonce {
            context.coordinator.lastNonce = nonce
            CodexNotifications.shared.attach(to: wv, serverURL: url)
            wv.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
        }
    }

    static func dismantleUIView(_ wv: WKWebView, coordinator: Coordinator) {
        wv.configuration.userContentController.removeScriptMessageHandler(forName: settingsHandler)
        wv.configuration.userContentController.removeScriptMessageHandler(forName: notificationsHandler)
        CodexNotifications.shared.detach(from: wv)
        coordinator.cancelDialog()
        wv.navigationDelegate = nil
        wv.uiDelegate = nil
        wv.stopLoading()
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var parent: CodexWebView
        var lastNonce: UUID?
        private var pendingDialogCancellation: (() -> Void)?
        private weak var activeDialog: UIAlertController?

        init(_ parent: CodexWebView) {
            self.parent = parent
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            if message.name == CodexWebView.notificationsHandler {
                CodexNotifications.shared.receive(message)
                return
            }
            guard message.name == CodexWebView.settingsHandler,
                  message.body as? String == "open",
                  message.frameInfo.isMainFrame,
                  let source = message.frameInfo.request.url,
                  let currentURL = message.webView?.url,
                  sameOrigin(source, currentURL) else { return }
            parent.onOpenSettings()
        }

        private func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
            func port(_ url: URL) -> Int { url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80) }
            return lhs.scheme?.lowercased() == rhs.scheme?.lowercased()
                && lhs.host?.lowercased() == rhs.host?.lowercased()
                && port(lhs) == port(rhs)
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            CodexNotifications.shared.pageStarted(in: webView)
            parent.onError(nil)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            CodexNotifications.shared.pageFinished(in: webView)
            parent.onError(nil)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            report(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            report(error)
        }

        private func report(_ error: Error) {
            let failure = error as NSError
            // A new load or a cancelled file/link action can cancel the previous navigation.
            guard !(failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled) else { return }
            parent.onError(error.localizedDescription)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            CodexNotifications.shared.pageStarted(in: webView)
            cancelDialog()
            parent.onError("The page stopped responding. Retry to reconnect to your server.")
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            if navigationResponse.isForMainFrame,
               let response = navigationResponse.response as? HTTPURLResponse,
               response.statusCode >= 400 {
                parent.onError("The server returned HTTP \(response.statusCode). Retry or check the server URL.")
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if navigationAction.targetFrame == nil, let extURL = navigationAction.request.url {
                let scheme = extURL.scheme?.lowercased() ?? ""
                if ["http", "https"].contains(scheme), let presenter = presenter(for: webView) {
                    presenter.present(SFSafariViewController(url: extURL), animated: true)
                } else if navigationAction.navigationType == .linkActivated,
                          ["mailto", "tel", "sms"].contains(scheme) {
                    UIApplication.shared.open(extURL, options: [:], completionHandler: nil)
                }
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            presentDialog(in: webView, title: "Codex Remote", message: message, allowsCancel: false) { _, _ in completionHandler() }
        }

        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            presentDialog(in: webView, title: "Confirm", message: message, allowsCancel: true) { accepted, _ in
                completionHandler(accepted)
            }
        }

        func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
            presentDialog(in: webView, title: "Codex Remote", message: prompt, allowsCancel: true, textInput: defaultText ?? "") { accepted, text in
                completionHandler(accepted ? text : nil)
            }
        }

        private func presenter(for webView: WKWebView) -> UIViewController? {
            guard let window = webView.window,
                  window.windowScene?.activationState == .foregroundActive,
                  var controller = window.rootViewController else { return nil }
            while let presented = controller.presentedViewController {
                controller = presented
            }
            guard controller.viewIfLoaded?.window != nil,
                  !controller.isBeingDismissed, !controller.isBeingPresented,
                  !(controller is UIAlertController) else { return nil }
            return controller
        }

        func cancelDialog() {
            let cancellation = pendingDialogCancellation
            pendingDialogCancellation = nil
            activeDialog?.dismiss(animated: false)
            activeDialog = nil
            cancellation?()
        }

        private func presentDialog(in webView: WKWebView, title: String, message: String, allowsCancel: Bool, textInput: String? = nil, completion: @escaping (Bool, String?) -> Void) {
            guard pendingDialogCancellation == nil, let presenter = presenter(for: webView) else {
                completion(false, nil)
                return
            }
            let ac = UIAlertController(title: title, message: message, preferredStyle: .alert)
            if let text = textInput {
                ac.addTextField { $0.text = text }
            }
            pendingDialogCancellation = { completion(false, nil) }
            activeDialog = ac
            let finish: (Bool) -> Void = { [weak self, weak ac] accepted in
                guard let self = self, self.pendingDialogCancellation != nil else { return }
                self.pendingDialogCancellation = nil
                self.activeDialog = nil
                completion(accepted, ac?.textFields?.first?.text)
            }
            if allowsCancel {
                ac.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in finish(false) })
            }
            ac.addAction(UIAlertAction(title: allowsCancel ? "Confirm" : "OK", style: .default) { _ in finish(true) })
            presenter.present(ac, animated: true)
        }
    }
}

struct QRScannerSheet: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    let onCancel: () -> Void

    func makeUIViewController(context: Context) -> QRScannerController {
        let vc = QRScannerController()
        vc.onCode = onCode
        vc.onCancel = onCancel
        return vc
    }

    func updateUIViewController(_ uiViewController: QRScannerController, context: Context) {}
}

final class QRScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Void)?
    var onCancel: (() -> Void)?
    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "codex.qr-camera", qos: .userInitiated)
    private var preview: AVCaptureVideoPreviewLayer?
    private var isConfigured = false // Accessed only on sessionQueue.
    private var isVisible = false
    private var didEmit = false
    private let statusLabel = UILabel()
    private let settingsButton = UIButton(type: .system)

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let previewLayer = AVCaptureVideoPreviewLayer(session: session)
        previewLayer.videoGravity = .resizeAspectFill
        view.layer.addSublayer(previewLayer)
        preview = previewLayer

        let closeBtn = UIButton(type: .system)
        closeBtn.setTitle("Cancel", for: .normal)
        closeBtn.tintColor = .white
        closeBtn.backgroundColor = UIColor.black.withAlphaComponent(0.6)
        closeBtn.layer.cornerRadius = 16
        closeBtn.translatesAutoresizingMaskIntoConstraints = false
        closeBtn.addTarget(self, action: #selector(dismissTap), for: .touchUpInside)
        view.addSubview(closeBtn)

        statusLabel.text = "Point your camera at the pairing QR code on your PC."
        statusLabel.font = .preferredFont(forTextStyle: .body)
        statusLabel.adjustsFontForContentSizeCategory = true
        statusLabel.textColor = .white
        statusLabel.numberOfLines = 0
        statusLabel.textAlignment = .center
        settingsButton.setTitle("Open Camera Settings", for: .normal)
        settingsButton.tintColor = .white
        settingsButton.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        settingsButton.titleLabel?.adjustsFontForContentSizeCategory = true
        settingsButton.contentEdgeInsets = UIEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)
        settingsButton.isHidden = true
        settingsButton.addTarget(self, action: #selector(openCameraSettings), for: .touchUpInside)
        let status = UIStackView(arrangedSubviews: [statusLabel, settingsButton])
        status.axis = .vertical
        status.spacing = 12
        status.backgroundColor = UIColor.black.withAlphaComponent(0.7)
        status.layer.cornerRadius = 12
        status.isLayoutMarginsRelativeArrangement = true
        status.layoutMargins = UIEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
        status.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(status)
        NSLayoutConstraint.activate([
            closeBtn.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 20),
            closeBtn.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            closeBtn.widthAnchor.constraint(greaterThanOrEqualToConstant: 88),
            closeBtn.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            status.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 20),
            status.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -20),
            status.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -20)
        ])
        NotificationCenter.default.addObserver(self, selector: #selector(resumeScanning), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        isVisible = true
        resumeScanning()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        isVisible = false
        stopScanning()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
        if let connection = preview?.connection, connection.isVideoOrientationSupported {
            switch view.window?.windowScene?.interfaceOrientation {
            case .portrait: connection.videoOrientation = .portrait
            case .portraitUpsideDown: connection.videoOrientation = .portraitUpsideDown
            case .landscapeLeft: connection.videoOrientation = .landscapeLeft
            case .landscapeRight: connection.videoOrientation = .landscapeRight
            default: break
            }
        }
    }

    @objc private func resumeScanning() {
        guard isVisible, !didEmit else { return }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            settingsButton.isHidden = true
            statusLabel.text = "Point your camera at the pairing QR code on your PC."
            startScanning()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] _ in
                DispatchQueue.main.async { self?.resumeScanning() }
            }
        default:
            statusLabel.text = "Camera access is unavailable. Enable camera access in Settings, or cancel and enter the server URL."
            settingsButton.isHidden = false
        }
    }

    private func startScanning() {
        sessionQueue.async { [self] in
            if !isConfigured {
                guard let device = AVCaptureDevice.default(for: .video),
                      let input = try? AVCaptureDeviceInput(device: device),
                      session.canAddInput(input) else {
                    showCameraError()
                    return
                }
                session.addInput(input)
                let output = AVCaptureMetadataOutput()
                guard session.canAddOutput(output) else {
                    session.removeInput(input)
                    showCameraError()
                    return
                }
                session.addOutput(output)
                guard output.availableMetadataObjectTypes.contains(.qr) else {
                    session.removeOutput(output)
                    session.removeInput(input)
                    showCameraError()
                    return
                }
                output.setMetadataObjectsDelegate(self, queue: .main)
                output.metadataObjectTypes = [.qr]
                isConfigured = true
            }
            if !session.isRunning { session.startRunning() }
        }
    }

    private func showCameraError() {
        DispatchQueue.main.async { [weak self] in
            self?.statusLabel.text = "The camera is unavailable. Cancel to enter the server URL manually."
        }
    }

    private func stopScanning() {
        sessionQueue.async { [session] in
            if session.isRunning { session.stopRunning() }
        }
    }

    @objc private func openCameraSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    @objc private func dismissTap() {
        didEmit = true
        stopScanning()
        onCancel?()
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard isVisible, !didEmit,
              let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let val = obj.stringValue, !val.isEmpty else { return }
        didEmit = true
        stopScanning()
        onCode?(val)
    }
}
