import Foundation
import MatrixRustSDK
import UIKit

enum MessageLinkPreview {
    case page(LinkPreviewData)
    case post(XPost)
}

/// Link cards like the desktop's `UrlPreviewCard` (#197):
/// - chats without encryption ask the homeserver (`/_matrix/client/v1/media/preview_url`, which
///   the SDK asks with the account's access token); when it has nothing, the app reads the page;
/// - encrypted chats never send the link to the homeserver, the app reads the page itself.
/// Answers are kept per account and link, so scrolling a chat does not ask again. A failed request
/// (no connection, FxTwitter busy) is not kept: the next time the message shows it asks again.
actor LinkPreviewStore {
    static let shared = LinkPreviewStore()

    private enum Outcome {
        case found(MessageLinkPreview)
        /// The answer came, but there is nothing to show for this link.
        case empty
        case failed
    }

    private var answers: [String: Outcome] = [:]
    private var inFlight: [String: Task<Outcome, Never>] = [:]
    /// FxTwitter answers by post ID, shared by every account and by `?s=20` / `?s=46` variants.
    private var posts: [String: LinkPageFetcher.PostFetch] = [:]
    private var postsInFlight: [String: Task<LinkPageFetcher.PostFetch, Never>] = [:]
    private static let maxAnswers = 300

    /// Nil when there is nothing to show for the link.
    func preview(for url: String, accountId: String, client: Client, encrypted: Bool = false) async -> MessageLinkPreview? {
        // Check FxTwitter before any URL-specific fallback card cache, so a fallback shown during
        // a transient 429/5xx does not block later retries of the X post.
        var postFailed = false
        if let id = XPost.id(in: url) {
            switch await self.post(id: id) {
            case .found(let post): return .post(post)
            case .missing: break
            case .failed: postFailed = true
            }
        }
        let key = "\(accountId)|\(encrypted ? "local" : "server")|\(url)"
        let outcome: Outcome
        if let known = answers[key] {
            outcome = known
        } else if let running = inFlight[key] {
            outcome = await running.value
        } else {
            let task = Task<Outcome, Never> {
                if !encrypted {
                    // `ts` is deprecated since Matrix 1.11 and left out.
                    if let json = try? await client.getUrlPreview(url: url, ts: nil),
                       let data = LinkPreviewData(json: json) {
                        return .found(.page(data))
                    }
                }
                switch await LinkPageFetcher.meta(for: url) {
                case .some(.some(let data)): return .found(.page(data))
                case .some(.none): return .empty
                case .none: return .failed
                }
            }
            inFlight[key] = task
            outcome = await task.value
            inFlight[key] = nil
            // FxTwitter failed transiently: x.com only serves an empty crawler page, so do not
            // cache `.empty` as if there were no post. A real fallback card may still be kept
            // because `self.post(id:)` runs before `answers[key]` on subsequent displays.
            let cacheable: Bool
            switch outcome {
            case .failed: cacheable = false
            case .empty: cacheable = !postFailed
            case .found: cacheable = true
            }
            if cacheable {
                if answers.count >= Self.maxAnswers { answers.removeAll() }
                answers[key] = outcome
            }
        }
        if case .found(let data) = outcome { return data }
        return nil
    }

    /// One FxTwitter request per post, however many links and accounts show it.
    private func post(id: String) async -> LinkPageFetcher.PostFetch {
        if let known = posts[id] { return known }
        if let running = postsInFlight[id] { return await running.value }
        let task = Task<LinkPageFetcher.PostFetch, Never> { await LinkPageFetcher.post(id: id) }
        postsInFlight[id] = task
        let result = await task.value
        postsInFlight[id] = nil
        if case .failed = result {
            // Tried again next time.
        } else {
            if posts.count >= Self.maxAnswers { posts.removeAll() }
            posts[id] = result
        }
        return result
    }
}

/// Pictures from the web (picture links, card pictures, X photos), decoded once at most 1080 pixels
/// on the long side away from the main thread and kept in memory, so scrolling back does not
/// download the original (FxTwitter's `?name=orig` can be several MB) again.
actor WebImageCache {
    static let shared = WebImageCache()

    private let cache = NSCache<NSString, UIImage>()
    private var inFlight: [String: Task<UIImage?, Never>] = [:]
    private static let maxPixel = 1080

    init() {
        cache.countLimit = 120
        cache.totalCostLimit = 64 * 1024 * 1024
    }

    func image(for url: String) async -> UIImage? {
        if let cached = cache.object(forKey: url as NSString) { return cached }
        if let running = inFlight[url] { return await running.value }
        // Not tied to the view's task: a row scrolled away still finishes, and the next one is a cache hit.
        let task = Task<UIImage?, Never> {
            guard let data = await LinkPageFetcher.imageData(for: url) else { return nil }
            return await MediaLoader.decoded(data, maxPixel: Self.maxPixel)
        }
        inFlight[url] = task
        let image = await task.value
        inFlight[url] = nil
        if let image { cache.setObject(image, forKey: url as NSString, cost: MediaLoader.cost(of: image)) }
        return image
    }
}

/// The app's own reading of web pages and pictures behind chat links, with the same limits as the
/// desktop shells (`link_preview.rs`, `linkPreview.cjs`): only public hosts, also after redirects;
/// pages only as HTML and at most 2 MB (reading stops at `</head>`; YouTube's head alone is about
/// 800 KB), pictures at most 8 MB.
enum LinkPageFetcher {
    private static let maxPageBytes = 2 * 1024 * 1024
    private static let maxImageBytes = 8 * 1024 * 1024

    /// What FxTwitter said about a post.
    enum PostFetch {
        case found(XPost)
        /// Deleted, private or not a post: the link card is all there is.
        case missing
        /// No connection, timeout, rate limit or server error: worth asking again later.
        case failed
    }

    /// Guards redirects and hands each task's data to its `LimitedLoad` as it arrives.
    fileprivate final class SessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let lock = NSLock()
        private var loads: [Int: LimitedLoad] = [:]

        func register(_ load: LimitedLoad, for task: URLSessionTask) {
            lock.lock()
            loads[task.taskIdentifier] = load
            lock.unlock()
        }

        @discardableResult
        func remove(_ task: URLSessionTask) -> LimitedLoad? {
            lock.lock()
            defer { lock.unlock() }
            return loads.removeValue(forKey: task.taskIdentifier)
        }

        private func load(for task: URLSessionTask) -> LimitedLoad? {
            lock.lock()
            defer { lock.unlock() }
            return loads[task.taskIdentifier]
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            let allowed = task.originalRequest?.url?.host != "api.fxtwitter.com"
                && (request.url.map { LinkEmbedRules.isFetchable($0.absoluteString) } ?? false)
            completionHandler(allowed ? request : nil)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            load(for: dataTask)?.receive(response: response)
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            load(for: dataTask)?.receive(data)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            remove(task)?.complete(error: error)
        }
    }

    /// One bounded download: collects chunks until the limit or `</head>`, then stops the task.
    /// The continuation is resumed exactly once, under the lock.
    fileprivate final class LimitedLoad: @unchecked Sendable {
        private let lock = NSLock()
        private let limit: Int
        private let stopAtHead: Bool
        private var buffer = Data()
        private var response: URLResponse?
        private var continuation: CheckedContinuation<(Data, URLResponse), Error>?
        private var task: URLSessionDataTask?
        private var done = false

        init(limit: Int, stopAtHead: Bool) {
            self.limit = limit
            self.stopAtHead = stopAtHead
        }

        func start(_ task: URLSessionDataTask, continuation: CheckedContinuation<(Data, URLResponse), Error>) {
            lock.lock()
            if done {
                // Cancelled before it started.
                lock.unlock()
                task.cancel()
                continuation.resume(throwing: CancellationError())
                return
            }
            self.task = task
            self.continuation = continuation
            lock.unlock()
            task.resume()
        }

        func cancel() { finish(CancellationError()) }

        func receive(response: URLResponse) {
            lock.lock()
            self.response = response
            let expected = Int(clamping: max(response.expectedContentLength, 0))
            buffer.reserveCapacity(min(expected, limit))
            lock.unlock()
        }

        func receive(_ chunk: Data) {
            lock.lock()
            guard !done else {
                lock.unlock()
                return
            }
            // `</head>` may be split between two chunks: look again from just before the new one.
            let searchFrom = max(0, buffer.count - (LinkPageFetcher.headTag.count - 1))
            buffer.append(chunk.prefix(max(0, limit - buffer.count)))
            let enough = buffer.count >= limit
                || (stopAtHead && LinkPageFetcher.headTagEnd(in: buffer, from: searchFrom) != nil)
            lock.unlock()
            if enough { finish(nil) }
        }

        func complete(error: Error?) { finish(error) }

        private func finish(_ error: Error?) {
            lock.lock()
            guard !done else {
                lock.unlock()
                return
            }
            done = true
            let continuation = self.continuation
            let task = self.task
            let data = buffer
            // The task knows its response too, should the delegate call for it not have come.
            let response = self.response ?? task?.response
            self.continuation = nil
            self.task = nil
            lock.unlock()
            // Stops the download when the limit or the head end came first; harmless after completion.
            task?.cancel()
            guard let continuation else { return }
            if let error {
                continuation.resume(throwing: error)
            } else if let response {
                continuation.resume(returning: (data, response))
            } else {
                continuation.resume(throwing: URLError(.badServerResponse))
            }
        }
    }

    private static let sessionDelegate = SessionDelegate()

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 20
        config.httpAdditionalHeaders = [
            // Many sites only put OpenGraph tags into pages for known link crawlers.
            "User-Agent": "Mozilla/5.0 (compatible; Diddy/1.0; +https://github.com/Lndr2501/diddy) facebookexternalhit/1.1",
        ]
        return URLSession(configuration: config, delegate: LinkPageFetcher.sessionDelegate, delegateQueue: nil)
    }()

    static func post(id: String) async -> PostFetch {
        guard let target = URL(string: "https://api.fxtwitter.com/status/\(id)") else { return .missing }
        var request = URLRequest(url: target, timeoutInterval: 6)
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        do {
            let (data, response) = try await limitedData(for: request, limit: maxPageBytes, stopAtHead: false)
            let status = (response as? HTTPURLResponse)?.statusCode ?? -1
            guard status == 200, data.count < maxPageBytes else {
                DiagLog.shared.write("link preview: FxTwitter HTTP \(status) (\(data.count) bytes)")
                // Gone, private or not a post; rate limits, server errors and oversize answers may pass.
                let missing = (400..<500).contains(status) && status != 408 && status != 429
                return missing ? .missing : .failed
            }
            guard let post = XPost.parse(data, requestedID: id) else {
                // Only cache `.missing` when FxTwitter explicitly reported a gone/private/empty
                // post; corrupted JSON, proxy HTML or server-error codes inside 200 are retried.
                let confirmedMissing: Bool = {
                    guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                          let code = object["code"] as? Int else { return false }
                    if (400..<500).contains(code) && code != 408 && code != 429 { return true }
                    if code == 200, let tweet = object["tweet"] as? [String: Any],
                       tweet["id"] as? String == id { return true }
                    return false
                }()
                DiagLog.shared.write("link preview: FxTwitter did not parse (\(confirmedMissing ? "missing" : "retry"))")
                return confirmedMissing ? .missing : .failed
            }
            return .found(post)
        } catch {
            let ns = error as NSError
            DiagLog.shared.write("link preview: FxTwitter failed \(ns.domain) (\(ns.code))")
            return .failed
        }
    }

    /// `nil` when the page could not be read, `.some(nil)` when it has nothing for a card.
    static func meta(for url: String) async -> LinkPreviewData?? {
        guard LinkEmbedRules.isFetchable(url), let target = URL(string: url) else { return .some(nil) }
        var request = URLRequest(url: target)
        request.setValue("text/html,application/xhtml+xml", forHTTPHeaderField: "Accept")
        do {
            let (data, response) = try await limitedData(for: request, limit: maxPageBytes)
            guard let http = response as? HTTPURLResponse else { return nil }
            let type = http.value(forHTTPHeaderField: "Content-Type") ?? "-"
            guard (200..<300).contains(http.statusCode), type.lowercased().contains("html") else {
                // Never log full chat URLs: diagnostics exports are plain text and rooms may be encrypted.
                DiagLog.shared.write("link preview: page HTTP \(http.statusCode) \(type)")
                return .some(nil)
            }
            let html = String(decoding: data, as: UTF8.self)
            return .some(LinkPageMeta.parse(html: html, pageURL: http.url?.absoluteString ?? url))
        } catch {
            let ns = error as NSError
            DiagLog.shared.write("link preview: page failed \(ns.domain) (\(ns.code))")
            return nil
        }
    }

    /// A picture from the web (a picture link or a card's picture), decoded and cached.
    static func image(for url: String) async -> UIImage? {
        await WebImageCache.shared.image(for: url)
    }

    /// The bytes of a web picture, at most 8 MB; nil for other hosts, errors and bigger files.
    static func imageData(for url: String) async -> Data? {
        guard LinkEmbedRules.isFetchable(url), let target = URL(string: url),
              let (data, response) = try? await limitedData(for: URLRequest(url: target), limit: maxImageBytes + 1, stopAtHead: false),
              let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              data.count <= maxImageBytes else { return nil }
        return data
    }

    /// The start of a response, read in chunks: at most `limit` bytes, and with `stopAtHead` only up
    /// to `</head>` (the head holds the OpenGraph tags). The download stops as soon as either is reached.
    private static func limitedData(for request: URLRequest, limit: Int, stopAtHead: Bool = true) async throws -> (Data, URLResponse) {
        let task = session.dataTask(with: request)
        let load = LimitedLoad(limit: limit, stopAtHead: stopAtHead)
        sessionDelegate.register(load, for: task)
        defer { sessionDelegate.remove(task) }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, URLResponse), Error>) in
                load.start(task, continuation: continuation)
            }
        } onCancel: {
            load.cancel()
        }
    }

    fileprivate static let headTag = Array("</head>".utf8)

    /// Where the first `</head>` (in any case) at or after `start` ends, or nil.
    static func headTagEnd(in data: Data, from start: Int) -> Int? {
        let tag = headTag
        return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Int? in
            let count = raw.count
            guard count >= tag.count else { return nil }
            var i = max(0, start)
            while i + tag.count <= count {
                if raw[i] == tag[0] {
                    var matches = true
                    for j in 1..<tag.count {
                        let byte = raw[i + j]
                        if byte != tag[j] && !(byte >= 65 && byte <= 90 && byte + 32 == tag[j]) {
                            matches = false
                            break
                        }
                    }
                    if matches { return i + tag.count }
                }
                i += 1
            }
            return nil
        }
    }
}
