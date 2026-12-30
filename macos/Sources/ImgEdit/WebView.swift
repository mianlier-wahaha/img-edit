import SwiftUI
import WebKit
import UniformTypeIdentifiers

struct WebView: NSViewRepresentable {
    @ObservedObject var model: AppModel

    func makeCoordinator() -> Coordinator { Coordinator(model: model) }

    func makeNSView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.userContentController.add(context.coordinator, name: "imgeditExport")
        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.navigationDelegate = context.coordinator
        wv.uiDelegate = context.coordinator
        wv.allowsBackForwardNavigationGestures = false
        wv.underPageBackgroundColor = .white
        if #available(macOS 13.3, *) { wv.isInspectable = true }
        model.webView = wv
        context.coordinator.webView = wv
        if let url = URL(string: "http://127.0.0.1:\(BackendManager.port)/") {
            wv.load(URLRequest(url: url))
        }
        return wv
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
        let model: AppModel
        weak var webView: WKWebView?

        init(model: AppModel) { self.model = model }

        // MARK: 文件选择（<input type="file"> → 系统打开面板）
        func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
            let panel = NSOpenPanel()
            panel.title = "选择图片"
            panel.allowsMultipleSelection = parameters.allowsMultipleSelection
            panel.canChooseDirectories = parameters.allowsDirectories
            panel.canChooseFiles = true
            panel.allowedContentTypes = [.image]
            panel.begin { resp in
                completionHandler(resp == .OK ? panel.urls : nil)
            }
        }

        // MARK: 导航策略：只允许本机服务，外链走系统浏览器
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = navigationAction.request.url else { decisionHandler(.allow); return }
            if navigationAction.shouldPerformDownload { decisionHandler(.download); return }
            if url.scheme == "about" || url.scheme == "data" || url.host == "127.0.0.1" || url.host == "localhost" {
                decisionHandler(.allow)
                return
            }
            decisionHandler(.cancel)
            NSWorkspace.shared.open(url)
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                     decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            if navigationResponse.canShowMIMEType { decisionHandler(.allow) } else { decisionHandler(.download) }
        }

        // MARK: 下载（<a download> 等）
        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            download.delegate = self
        }
        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
            download.delegate = self
        }
        func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                      suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
            let panel = NSSavePanel()
            panel.title = "保存导出图片"
            panel.nameFieldStringValue = suggestedFilename.isEmpty ? "导出.png" : suggestedFilename
            panel.begin { resp in
                completionHandler(resp == .OK ? panel.url : nil)
            }
        }
        func downloadDidFinish(_ download: WKDownload) {}
        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {}

        // MARK: 原生导出桥（window.webkit.messageHandlers.imgeditExport）
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "imgeditExport",
                  let dict = message.body as? [String: Any],
                  let dataUrl = dict["dataUrl"] as? String,
                  let name = dict["name"] as? String else { return }
            let b64 = dataUrl.components(separatedBy: ",").last ?? ""
            guard let data = Data(base64Encoded: b64) else { return }
            let panel = NSSavePanel()
            panel.title = "保存导出的 PNG"
            panel.nameFieldStringValue = name
            panel.allowedContentTypes = [.png]
            panel.begin { resp in
                guard resp == .OK, let url = panel.url else { return }
                do { try data.write(to: url) } catch {
                    NSAlert(error: error).runModal()
                }
            }
        }

        // MARK: JS 弹窗（兜底，避免 WKWebView 默认不显示 alert）
        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            let alert = NSAlert()
            alert.messageText = "图改匠"
            alert.informativeText = message
            alert.addButton(withTitle: "好")
            alert.runModal()
            completionHandler()
        }
    }
}
