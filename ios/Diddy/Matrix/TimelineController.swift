import Combine
import Foundation
import MatrixRustSDK
import UIKit

/// One row of the chat, already shaped for the Discord-style message list.
struct ReactionChip: Hashable {
    let key: String
    let count: Int
    let mine: Bool
}

struct PollSnapshot {
    let question: String
    let kind: PollKind
    let maxSelections: Int
    let answers: [PollAnswer]
    /// The SDK counts only the most recent valid vote before the end and checks end permissions.
    let votes: [String: [String]]
    let ended: Bool
    let me: String

    var voters: Int { Set(votes.values.flatMap { $0 }).count }
    var showResults: Bool { ended || kind == .disclosed }
    var mine: [String] { answers.filter { votes[$0.id]?.contains(me) == true }.map(\.id) }
}

struct MessageRow: Identifiable {
    enum Body {
        case text(String)
        case image(MediaSource, filename: String, width: CGFloat?, height: CGFloat?)
        case file(String, source: MediaSource, mimeType: String?)
        case audio(AudioAttachment)
        case notice(String)
        case undecryptable
        case redacted
    }

    let id: String
    let eventId: EventOrTransactionId?
    let sender: String
    let senderName: String
    let senderAvatar: String?
    let date: Date
    let body: Body
    let isOwn: Bool
    let isEdited: Bool
    let reply: (sender: String, senderId: String, text: String, avatar: String?)?
    let reactions: [ReactionChip]
    /// Discord shows name and avatar only on the first message of a burst from one sender.
    var showsHeader: Bool
    var dayDivider: Date?
    let isPending: Bool
    /// Structured card of a bot message (`dev.diddy.card`); the plain text stays in `body`.
    var card: BotCard? = nil
    /// A shared song (`app.diddy.music`), drawn like iMessage's lyrics card.
    var music: MusicCard? = nil
    var poll: PollSnapshot? = nil
    /// The sender's small version of a still picture; the chat shows it, the viewer the original.
    var imageThumbnail: MediaSource? = nil
    /// Goes up whenever the SDK hands over a changed version of this message (reaction, edit,
    /// send state, read receipt...). The chat only draws a row again when this or its layout
    /// changed (`MessageRowView`'s `Equatable`).
    var revision = 0
    /// The change a membership line is about, for its symbol.
    var membership: TimelineLayout.Membership? = nil
    /// Formatted text (HTML or Markdown block syntax); nil keeps the plain rendering of `body`.
    var rich: RichSource? = nil
    var richItalic = false
    /// Web links to preview under the message (empty when previews are off).
    var previewURLs: [String] = []
    /// The chat is encrypted: the app reads the previews itself instead of asking the homeserver.
    var previewsLocal = false
    /// A video message; `body` is its file line, which a client without a player shows.
    var video: VideoAttachment? = nil
    var location: LocationAttachment? = nil
    /// Text sent with a photo, file or audio, shown under it.
    var caption: String? = nil
    var captionRich: RichSource? = nil
    var isSticker = false
    /// Calls this line stands for: 0 for anything but a call, more than 1 for a folded run.
    var callCount = 0
    /// When the last call of a folded run started.
    var lastCallDate: Date?
    /// People the text mentions (links and bare ids), found once when the row is built instead of
    /// every time the row is drawn.
    var mentionedUserIds: [String] = []
    /// Someone else's message that names you or the whole room (the coloured bar).
    var mentionsMe = false

    var layoutKind: TimelineLayout.Kind {
        if case .notice = body { return .notice }
        return .message
    }
}

@MainActor
final class TimelineController: ObservableObject {
    @Published private(set) var rows: [MessageRow] = []
    @Published private(set) var reachedStart = false
    @Published private(set) var loading = false
    @Published var sendError: String?
    /// Who is typing. Its own object: the chat that observes this controller would otherwise be
    /// re-evaluated with every row for each change (only the typing pill needs it).
    let typing = TypingStore()
    /// Read once: views ask for it for every row, and `room.id()` goes over the FFI each time.
    let roomId: String

    let room: Room
    let ownUserId: String
    /// A direct message leaves out the joins and invites that set it up.
    let isDirect: Bool
    /// Not the live chat but one thread or the pinned messages, when set.
    let focus: TimelineFocus?
    /// Read receipts, threads, pins and the other things the chat shows beside its rows.
    /// Not forwarded to this controller: read receipts change it often, and only the small views
    /// that show its parts (divider, thread and pin markers, readers) observe it themselves.
    let nav = TimelineNavModel()
    private(set) var timeline: Timeline?
    private(set) var items: [TimelineItem] = []
    /// The item each row was last built from, and its revision. The SDK replaces an item object
    /// whenever the message changes; the old object is kept here, so `===` is never fooled by a
    /// new object at a reused address.
    private var rowRevisions: [String: (item: TimelineItem, revision: Int)] = [:]

    /// What one timeline item turned into, kept per item object: the SDK hands over a new object
    /// when an item changes, so an object seen before needs no second trip through the FFI
    /// (`asEvent`, the row) on the next diff (docs/performance.md #25). The item is held, so its
    /// address cannot be reused by a new object.
    private enum BuiltItem {
        case day(Date)
        case skip
        case event(date: Date, isCreate: Bool, row: MessageRow?)
    }
    private var builtItems: [ObjectIdentifier: (item: TimelineItem, built: BuiltItem)] = [:]
    /// The settings the cached rows were built with; a change builds everything again.
    private var builtWith: (previews: Bool, encrypted: Bool, membership: Bool)?
    private var listener: TaskHandle?
    private var typingListener: TaskHandle?
    private var isTyping = false
    /// Whether the room is encrypted: link previews follow a separate setting there.
    private var roomEncrypted = false
    /// Automatic message deletion (#245): messages older than this (ms) are hidden right away;
    /// the server purges them a little later. Set by the chat, which reads it from the server.
    @Published private(set) var retentionLifetime: Int64?

    /// Sets the room's message lifetime and drops messages that expired since the last call.
    func updateRetention(_ lifetime: Int64?) {
        if lifetime == nil, retentionLifetime == nil { return }
        retentionLifetime = lifetime
        rebuild()
    }

    init(room: Room, ownUserId: String, isDirect: Bool = false, focus: TimelineFocus? = nil) {
        self.room = room
        roomId = room.id()
        self.ownUserId = ownUserId
        self.isDirect = isDirect
        self.focus = focus
    }

    deinit {
        listener?.cancel()
        typingListener?.cancel()
        rebuildTask?.cancel()
    }

    func start() async {
        guard timeline == nil else { return }
        do {
            let timeline: Timeline
            if let focus {
                timeline = try await room.timelineWithConfiguration(configuration: TimelineConfiguration(
                    focus: focus, filter: .all, internalIdPrefix: "diddy-focus", dateDividerMode: .daily,
                    trackReadReceipts: .disabled, reportUtds: false))
            } else {
                timeline = try await room.timeline()
            }
            self.timeline = timeline
            roomEncrypted = await room.isEncrypted()
            // Says a chat was opened and with which preview settings. Without it an empty log cannot
            // tell "no chat opened" from "opened, but no link found".
            DiagLog.shared.write("timeline: room=\(roomId) encrypted=\(roomEncrypted) previews=\(ChatSettings.urlPreviews(encrypted: roomEncrypted))")
            listener = await timeline.addListener(listener: TimelineUpdates { [weak self] diffs in
                Task { @MainActor in self?.apply(diffs) }
            })
            let me = ownUserId
            // Read marker, pins and power levels load while the first page does, not before it.
            let navStart: Task<Void, Never>? = focus == nil ? Task { await self.nav.start(room: self.room) } : nil
            typingListener = room.subscribeToTypingNotifications(listener: TypingUpdates { [weak self] ids in
                Task { @MainActor in
                    let shown = ChatSettings.shareActivity ? ids.filter { $0 != me } : []
                    if self?.typing.userIds != shown { self?.typing.userIds = shown }
                }
            })
            // Sync only brings the members of recent senders (lazy loading), so older messages had
            // no sender profile: no name and no avatar. Loading the member list fills them in;
            // the timeline then updates those items itself. Element X does the same on open.
            Task { await timeline.fetchMembers() }
            await paginate()
            // The read marker is read before this receipt moves anything.
            await navStart?.value
            if focus == nil { try? await timeline.markAsRead(receiptType: Self.receiptType) }
        } catch {
            sendError = error.friendlyMessage
        }
    }

    func paginate() async {
        guard let timeline, !loading, !reachedStart else { return }
        loading = true
        defer { loading = false }
        let genBefore = prependGeneration
        let end = try? await timeline.paginateBackwards(numEvents: 40)
        // The SDK delivers diffs asynchronously on the listener thread; yield briefly if its
        // MainActor hop has not landed yet so `loadOlderMessages()` and the scroll anchor see the new rows.
        if end != nil, prependGeneration == genBefore {
            for _ in 0..<5 where prependGeneration == genBefore && !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 15_000_000)
            }
        }
        if let end, end != reachedStart {
            reachedStart = end
            // Knowing where the room starts can hide the setup lines of a direct message.
            rebuild()
        } else if rebuildTask != nil {
            // The page's items are in: show them now, so "did the page add rows?" sees them.
            rebuild()
        }
    }

    /// A page can hold nothing the chat shows (state changes only), so keep going until something
    /// new appears; otherwise the spinner at the top of the channel would stay forever.
    func loadOlderMessages() async {
        let before = rows.count
        for _ in 0..<5 where !reachedStart && rows.count == before {
            await paginate()
        }
    }

    func setTyping(_ typing: Bool) {
        // With sharing off nothing is announced; a "stopped typing" is still sent if one started.
        guard typing != isTyping, !typing || ChatSettings.shareActivity else { return }
        isTyping = typing
        let room = room
        Task { try? await room.typingNotice(isTyping: typing) }
    }

    func markRead() {
        guard let timeline else { return }
        let type = Self.receiptType
        Task { try? await timeline.markAsRead(receiptType: type) }
    }

    /// A private receipt clears your unread count without showing others how far you have read.
    private static var receiptType: ReceiptType { ChatSettings.shareActivity ? .read : .readPrivate }

    // MARK: Sending

    func send(text: String, replyTo: EventOrTransactionId?, mentions: [String] = []) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let timeline, !trimmed.isEmpty else { return }
        var content = messageEventContentFromMarkdown(md: trimmed)
        if !mentions.isEmpty { content = content.withMentions(mentions: Mentions(userIds: mentions, room: false)) }
        setTyping(false)
        do {
            if case .eventId(let id) = replyTo {
                _ = try await timeline.sendReply(msg: content, eventId: id)
            } else {
                _ = try await timeline.send(msg: content)
            }
        } catch {
            sendError = error.friendlyMessage
        }
    }

    @Published private(set) var uploadingAttachment = false
    private var attachmentHandle: SendAttachmentJoinHandle?
    private var attachmentCancelled = false

    func cancelAttachment() {
        attachmentCancelled = true
        attachmentHandle?.cancel()
    }

    /// Attachment APIs encrypt both the media and the event in encrypted rooms.
    func sendAttachment(data: Data, filename: String, mime: String, caption: String, replyTo: EventOrTransactionId?) async -> Bool {
        guard let timeline, !uploadingAttachment else { return false }
        uploadingAttachment = true
        attachmentCancelled = false
        defer { uploadingAttachment = false; attachmentHandle = nil }
        var replyId: String?
        if case .eventId(let id)? = replyTo { replyId = id }
        let params = UploadParameters(source: .data(bytes: data, filename: filename),
                                      caption: caption.isEmpty ? nil : caption,
                                      formattedCaption: nil, mentions: nil, inReplyTo: replyId, extraContentJson: nil)
        // Size and a preview of a picture, read away from the main thread (SentMedia.swift).
        let picture: SentMedia.Picture? = mime.hasPrefix("image/")
            ? await Task.detached(priority: .userInitiated) { SentMedia.picture(data, mime: mime) }.value
            : nil
        do {
            let handle: SendAttachmentJoinHandle
            if let picture {
                let thumbnailInfo = picture.thumbnail.map {
                    ThumbnailInfo(height: UInt64(picture.thumbnailHeight), width: UInt64(picture.thumbnailWidth),
                                  mimetype: "image/jpeg", size: UInt64($0.count))
                }
                let info = ImageInfo(height: UInt64(picture.height), width: UInt64(picture.width),
                                     mimetype: mime, size: UInt64(data.count), thumbnailInfo: thumbnailInfo, thumbnailSource: nil,
                                     blurhash: nil, isAnimated: mime == "image/gif")
                handle = try timeline.sendImage(params: params,
                                                thumbnailSource: picture.thumbnail.map { .data(bytes: $0, filename: "thumbnail.jpg") },
                                                imageInfo: info)
            } else if mime.hasPrefix("video/") {
                // Size, length and first frame, so other apps show a still instead of an empty box.
                let video = await SentMedia.video(data, mime: mime)
                let thumbnailInfo = video.thumbnail.map {
                    ThumbnailInfo(height: UInt64(video.thumbnailHeight), width: UInt64(video.thumbnailWidth),
                                  mimetype: "image/jpeg", size: UInt64($0.count))
                }
                let info = VideoInfo(duration: video.duration, height: video.height.map(UInt64.init), width: video.width.map(UInt64.init),
                                     mimetype: mime, size: UInt64(data.count),
                                     thumbnailInfo: thumbnailInfo, thumbnailSource: nil, blurhash: nil)
                handle = try timeline.sendVideo(params: params,
                                                thumbnailSource: video.thumbnail.map { .data(bytes: $0, filename: "thumbnail.jpg") },
                                                videoInfo: info)
            } else {
                handle = try timeline.sendFile(params: params, fileInfo: FileInfo(mimetype: mime, size: UInt64(data.count), thumbnailInfo: nil, thumbnailSource: nil))
            }
            attachmentHandle = handle
            try await handle.join()
            return !attachmentCancelled
        } catch {
            if !attachmentCancelled { sendError = error.friendlyMessage }
            return false
        }
    }

    func editComposed(_ row: MessageRow, message: ComposedMessage) async -> Bool {
        guard let timeline, let id = row.eventId else { return false }
        let content = messageEventContentFromHtml(body: message.body, htmlBody: message.html ?? DesktopMarkdown.escapeHTML(message.body))
            .withMentions(mentions: Mentions(userIds: message.mentionedUserIds, room: false))
        do {
            try await timeline.edit(eventOrTransactionId: id, newContent: .roomMessage(content: content))
            return true
        } catch { sendError = error.friendlyMessage; return false }
    }

    func sendComposed(_ message: ComposedMessage, command: SlashCommand?, replyTo: EventOrTransactionId?) async -> Bool {
        guard let timeline else { return false }
        do {
            var content: RoomMessageEventContentWithoutRelation
            if command == .notice {
                let formatted = message.html.map { FormattedBody(format: .html, body: $0) }
                content = try messageEventContentNew(msgtype: .notice(content: NoticeMessageContent(body: message.body, formatted: formatted)))
            } else if command == .me {
                let formatted = message.html.map { FormattedBody(format: .html, body: $0) }
                content = try messageEventContentNew(msgtype: .emote(content: EmoteMessageContent(body: message.body, formatted: formatted)))
            } else {
                let formatted = message.html.map { FormattedBody(format: .html, body: $0) }
                content = try messageEventContentNew(msgtype: .text(content: TextMessageContent(body: message.body, formatted: formatted)))
            }
            content = content.withMentions(mentions: Mentions(userIds: message.mentionedUserIds, room: false))
            setTyping(false)
            if case .eventId(let id)? = replyTo { _ = try await timeline.sendReply(msg: content, eventId: id) }
            else { _ = try await timeline.send(msg: content) }
            return true
        } catch { sendError = error.friendlyMessage; return false }
    }

    func sendImage(_ image: UIImage) async {
        guard let timeline, let data = image.jpegData(compressionQuality: 0.85) else { return }
        let info = ImageInfo(
            height: UInt64(image.size.height * image.scale),
            width: UInt64(image.size.width * image.scale),
            mimetype: "image/jpeg",
            size: UInt64(data.count),
            thumbnailInfo: nil,
            thumbnailSource: nil,
            blurhash: nil,
            isAnimated: false
        )
        let params = UploadParameters(
            source: .data(bytes: data, filename: "image.jpg"),
            caption: nil,
            formattedCaption: nil,
            mentions: nil,
            inReplyTo: nil,
            extraContentJson: nil
        )
        do {
            let handle = try timeline.sendImage(params: params, thumbnailSource: nil, imageInfo: info)
            try await handle.join()
        } catch {
            sendError = error.friendlyMessage
        }
    }

    /// Sends a recorded voice message the way the desktop does: `m.audio` with the voice flag
    /// (MSC3245) and duration and waveform (MSC1767), encrypted in encrypted rooms by the SDK.
    /// Returns false when it failed, so the caller can keep the recording.
    func sendVoice(_ recording: VoiceRecording, inReplyTo: EventOrTransactionId?) async -> Bool {
        guard let timeline else { return false }
        var replyId: String?
        if case .eventId(let id)? = inReplyTo { replyId = id }
        let params = UploadParameters(
            source: .file(filename: recording.url.path),
            caption: nil,
            formattedCaption: nil,
            mentions: nil,
            inReplyTo: replyId,
            extraContentJson: VoiceWaveform.contentJSON(duration: recording.duration, wire: recording.waveform)
        )
        let info = AudioInfo(duration: recording.duration, size: recording.size, mimetype: "audio/mp4")
        do {
            let handle = try timeline.sendAttachment(params: params, attachment: .audio(audioInfo: info))
            try await handle.join()
            try? FileManager.default.removeItem(at: recording.url)
            return true
        } catch {
            sendError = error.friendlyMessage
            return false
        }
    }

    func edit(_ row: MessageRow, text: String, mentions: [String] = []) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let timeline, let id = row.eventId, !trimmed.isEmpty else { return }
        var content = messageEventContentFromMarkdown(md: trimmed)
        if !mentions.isEmpty { content = content.withMentions(mentions: Mentions(userIds: mentions, room: false)) }
        do {
            try await timeline.edit(eventOrTransactionId: id, newContent: .roomMessage(content: content))
        } catch {
            sendError = error.friendlyMessage
        }
    }

    func createPoll(question: String, answers: [String], maxSelections: Int, disclosed: Bool) async -> Bool {
        guard let timeline else { return false }
        do {
            try await timeline.createPoll(question: question, answers: answers,
                                          maxSelections: UInt8(clamping: maxSelections),
                                          pollKind: disclosed ? .disclosed : .undisclosed)
            return true
        } catch {
            sendError = error.friendlyMessage
            return false
        }
    }

    func votePoll(_ row: MessageRow, answers: [String]) async {
        guard let timeline, let id = row.remoteEventId else { return }
        do { try await timeline.sendPollResponse(pollStartEventId: id, answers: answers) }
        catch { sendError = error.friendlyMessage }
    }

    func endPoll(_ row: MessageRow) async {
        guard let timeline, let id = row.remoteEventId else { return }
        do { try await timeline.endPoll(pollStartEventId: id, text: "The poll has ended.") }
        catch { sendError = error.friendlyMessage }
    }

    func toggleReaction(_ key: String, on row: MessageRow) async {
        guard let timeline, let id = row.eventId else { return }
        do {
            _ = try await timeline.toggleReaction(itemId: id, key: key)
        } catch {
            sendError = error.friendlyMessage
        }
    }

    func redact(_ row: MessageRow) async {
        guard let timeline, let id = row.eventId else { return }
        do {
            try await timeline.redactEvent(eventOrTransactionId: id, reason: nil)
        } catch {
            sendError = error.friendlyMessage
        }
    }

    // MARK: Diffs → rows

    /// A rebuild waiting for more diffs to arrive (see `apply`).
    private var rebuildTask: Task<Void, Never>?
    /// Counts diff batches that prepend or seed timeline items so `paginate()` ignores unrelated sync/decrypt diffs.
    private var prependGeneration: UInt64 = 0
    /// When the rows were last rebuilt (`systemUptime`).
    private var lastRebuild: TimeInterval = 0
    private static let rebuildDelay: UInt64 = 40_000_000

    private static func mayPrepend(_ diff: ListDiff<TimelineItem>, current: [TimelineItem]) -> Bool {
        switch diff {
        case .pushFront: return true
        case .reset(let values):
            // An eyeball-im buffer overflow emits `.reset` with the same leading item; only count
            // it as pagination when the timeline head actually changed (or grew from empty).
            return !values.isEmpty && values.first?.uniqueId().id != current.first?.uniqueId().id
        case .insert(let index, _): return index <= 1
        case .append, .pushBack: return current.isEmpty
        case .clear, .popFront, .popBack, .set, .remove, .truncate: return false
        }
    }

    /// Pagination and decryption send bursts of diffs; the first is shown at once, the ones right
    /// after it are gathered for 40 ms and rebuilt together instead of once each.
    private func apply(_ diffs: [TimelineDiff]) {
        var sawPrepend = false
        for diff in diffs {
            let step = ListDiff<TimelineItem>(diff)
            if Self.mayPrepend(step, current: items) { sawPrepend = true }
            step.apply(to: &items)
        }
        if sawPrepend { prependGeneration &+= 1 }
        let now = ProcessInfo.processInfo.systemUptime
        if rows.isEmpty || (rebuildTask == nil && now - lastRebuild >= 0.04) {
            rebuild()
            return
        }
        guard rebuildTask == nil else { return }
        rebuildTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: TimelineController.rebuildDelay)
            guard !Task.isCancelled, let self else { return }
            self.rebuildTask = nil
            self.rebuild()
        }
    }

    private func rebuild() {
        rebuildTask?.cancel()
        rebuildTask = nil
        lastRebuild = ProcessInfo.processInfo.systemUptime
        var built: [MessageRow] = []
        var pendingDay: Date?
        var createdAt: Date?
        var firstEventDate: Date?
        let previews = ChatSettings.urlPreviews(encrypted: roomEncrypted)
        let membership = ChatSettings.showMembership
        if builtWith?.previews != previews || builtWith?.encrypted != roomEncrypted || builtWith?.membership != membership {
            builtItems = [:]
        }
        builtWith = (previews, roomEncrypted, membership)
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        var revisions: [String: (item: TimelineItem, revision: Int)] = [:]
        var built_: [ObjectIdentifier: (item: TimelineItem, built: BuiltItem)] = [:]
        built_.reserveCapacity(items.count)
        for item in items {
            let key = ObjectIdentifier(item)
            let entry: BuiltItem
            if let known = builtItems[key], known.item === item {
                entry = known.built
            } else {
                entry = buildItem(item, previews: previews)
            }
            built_[key] = (item, entry)
            switch entry {
            case .day(let day):
                pendingDay = day
                continue
            case .skip:
                continue
            case .event(let date, let isCreate, let cachedRow):
                if firstEventDate == nil { firstEventDate = date }
                if createdAt == nil, isCreate { createdAt = date }
                guard var row = cachedRow else { continue }
                if row.layoutKind == .message,
                   RoomRetention.isExpired(ts: Int64(row.date.timeIntervalSince1970 * 1000),
                                           lifetime: retentionLifetime, now: now) { continue }
                if let known = rowRevisions[row.id], known.item === item {
                    row.revision = known.revision
                } else {
                    row.revision = (rowRevisions[row.id]?.revision ?? 0) + 1
                }
                revisions[row.id] = (item, row.revision)
                row.dayDivider = pendingDay
                pendingDay = nil
                built.append(row)
            }
        }
        builtItems = built_
        // The creation event may be filtered out; the first event of a fully loaded room is as good.
        if createdAt == nil, reachedStart { createdAt = firstEventDate }

        let hidden = TimelineLayout.hiddenSetupLines(built.map { row -> TimelineLayout.Item in
            if let change = row.membership { return .membership(change, row.date) }
            return row.layoutKind == .message ? .message(row.date) : .other(row.date)
        }, isDirect: isDirect, createdAt: createdAt)

        var result: [MessageRow] = []
        var carriedDay: Date?
        var previous: TimelineLayout.Entry?
        for (index, original) in built.enumerated() {
            var row = original
            if hidden.contains(index) {
                // The day above a hidden line still belongs above the next row shown.
                carriedDay = row.dayDivider ?? carriedDay
                continue
            }
            row.dayDivider = row.dayDivider ?? carriedDay
            carriedDay = nil
            // Call attempts right after each other become one line ("3 calls").
            if let last = result.last,
               TimelineLayout.joinsCallRun(isCall: row.callCount > 0, previousIsCall: last.callCount > 0,
                                           hasDayDivider: row.dayDivider != nil) {
                result[result.count - 1].callCount += row.callCount
                result[result.count - 1].lastCallDate = row.date
                continue
            }
            let entry = TimelineLayout.Entry(sender: row.sender, date: row.date, kind: row.layoutKind,
                                             isReply: row.reply != nil, hasDayDivider: row.dayDivider != nil)
            row.showsHeader = !TimelineLayout.continuesGroup(entry, after: previous)
            previous = entry
            result.append(row)
        }
        rowRevisions = revisions
        // A receipt or an item the chat does not show changes nothing visible: no redraw then.
        if !Self.sameRows(rows, result) { rows = result }
        nav.update(items: items, rowIds: Set(result.map { $0.id }), me: ownUserId)
    }

    /// Whether two row lists draw the same, by the fields `MessageRowView`'s `==` compares.
    private static func sameRows(_ a: [MessageRow], _ b: [MessageRow]) -> Bool {
        guard a.count == b.count else { return false }
        for (x, y) in zip(a, b) {
            guard x.id == y.id, x.revision == y.revision, x.showsHeader == y.showsHeader,
                  x.dayDivider == y.dayDivider, x.callCount == y.callCount, x.lastCallDate == y.lastCallDate,
                  x.isPending == y.isPending, x.previewURLs == y.previewURLs,
                  x.previewsLocal == y.previewsLocal else { return false }
        }
        return true
    }

    /// One item through the FFI: a day divider, nothing to show, or an event and its row.
    private func buildItem(_ item: TimelineItem, previews: Bool) -> BuiltItem {
        if let virtual = item.asVirtual() {
            if case .dateDivider(let ts) = virtual { return .day(Date(timeIntervalSince1970: TimeInterval(ts) / 1000)) }
            return .skip
        }
        guard let event = item.asEvent() else { return .skip }
        let date = Date(timeIntervalSince1970: TimeInterval(event.timestamp) / 1000)
        var isCreate = false
        if case .state(_, let content) = event.content, case .roomCreate = content { isCreate = true }
        var row = Self.row(for: event, id: item.uniqueId().id, me: ownUserId, previews: previews)
        row?.previewsLocal = roomEncrypted
        return .event(date: date, isCreate: isCreate, row: row)
    }

    private static func row(for event: EventTimelineItem, id: String, me: String, previews: Bool = false) -> MessageRow? {
        let (name, avatar): (String, String?) = {
            if case .ready(let displayName, _, let avatarUrl, _, _) = event.senderProfile {
                return (displayName ?? event.sender, avatarUrl)
            }
            return (event.sender, nil)
        }()
        let body: MessageRow.Body
        var edited = false
        var reply: (sender: String, senderId: String, text: String, avatar: String?)?
        var card: BotCard?
        var music: MusicCard?
        var poll: PollSnapshot?
        var imageThumbnail: MediaSource?
        var membership: TimelineLayout.Membership?
        var extras = MessageExtras()
        var isSticker = false
        var isCall = false
        switch event.content {
        case .msgLike(let content):
            if let details = content.inReplyTo, case .ready(let replied, let sender, let profile, _, _) = details.event() {
                var replyName = sender
                var replyAvatar: String?
                if case .ready(let displayName, _, let avatarUrl, _, _) = profile {
                    if let displayName { replyName = displayName }
                    replyAvatar = avatarUrl
                }
                reply = (sender: replyName, senderId: sender, text: Self.preview(of: replied) ?? "…", avatar: replyAvatar)
            }
            switch content.kind {
            case .message(let message):
                edited = message.isEdited
                body = Self.body(of: message)
                extras = MessageRendering.extras(of: message)
                let inspection = BotCardLookup.inspect(event, id: id, message: message)
                if inspection.hidden { return nil }
                card = inspection.card
                music = inspection.music
                if case .image(let image) = message.msgType, image.info?.isAnimated != true,
                   image.info?.mimetype?.lowercased().contains("gif") != true {
                    // only a thumbnail big enough for the chat column (some clients send 320 px ones)
                    let side = max(image.info?.thumbnailInfo?.width ?? 0, image.info?.thumbnailInfo?.height ?? 0)
                    if side >= 600 { imageThumbnail = image.info?.thumbnailSource }
                }
            case .sticker(let text, let info, let source):
                isSticker = true
                body = .image(source, filename: text, width: info.width.map { CGFloat($0) }, height: info.height.map { CGFloat($0) })
            case .redacted:
                body = .redacted
            case .unableToDecrypt:
                body = .undecryptable
            case .poll(let question, let kind, let maxSelections, let answers, let votes, let endTime, _):
                body = .text("📊 \(question)")
                poll = PollSnapshot(question: question, kind: kind, maxSelections: Int(clamping: maxSelections),
                                    answers: answers, votes: votes, ended: endTime != nil, me: me)
            default:
                return nil
            }
        case .roomMembership(let userId, let displayName, let change, _):
            // Profile edits and other no-ops are noise in a channel; Discord does not show them either.
            guard ChatSettings.showMembership, let kind = Self.membership(change) else { return nil }
            membership = kind
            body = .notice(kind.text(name: displayName ?? userId))
        case .rtcNotification, .callInvite:
            body = .notice(TimelineLayout.callText(starter: name, count: 1))
            isCall = true
        default:
            return nil
        }
        let reactions = event.reactions.map { reaction in
            ReactionChip(key: reaction.key, count: reaction.senders.count, mine: reaction.senders.contains { $0.senderId == me })
        }
        var row = MessageRow(
            id: id,
            eventId: event.eventOrTransactionId,
            sender: event.sender,
            senderName: name,
            senderAvatar: avatar,
            date: Date(timeIntervalSince1970: TimeInterval(event.timestamp) / 1000),
            body: body,
            isOwn: event.isOwn,
            isEdited: edited,
            reply: reply,
            reactions: reactions,
            showsHeader: true,
            dayDivider: nil,
            isPending: !event.isRemote,
            card: card,
            membership: membership
        )
        if isCall { row.callCount = 1 }
        row.music = card == nil ? music : nil
        row.poll = poll
        row.imageThumbnail = imageThumbnail
        // A bot card or a song keeps its own look; everything else gets the desktop's rendering.
        if card == nil && music == nil {
            row.rich = extras.rich
            row.richItalic = extras.italic
            row.video = extras.video
            row.location = extras.location
            if !isSticker { row.caption = extras.caption; row.captionRich = extras.captionRich }
            if previews, let text = extras.previewText {
                row.previewURLs = LinkPreviewURLs.find(in: text)
            }
        }
        if case .text(let text) = body {
            let mentioned = MentionText.userIds(in: text)
            row.mentionedUserIds = mentioned
            row.mentionsMe = !event.isOwn && (text.contains("@room") || mentioned.contains(me))
        }
        row.isSticker = isSticker
        return row
    }

    private static func body(of message: MessageContent) -> MessageRow.Body {
        switch message.msgType {
        case .text(let text): return .text(Self.text(text.body, formatted: text.formatted))
        case .emote(let emote): return .text("_\(Self.text(emote.body, formatted: emote.formatted))_")
        case .notice(let notice): return .text(Self.text(notice.body, formatted: notice.formatted))
        case .image(let image):
            return .image(image.source, filename: image.filename,
                          width: image.info?.width.map { CGFloat($0) }, height: image.info?.height.map { CGFloat($0) })
        case .video(let video): return .file("🎬 \(video.filename)", source: video.source, mimeType: video.info?.mimetype)
        case .audio(let audio): return .audio(AudioAttachment(audio))
        case .file(let file): return .file("📎 \(file.filename)", source: file.source, mimeType: file.info?.mimetype)
        default: return .text(message.body)
        }
    }

    /// The plain body, unless the HTML body has mentions the plain body may only name in passing.
    private static func text(_ body: String, formatted: FormattedBody?) -> String {
        guard let formatted, case .html = formatted.format, let markdown = MentionText.markdown(fromHTML: formatted.body) else { return body }
        return markdown
    }

    /// One line for reply previews and the direct message list.
    static func preview(of content: TimelineItemContent) -> String? {
        guard case .msgLike(let like) = content else { return nil }
        switch like.kind {
        case .message(let message):
            switch message.msgType {
            case .image: return "📷 Photo"
            case .video: return "🎬 Video"
            case .audio(let audio): return audio.voice != nil ? "🎤 Voice message" : "🔊 Audio"
            case .file(let file): return "📎 \(file.filename)"
            default: return message.body
            }
        case .poll(let question, _, _, _, _, _, _): return "📊 \(question)"
        case .sticker: return "Sticker"
        case .redacted: return "Message deleted"
        case .unableToDecrypt: return "🔒 Encrypted message"
        default: return nil
        }
    }

    private static func membership(_ change: MembershipChange?) -> TimelineLayout.Membership? {
        switch change {
        case .joined?, .invitationAccepted?, .knockAccepted?: return .joined
        case .left?: return .left
        case .invited?: return .invited
        case .banned?, .kickedAndBanned?: return .banned
        case .unbanned?: return .unbanned
        case .kicked?: return .removed
        case .invitationRejected?: return .declined
        default: return nil
        }
    }
}

/// The people typing in one room (TimelineController.typing), observed only by TypingIndicator.
@MainActor
final class TypingStore: ObservableObject {
    @Published var userIds: [String] = []
}
