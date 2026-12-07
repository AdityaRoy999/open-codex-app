import AVFoundation
import SafariServices
import SwiftUI
import UIKit
import WebKit

@main
struct CodexRemoteApp: App {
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

    func connect(to raw: String) {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleaned.isEmpty && !cleaned.hasPrefix("http://") && !cleaned.hasPrefix("https://") {
            cleaned = "http://" + cleaned
        }
        guard URL(string: cleaned) != nil else { return }
        savedURL = cleaned
        reloadNonce = UUID()
    }
}

struct ContentView: View {
    @StateObject private var config = ServerConfig()
    @State private var urlDraft: String = ""
    @State private var showSetupSheet: Bool = false
    @State private var showQRScanner: Bool = false
    @State private var loadError: String? = nil

    private var activeURL: URL? {
        URL(string: config.savedURL)
    }

    var body: some View {
        ZStack {
            Color(red: 18/255, green: 18/255, blue: 21/255)
                .ignoresSafeArea()

            if let target = activeURL {
                CodexWebView(url: target, nonce: config.reloadNonce) { err in
                    loadError = err
                } onOpenSettings: {
                    urlDraft = config.savedURL
                    showSetupSheet = true
                }
                .ignoresSafeArea(.container, edges: [])
                .overlay(alignment: .topTrailing) {
                    Button {
                        urlDraft = config.savedURL
                        showSetupSheet = true
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(.white.opacity(0.75))
                            .frame(width: 28, height: 28)
                            .background(Color(white: 0.16).opacity(0.85))
                            .clipShape(Circle())
                    }
                    .padding(.top, 6)
                    .padding(.trailing, 8)
                }
            } else {
                connectCard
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
                        .tint(.white)
                        .foregroundColor(.black)

                        Button("Change URL") {
                            urlDraft = config.savedURL
                            showSetupSheet = true
                        }
                        .buttonStyle(.bordered)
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
                    connectCard
                }
                .navigationTitle("Codex Host")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { showSetupSheet = false }
                    }
                }
            }
            .preferredColorScheme(.dark)
        }
        .sheet(isPresented: $showQRScanner) {
            QRScannerSheet { scanned in
                showQRScanner = false
                urlDraft = scanned
                loadError = nil
                config.connect(to: scanned)
                showSetupSheet = false
            } onCancel: {
                showQRScanner = false
            }
        }
        .onAppear {
            urlDraft = config.savedURL
        }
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

            TextField("http://172.25.253.181:8787", text: $urlDraft)
                .keyboardType(.URL)
                .autocapitalization(.none)
                .disableAutocorrection(true)
                .padding(12)
                .background(Color(red: 28/255, green: 28/255, blue: 35/255))
                .cornerRadius(12)
                .foregroundColor(.white)
                .font(.system(.subheadline, design: .monospaced))

            Button {
                loadError = nil
                config.connect(to: urlDraft)
                showSetupSheet = false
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
        .padding(20)
    }
}

struct CodexWebView: UIViewRepresentable {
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

        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.isOpaque = false
        wv.backgroundColor = UIColor(red: 18/255, green: 18/255, blue: 21/255, alpha: 1)
        wv.scrollView.backgroundColor = wv.backgroundColor
        wv.scrollView.bounces = true
        wv.allowsBackForwardNavigationGestures = true
        wv.navigationDelegate = context.coordinator
        wv.uiDelegate = context.coordinator
        context.coordinator.lastNonce = nonce
        wv.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
        return wv
    }

    func updateUIView(_ wv: WKWebView, context: Context) {
        if context.coordinator.lastNonce != nonce {
            context.coordinator.lastNonce = nonce
            wv.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var parent: CodexWebView
        var lastNonce: UUID?

        init(_ parent: CodexWebView) {
            self.parent = parent
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            DispatchQueue.main.async {
                self.parent.onError(nil)
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            DispatchQueue.main.async {
                self.parent.onError(error.localizedDescription)
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if navigationAction.targetFrame == nil, let extURL = navigationAction.request.url {
                if let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
                   let root = scene.windows.first?.rootViewController {
                    let safari = SFSafariViewController(url: extURL)
                    root.present(safari, animated: true)
                }
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            presentAlert(title: "Codex Remote", message: message, isConfirm: false) { _ in completionHandler() }
        }

        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            presentAlert(title: "Confirm", message: message, isConfirm: true, completion: completionHandler)
        }

        private func presentAlert(title: String, message: String, isConfirm: Bool, completion: @escaping (Bool) -> Void) {
            guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
                  let root = scene.windows.first?.rootViewController else {
                completion(false)
                return
            }
            let ac = UIAlertController(title: title, message: message, preferredStyle: .alert)
            if isConfirm {
                ac.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completion(false) })
                ac.addAction(UIAlertAction(title: "Confirm", style: .default) { _ in completion(true) })
            } else {
                ac.addAction(UIAlertAction(title: "OK", style: .default) { _ in completion(true) })
            }
            root.present(ac, animated: true)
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
    private var session: AVCaptureSession?
    private var didEmit = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let captureSession = AVCaptureSession()
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              captureSession.canAddInput(input) else {
            onCancel?()
            return
        }
        captureSession.addInput(input)

        let output = AVCaptureMetadataOutput()
        if captureSession.canAddOutput(output) {
            captureSession.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
            output.metadataObjectTypes = [.qr]
        }

        let preview = AVCaptureVideoPreviewLayer(session: captureSession)
        preview.frame = view.layer.bounds
        preview.videoGravity = .resizeAspectFill
        view.layer.addSublayer(preview)

        let closeBtn = UIButton(type: .system)
        closeBtn.setTitle("Cancel", for: .normal)
        closeBtn.tintColor = .white
        closeBtn.backgroundColor = UIColor.black.withAlphaComponent(0.6)
        closeBtn.layer.cornerRadius = 16
        closeBtn.frame = CGRect(x: 20, y: 52, width: 88, height: 36)
        closeBtn.addTarget(self, action: #selector(dismissTap), for: .touchUpInside)
        view.addSubview(closeBtn)

        session = captureSession
        DispatchQueue.global(qos: .userInitiated).async {
            captureSession.startRunning()
        }
    }

    @objc private func dismissTap() {
        session?.stopRunning()
        onCancel?()
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !didEmit,
              let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let val = obj.stringValue, !val.isEmpty else { return }
        didEmit = true
        session?.stopRunning()
        onCode?(val)
    }
}
