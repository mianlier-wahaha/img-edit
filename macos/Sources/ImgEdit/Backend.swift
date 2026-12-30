import Foundation

/// 管理本地 Python 后端（uvicorn server.app:app）：
/// - 808 端口已有健康服务则直接复用（不重复启动、不杀用户已有实例）
/// - 否则用项目 .venv/bin/python 后台拉起，日志写 data/app_server.log
/// - App 退出时只终止「自己拉起」的那个子进程
final class BackendManager {
    static let port = 8765
    static let healthURL = URL(string: "http://127.0.0.1:\(port)/api/health")!

    private var process: Process?
    private var logHandle: FileHandle?
    private let lock = NSLock()

    /// 定位图改匠程序目录（需含 .venv/bin/python 与 server/app.py）
    func locateRoot() -> URL? {
        var cands: [URL] = []
        if let env = ProcessInfo.processInfo.environment["IMG_EDIT_HOME"], !env.isEmpty {
            cands.append(URL(fileURLWithPath: env))
        }
        if let res = Bundle.main.resourceURL {
            cands.append(res.appendingPathComponent("backend"))
        }
        let home = FileManager.default.homeDirectoryForCurrentUser
        cands.append(home.appendingPathComponent("WorkBuddy/img-edit"))
        cands.append(home.appendingPathComponent("img-edit"))
        for c in cands {
            let py = c.appendingPathComponent(".venv/bin/python")
            let app = c.appendingPathComponent("server/app.py")
            if FileManager.default.isExecutableFile(atPath: py.path),
               FileManager.default.fileExists(atPath: app.path) {
                return c
            }
        }
        return nil
    }

    func logPath() -> String {
        let root = locateRoot() ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("WorkBuddy/img-edit")
        return root.appendingPathComponent("data/app_server.log").path
    }

    func checkHealth(_ done: @escaping (Bool, String?) -> Void) {
        var req = URLRequest(url: Self.healthURL)
        req.timeoutInterval = 1.2
        req.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: req) { data, _, _ in
            if let data = data,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               (obj["ok"] as? Bool) == true {
                done(true, obj["version"] as? String)
            } else {
                done(false, nil)
            }
        }.resume()
    }

    func startIfNeeded(progress: @escaping (String) -> Void, done: @escaping (Bool, String) -> Void) {
        checkHealth { [weak self] ok, ver in
            DispatchQueue.main.async {
                if ok {
                    done(true, "已连接本地服务 \(ver ?? "")")
                    return
                }
                guard let self = self else { return }
                guard let root = self.locateRoot() else {
                    done(false, "找不到图改匠程序目录（需要 .venv/bin/python 与 server/app.py）。\n请把项目放在 ~/WorkBuddy/img-edit，或设置环境变量 IMG_EDIT_HOME 指向项目目录。")
                    return
                }
                progress("正在启动本地服务…")
                self.spawn(root: root)
                self.waitReady(root: root, attempts: 0, done: done)
            }
        }
    }

    private func spawn(root: URL) {
        lock.lock()
        defer { lock.unlock() }
        if let p = process, p.isRunning { return }
        let py = root.appendingPathComponent(".venv/bin/python")
        let p = Process()
        p.executableURL = py
        p.arguments = ["-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", "\(Self.port)"]
        p.currentDirectoryURL = root
        var env = ProcessInfo.processInfo.environment
        env["PYTHONUNBUFFERED"] = "1"
        p.environment = env

        let dataDir = root.appendingPathComponent("data")
        try? FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
        let logURL = dataDir.appendingPathComponent("app_server.log")
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil)
        }
        if let fh = try? FileHandle(forWritingTo: logURL) {
            fh.seekToEndOfFile()
            p.standardOutput = fh
            p.standardError = fh
            logHandle = fh
        }
        do {
            try p.run()
            process = p
        } catch {
            try? logHandle?.close()
            logHandle = nil
        }
    }

    private func waitReady(root: URL, attempts: Int, done: @escaping (Bool, String) -> Void) {
        if attempts > 150 { // ~60 秒
            done(false, "本地服务启动超时（60 秒）。\n查看日志：\(self.logPath())")
            return
        }
        checkHealth { [weak self] ok, ver in
            DispatchQueue.main.async {
                if ok {
                    done(true, "已启动本地服务 \(ver ?? "")")
                    return
                }
                guard let self = self else { return }
                if let p = self.process, !p.isRunning {
                    done(false, "本地服务进程已退出（退出码 \(p.terminationStatus)）。\n查看日志：\(self.logPath())")
                    return
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                    self.waitReady(root: root, attempts: attempts + 1, done: done)
                }
            }
        }
    }

    /// 只停掉本 App 自己拉起的子进程；复用外部已有服务时什么都不做
    func terminateOwned() {
        lock.lock()
        let p = process
        let fh = logHandle
        process = nil
        logHandle = nil
        lock.unlock()
        guard let p = p, p.isRunning else {
            try? fh?.close()
            return
        }
        p.terminate()
        let deadline = Date().addingTimeInterval(2.0)
        while p.isRunning && Date() < deadline {
            usleep(50_000)
        }
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        try? fh?.close()
    }
}
