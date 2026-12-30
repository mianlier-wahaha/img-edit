import SwiftUI
import AppKit
import WebKit

final class AppModel: ObservableObject {
    enum Phase { case starting, ready, failed }

    @Published var phase: Phase = .starting
    @Published var message: String = "正在启动本地服务…"
    @Published var detail: String = ""

    let backend = BackendManager()
    weak var webView: WKWebView?

    func boot() {
        phase = .starting
        message = "正在启动本地服务…"
        detail = ""
        backend.startIfNeeded(progress: { [weak self] m in
            DispatchQueue.main.async { self?.message = m }
        }, done: { [weak self] ok, info in
            guard let self = self else { return }
            if ok {
                self.detail = info
                self.message = "准备就绪"
                self.phase = .ready
            } else {
                self.message = "本地服务未能启动"
                self.detail = info
                self.phase = .failed
            }
        })
    }

    func reload() { webView?.reload() }
    func openInBrowser() {
        NSWorkspace.shared.open(URL(string: "http://127.0.0.1:\(BackendManager.port)/")!)
    }
    func revealProject() {
        if let r = backend.locateRoot() {
            NSWorkspace.shared.open(r)
        } else {
            NSWorkspace.shared.open(FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("WorkBuddy"))
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    var onTerminate: (() -> Void)?
    private var signalSources: [DispatchSourceSignal] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        // 被 kill / pkill 时也确保停掉自己拉起的后端
        for sig in [SIGTERM, SIGINT, SIGHUP] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler { [weak self] in
                self?.onTerminate?()
                exit(0)
            }
            src.resume()
            signalSources.append(src)
        }
    }

    func applicationWillTerminate(_ notification: Notification) { onTerminate?() }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

struct ContentView: View {
    @ObservedObject var model: AppModel
    var delegate: AppDelegate

    var body: some View {
        ZStack {
            if model.phase == .ready {
                WebView(model: model).ignoresSafeArea()
            } else if model.phase == .starting {
                VStack(spacing: 14) {
                    ProgressView().scaleEffect(1.2)
                    Text("图改匠").font(.title2).bold()
                    Text(model.message).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(nsColor: .windowBackgroundColor))
            } else {
                VStack(spacing: 14) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 40)).foregroundStyle(.orange)
                    Text(model.message).font(.headline)
                    ScrollView {
                        Text(model.detail)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxWidth: 720, maxHeight: 180)
                    .padding(10)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    HStack(spacing: 10) {
                        Button("重试") { model.boot() }
                        Button("查看项目目录") { model.revealProject() }
                        Button("在浏览器中打开") { model.openInBrowser() }
                    }
                }
                .padding(40)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(nsColor: .windowBackgroundColor))
            }
        }
        .frame(minWidth: 1080, minHeight: 700)
        .onAppear {
            let m = model
            delegate.onTerminate = { m.backend.terminateOwned() }
            model.boot()
        }
    }
}

@main
struct ImgEditApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var delegate
    @StateObject private var model = AppModel()

    var body: some Scene {
        WindowGroup("图改匠") {
            ContentView(model: model, delegate: delegate)
        }
        .defaultSize(width: 1440, height: 900)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandMenu("视图") {
                Button("刷新页面") { model.reload() }
                    .keyboardShortcut("r", modifiers: .command)
                Button("在浏览器中打开") { model.openInBrowser() }
                Divider()
                Button("查看项目目录") { model.revealProject() }
            }
        }
    }
}
