import MatrixRustSDK
import SwiftUI
import UIKit

// The views behind moving around the chat and the extra message actions, the same as the
// desktop's: Seen by, report, delete with a reason, view source, edit history, who reacted, threads,
// pinned messages and jump to time. The rules are in Matrix/TimelineNavLogic.swift.

/// A request to show one message of the chat; a new id makes the chat act again on the same message.
struct TimelineJumpTarget: Equatable {
    let id = UUID()
    let eventId: String
}

/// Everything the chat opens from the message menu and the header menu, one sheet at a time.
enum TimelineNavSheet: Identifiable {
    case readers(eventId: String)
    case reactions(key: String, senders: [String])
    case report(eventId: String)
    case delete(MessageRow)
    case source(MessageRow)
    case history(MessageRow)
    case thread(root: String)
    case pinned
    case jumpToDate

    var id: String {
        switch self {
        case .readers(let eventId): return "readers|" + eventId
        case .reactions(let key, _): return "reactions|" + key
        case .report(let eventId): return "report|" + eventId
        case .delete(let row): return "delete|" + row.id
        case .source(let row): return "source|" + row.id
        case .history(let row): return "history|" + row.id
        case .thread(let root): return "thread|" + root
        case .pinned: return "pinned"
        case .jumpToDate: return "jumpToDate"
        }
    }
}

struct TimelineNavSheetView: View {
    @ObservedObject var account: MatrixAccount
    @ObservedObject var controller: TimelineController
    let sheet: TimelineNavSheet
    /// Closes the sheet and shows the message in the chat.
    let onJump: (String) -> Void

    var body: some View {
        switch sheet {
        case .readers(let eventId):
            TimelineNavObserver(nav: controller.nav) { nav in
                PeopleSheet(title: L("ios.uiResults.seenBy"), userIds: nav.readers(of: eventId), account: account, roomId: controller.roomId)
            }
        case .reactions(let key, let senders):
            PeopleSheet(title: "Reacted with \(key)", userIds: senders, account: account, roomId: controller.roomId)
        case .report(let eventId):
            ReportMessageSheet(account: account, roomId: controller.roomId, eventId: eventId)
        case .delete(let row):
            DeleteMessageSheet(controller: controller, row: row)
        case .source(let row):
            MessageSourceSheet(text: controller.sourceText(of: row))
        case .history(let row):
            EditHistorySheet(controller: controller, row: row)
        case .thread(let root):
            ThreadSheet(account: account, room: controller.room, rootEventId: root)
        case .pinned:
            PinnedMessagesSheet(account: account, parent: controller, onOpen: onJump)
        case .jumpToDate:
            JumpToDateSheet(account: account, roomId: controller.roomId, onOpen: onJump)
        }
    }
}

// MARK: Lines in the chat

/// The line above the first unread message, in a soft accent like the desktop (not alarm red).
struct NewMessagesDivider: View {
    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(Theme.accent.opacity(0.45)).frame(height: 1)
            Text(L("ios.chatMore.new")).font(.caption2.weight(.bold)).tracking(0.4).foregroundStyle(Theme.accent)
        }
        .padding(.horizontal, ChatStyle.edgePadding)
        .padding(.top, 10)
        .padding(.bottom, 2)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(L("ios.chatMore.newMessages"))
    }
}

/// Under a thread's first message: how many answers it has and the last one.
struct ThreadSummaryButton: View {
    let info: ThreadInfo
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 6) {
                Image(systemName: "bubble.left.and.bubble.right").font(.caption).foregroundStyle(Theme.muted)
                Text(info.replies == 1 ? L("room.threadDrawer.n1Reply") : L("room.threadDrawer.countReplies", ["count": "\(info.replies)"]))
                    .font(.caption.weight(.semibold)).foregroundStyle(Theme.text)
                if !info.latestText.isEmpty {
                    Text("\(info.latestSender): \(info.latestText)")
                        .font(.caption).foregroundStyle(Theme.faint).lineLimit(1)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption2).foregroundStyle(Theme.faint)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.elevated))
        }
        .buttonStyle(.plain)
        .padding(.leading, ChatStyle.textLeading)
        .padding(.trailing, ChatStyle.edgePadding)
        .padding(.top, 2)
        .accessibilityLabel(L("ios.lastDynamic.threadReplies", ["count": String(info.replies)]))
    }
}

/// A small note under a pinned message.
struct PinnedMarker: View {
    var body: some View {
        Label(L("ios.chatMore.pinned"), systemImage: "pin.fill")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(Theme.faint)
            .padding(.leading, ChatStyle.textLeading)
            .padding(.top, 2)
    }
}

/// Re-evaluates its content when the read marker, receipts, threads or pins change. The chat does
/// not observe `TimelineNavModel` itself, so a receipt redraws only what shows those parts.
struct TimelineNavObserver<Content: View>: View {
    @ObservedObject var nav: TimelineNavModel
    @ViewBuilder let content: (TimelineNavModel) -> Content

    var body: some View { content(nav) }
}

/// "New" above the first unread message, when this row is it.
struct NewMessagesDividerSlot: View {
    @ObservedObject var nav: TimelineNavModel
    let rowId: String

    var body: some View {
        if nav.newDividerRowId == rowId { NewMessagesDivider() }
    }
}

/// Under a message: its thread summary and the pin note, when it has them.
struct RowNavMarkers: View {
    @ObservedObject var nav: TimelineNavModel
    let rowId: String
    let eventId: String?
    /// Opens the thread with this root event.
    let onThread: (String) -> Void

    var body: some View {
        if let info = nav.snapshot.threads[rowId], let eventId {
            ThreadSummaryButton(info: info) { onThread(eventId) }
        }
        if nav.isPinned(eventId) { PinnedMarker() }
    }
}

/// Who has read the newest message: small pictures at the right under the last message. The
/// row keeps its height when nobody has read it yet, so the chat does not jump.
struct FollowingLineSlot: View {
    @ObservedObject var nav: TimelineNavModel
    let account: MatrixAccount
    let roomId: String
    /// Shows who read this event.
    let onTap: (String) -> Void

    var body: some View {
        let readers = nav.latestReaders
        ZStack(alignment: .trailing) {
            Color.clear
            if !readers.isEmpty {
                TimelineFollowingLine(userIds: readers, account: account) {
                    if let latest = nav.latestShownEventId { onTap(latest) }
                }
                .onAppear { account.resolveProfiles(readers, in: roomId) }
            }
        }
        .frame(height: 20)
    }
}

/// "Seen by Anton" or "Seen by 4" with small faces at the right under the chat, like the
/// desktop; tap for the list.
struct TimelineFollowingLine: View {
    let userIds: [String]
    @ObservedObject var account: MatrixAccount
    let onTap: () -> Void

    var body: some View {
        if !userIds.isEmpty {
            let names = userIds.map { account.name(of: $0) }
            Button(action: onTap) {
                HStack(spacing: 4) {
                    HStack(spacing: -4) {
                        ForEach(userIds.prefix(4), id: \.self) { userId in
                            AvatarView(url: account.profiles[userId]?.avatarUrl, name: account.name(of: userId), size: 16, account: account)
                                .overlay(Circle().stroke(Theme.chat, lineWidth: 1.5))
                        }
                    }
                    if userIds.count > 4 {
                        Text("+\(userIds.count - 4)").font(.caption2.weight(.semibold)).foregroundStyle(Theme.faint)
                    }
                }
                .padding(.horizontal, ChatStyle.edgePadding)
                .frame(minHeight: 20)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(TimelineNav.seenBy(names))
            .accessibilityAddTraits(.isButton)
        }
    }
}

// MARK: Sheets

/// A list of people: who has read a message, or who reacted with an emoji.
struct PeopleSheet: View {
    let title: String
    let userIds: [String]
    @ObservedObject var account: MatrixAccount
    let roomId: String
    @Environment(\.dismiss) private var dismiss
    @State private var profile: ProfileTarget?

    var body: some View {
        NavigationStack {
            List(userIds, id: \.self) { userId in
                Button { profile = ProfileTarget(userId: userId) } label: {
                    PersonRow(name: account.name(of: userId), avatarUrl: account.profiles[userId]?.avatarUrl,
                              account: account, userId: userId)
                }
                .listRowBackground(Theme.chat)
            }
            .listStyle(.plain)
            .background(Theme.chat)
            .overlay { if userIds.isEmpty { Text(L("ios.chatMore.nobodyYet")).foregroundStyle(Theme.muted) } }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("room.callChatView.close")) { dismiss() } } }
            .task { account.resolveProfiles(userIds, in: roomId) }
            .sheet(item: $profile) { UserProfileSheet(account: account, userId: $0.userId, roomId: roomId) }
        }
    }
}

/// Asks for a reason and tells the server, like the desktop's Report Message.
struct ReportMessageSheet: View {
    @ObservedObject var account: MatrixAccount
    let roomId: String
    let eventId: String
    @Environment(\.dismiss) private var dismiss
    @State private var reason = ""
    @State private var sending = false
    @State private var failed = false
    @State private var done = false

    private var trimmed: String { reason.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(L("message.main.reportThisMessageTo"))
                        .foregroundStyle(Theme.muted)
                }
                Section(L("message.main.reason")) {
                    TextField(L("message.main.reason"), text: $reason, axis: .vertical).lineLimit(1...4)
                }
                if failed {
                    Text(L("message.main.failedToReportMessage")).foregroundStyle(Theme.danger)
                }
                if done {
                    Text(L("message.main.messageHasBeenReported")).foregroundStyle(Theme.online)
                }
                Section {
                    Button(sending ? "Reporting…" : "Report", role: .destructive) { submit() }
                        .disabled(trimmed.isEmpty || sending || done)
                }
            }
            .navigationTitle(L("message.main.reportMessage"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(done ? "Close" : "Cancel") { dismiss() } } }
        }
    }

    private func submit() {
        sending = true
        failed = false
        let path = TimelineNav.reportPath(roomId: roomId, eventId: eventId)
        let body = TimelineNav.reportBody(reason: reason)
        Task {
            do {
                _ = try await account.clientRequest(path, body: body, method: "POST")
                done = true
            } catch {
                failed = true
            }
            sending = false
        }
    }
}

/// Confirms a delete and takes an optional reason, like the desktop's Delete Message.
struct DeleteMessageSheet: View {
    @ObservedObject var controller: TimelineController
    let row: MessageRow
    @Environment(\.dismiss) private var dismiss
    @State private var reason = ""
    @State private var deleting = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(L("message.main.thisActionIsIrreversible"))
                        .foregroundStyle(Theme.muted)
                }
                Section(L("profile.moderation.reasonOptional")) {
                    TextField(L("message.main.reason"), text: $reason, axis: .vertical).lineLimit(1...4)
                }
                Section {
                    Button(deleting ? "Deleting…" : "Delete", role: .destructive) {
                        deleting = true
                        Task {
                            let ok = await controller.redact(row, reason: reason)
                            deleting = false
                            if ok { dismiss() }
                        }
                    }
                    .disabled(deleting)
                }
            }
            .navigationTitle(L("message.main.deleteMessage"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("ios.settings.cancel")) { dismiss() } } }
        }
    }
}

/// The event as JSON, with a copy button.
struct MessageSourceSheet: View {
    let text: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                Text(text)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(Theme.text)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
            }
            .background(Theme.chat)
            .navigationTitle(L("ios.chatMore.messageSource"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L("room.callChatView.close")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button { UIPasteboard.general.string = text } label: { Image(systemName: "doc.on.doc") }
                        .accessibilityLabel(L("settings.matrixId.copy"))
                }
            }
        }
    }
}

/// The earlier versions of an edited message, newest first.
struct EditHistorySheet: View {
    @ObservedObject var controller: TimelineController
    let row: MessageRow
    @Environment(\.dismiss) private var dismiss
    @State private var versions: [MessageEditVersion] = []
    @State private var loading = true

    var body: some View {
        NavigationStack {
            List(versions) { version in
                VStack(alignment: .leading, spacing: 4) {
                    Text(version.text).foregroundStyle(Theme.text)
                    if let date = version.date {
                        Text("\(ChatSettings.date(date)) \(ChatSettings.time(date))").font(.caption).foregroundStyle(Theme.faint)
                    }
                }
                .listRowBackground(Theme.chat)
            }
            .listStyle(.plain)
            .background(Theme.chat)
            .overlay {
                if loading { ProgressView() }
                else if versions.isEmpty { Text(L("ios.chatMore.noEarlierVersionsFound")).foregroundStyle(Theme.muted) }
            }
            .navigationTitle(L("ios.chatMore.editHistory"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("room.callChatView.close")) { dismiss() } } }
            .task {
                versions = await controller.editHistory(of: row) ?? []
                loading = false
            }
        }
    }
}

/// The messages the room has pinned, newest first. Tapping one shows it in the chat.
struct PinnedMessagesSheet: View {
    @ObservedObject var account: MatrixAccount
    @ObservedObject var parent: TimelineController
    let onOpen: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @StateObject private var holder = TimelineHolder()

    var body: some View {
        NavigationStack {
            Group {
                if let controller = holder.controller {
                    PinnedList(account: account, parent: parent, nav: parent.nav, controller: controller, onOpen: onOpen)
                } else {
                    ProgressView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.chat)
            .navigationTitle(L("room.viewHeader.pinnedMessages"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("room.callChatView.close")) { dismiss() } } }
            .task {
                guard holder.controller == nil else { return }
                let controller = TimelineController(room: parent.room, ownUserId: parent.ownUserId,
                                                    isDirect: parent.isDirect, focus: .pinnedEvents)
                holder.controller = controller
                await controller.start()
            }
        }
    }
}

private struct PinnedList: View {
    @ObservedObject var account: MatrixAccount
    @ObservedObject var parent: TimelineController
    /// The chat's pins: `parent` no longer passes on their changes.
    @ObservedObject var nav: TimelineNavModel
    @ObservedObject var controller: TimelineController
    let onOpen: (String) -> Void

    var body: some View {
        let ids = nav.pinned
        if ids.isEmpty {
            Text(L("ios.chatMore.noPinnedMessages")).foregroundStyle(Theme.muted)
        } else if controller.rows.isEmpty {
            ProgressView()
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(controller.rows.reversed()) { row in
                        Button {
                            if let eventId = row.remoteEventId { onOpen(eventId) }
                        } label: {
                            MessageRowView(row: row, account: account, roomId: controller.roomId)
                                .allowsHitTesting(false)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            if nav.canPin, let eventId = row.remoteEventId {
                                Button(role: .destructive) {
                                    Task { await parent.setPinned(eventId: eventId, pinned: false) }
                                } label: { Label(L("message.main.unpinMessage"), systemImage: "pin.slash") }
                            }
                        }
                        Divider().background(Theme.elevated)
                    }
                }
            }
        }
    }
}

/// A thread: the root message and its answers in their own timeline, with a box to answer.
struct ThreadSheet: View {
    @ObservedObject var account: MatrixAccount
    let room: Room
    let rootEventId: String
    @Environment(\.dismiss) private var dismiss
    @StateObject private var holder = TimelineHolder()

    var body: some View {
        NavigationStack {
            Group {
                if let controller = holder.controller {
                    ThreadBody(account: account, controller: controller, rootEventId: rootEventId)
                } else {
                    ProgressView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.chat)
            .navigationTitle(L("room.threadDrawer.thread"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("room.callChatView.close")) { dismiss() } } }
            .task {
                guard holder.controller == nil else { return }
                let controller = TimelineController(room: room, ownUserId: account.userId,
                                                    isDirect: false, focus: .thread(rootEventId: rootEventId))
                holder.controller = controller
                await controller.start()
            }
        }
    }
}

private struct ThreadBody: View {
    @ObservedObject var account: MatrixAccount
    @ObservedObject var controller: TimelineController
    let rootEventId: String
    @State private var draft = ""
    @State private var sending = false
    @State private var profile: ProfileTarget?

    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(controller.rows) { row in
                            MessageRowView(
                                row: row,
                                account: account,
                                roomId: controller.roomId,
                                onProfile: { profile = ProfileTarget(userId: row.sender) },
                                onMention: { profile = ProfileTarget(userId: $0) },
                                onReact: { key in Task { await controller.toggleReaction(key, on: row) } }
                            )
                            .id(row.id)
                        }
                        Color.clear.frame(height: 4).id("threadBottom")
                    }
                }
                .onChange(of: controller.rows.last?.id) { _ in
                    withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("threadBottom", anchor: .bottom) }
                }
                .onAppear { proxy.scrollTo("threadBottom", anchor: .bottom) }
            }
            Divider().background(Theme.elevated)
            HStack(alignment: .bottom, spacing: 8) {
                TextField(L("room.threadDrawer.replyInThread"), text: $draft, axis: .vertical)
                    .lineLimit(1...5)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: 10).fill(Theme.elevated))
                Button { send() } label: {
                    Image(systemName: "arrow.up.circle.fill").font(.system(size: 30))
                }
                .disabled(trimmed.isEmpty || sending)
                .accessibilityLabel(L("room.voiceRecorderButton.send"))
            }
            .padding(10)
            .background(Theme.chat)
        }
        .sheet(item: $profile) { UserProfileSheet(account: account, userId: $0.userId, roomId: controller.roomId) }
        .alert(L("ios.composer.message"), isPresented: Binding(get: { controller.sendError != nil }, set: { if !$0 { controller.sendError = nil } })) {
            Button(L("settings.localPlugins.ok"), role: .cancel) {}
        } message: { Text(controller.sendError ?? "") }
    }

    private func send() {
        let text = draft
        sending = true
        Task {
            if await controller.sendInThread(text: text, root: rootEventId), draft == text { draft = "" }
            sending = false
        }
    }
}

/// Jump to Time: picks a moment, asks the server for the first event after it and shows it.
struct JumpToDateSheet: View {
    @ObservedObject var account: MatrixAccount
    let roomId: String
    let onOpen: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var date = Date()
    @State private var working = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section(L("room.jumpToTime.preset")) {
                    HStack(spacing: 8) {
                        presetButton(L("settings.deviceTile.today")) { date = TimelineNav.presets(now: Date(), calendar: Calendar.current).today }
                        presetButton(L("settings.deviceTile.yesterday")) { date = TimelineNav.presets(now: Date(), calendar: Calendar.current).yesterday }
                        presetButton(L("room.jumpToTime.beginning")) { date = Date(timeIntervalSince1970: 1) }
                    }
                }
                Section {
                    DatePicker(L("ios.chatMore.dateAndTime"), selection: $date, in: ...Date(), displayedComponents: [.date, .hourAndMinute])
                        .datePickerStyle(.graphical)
                }
                if let error {
                    Text(error).foregroundStyle(Theme.danger)
                }
                Section {
                    Button(working ? "Looking…" : "Open Timeline") { jump() }
                        .disabled(working)
                }
            }
            .navigationTitle(L("room.viewHeader.jumpToTime"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("ios.settings.cancel")) { dismiss() } } }
        }
    }

    private func presetButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .buttonStyle(.bordered)
    }

    private func jump() {
        working = true
        error = nil
        let path = TimelineNav.timestampToEventPath(roomId: roomId, date: date)
        Task {
            do {
                let json = try await account.clientRequest(path)
                if let eventId = json["event_id"] as? String {
                    onOpen(eventId)
                } else {
                    error = L("ios.errorsExtra.theServerDidNotFindAMessageAtThatTime")
                }
            } catch {
                self.error = error.friendlyMessage
            }
            working = false
        }
    }
}
