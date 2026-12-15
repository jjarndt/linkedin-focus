import AppKit
import WebKit

// Navigate a real WebKit document, with a fresh data store and no visible window.
final class Navigation: NSObject, WKNavigationDelegate {
    var pages = CommandLine.arguments.dropFirst()

    func next(_ view: WKWebView) {
        guard let page = pages.popFirst() else { exit(0) }
        view.load(URLRequest(url: URL(string: page)!))
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        if view.url?.path == "/target" {
            next(view)
        } else {
            view.evaluateJavaScript("document.querySelector('a').click()")
        }
    }
}

_ = NSApplication.shared
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: .zero, configuration: config)
let navigation = Navigation()
view.navigationDelegate = navigation
navigation.next(view)
RunLoop.main.run()
