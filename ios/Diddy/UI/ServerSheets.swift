import MatrixRustSDK
import SwiftUI

/// The rail's plus button, as on Discord: make a server or join one.
struct AddServerView: View {
    @ObservedObject var account: MatrixAccount
    @EnvironmentObject private var navigator: AppNavigator
    @Environment(\.dismiss) private var dismiss
    @State private var creating = false
    @State private var serverBeforeCreating: String?
    @State private var address = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(L("ios.remainingUI.addressOrLink"), text: $address)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button(L("ios.remainingUI.joinServer")) { run { try await join() } }
                        .disabled(address.trimmingCharacters(in: .whitespaces).isEmpty || busy)
                } header: {
                    Text(L("ios.remainingUI.joinAServer"))
                } footer: {
                    Text(L("ios.remainingUI.forExampleCommunityMatrixOrgOrAMatrixToLink"))
                }
                Section {
                    Button(L("ios.remainingUI.createAServer")) { serverBeforeCreating = navigator.server; creating = true }
                } header: {
                    Text(L("ios.remainingUI.createYourOwn"))
                } footer: {
                    Text(L("ios.remainingUI.chooseWhoCanJoinTheAddressEncryptionAndMore"))
                }
                if let error { Text(error).foregroundStyle(Theme.danger) }
                if busy { HStack { Spacer(); ProgressView(); Spacer() } }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.sidebar.ignoresSafeArea())
            .navigationTitle(L("ios.finalUI.addAServer"))
            .navigationBarTitleDisplayMode(.inline)
            .tint(Theme.accent)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("ios.settings.cancel")) { dismiss() } } }
            .sheet(isPresented: $creating, onDismiss: { if navigator.server != serverBeforeCreating { dismiss() } }) {
                CreateSpaceView(account: account)
            }
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        busy = true
        error = nil
        Task {
            do { try await work() } catch { self.error = error.friendlyMessage }
            busy = false
        }
    }

    private func join() async throws {
        let id = try await account.joinServer(from: address)
        dismiss()
        if account.spaces.contains(where: { $0.roomId == id }) {
            navigator.server = id
        } else {
            navigator.open(id, account: account)
        }
    }
}

/// Finds people on the homeserver (or takes a full `@user:server`), for invites and new DMs.
private struct UserSearch: View {
    @ObservedObject var account: MatrixAccount
    @Binding var query: String
    let action: (String) -> Void
    @State private var results: [UserProfile] = []
    @State private var status: String?

    /// A complete ID is always offered, the directory only knows some users.
    private var typedId: String? {
        let text = query.trimmingCharacters(in: .whitespaces)
        return text.hasPrefix("@") && text.contains(":") && !results.contains { $0.userId == text } ? text : nil
    }

    var body: some View {
        Group {
            if let typedId {
                Button { action(typedId) } label: {
                    PersonRow(name: MatrixAccount.localpart(typedId), subtitle: typedId, avatarUrl: nil, account: account)
                }
                .listRowBackground(Color.clear)
            }
            ForEach(results, id: \.userId) { user in
                Button { action(user.userId) } label: {
                    PersonRow(name: user.displayName ?? MatrixAccount.localpart(user.userId), subtitle: user.userId, avatarUrl: user.avatarUrl, account: account)
                }
                .listRowBackground(Color.clear)
            }
            if let status, typedId == nil {
                Text(status).font(.footnote).foregroundStyle(Theme.muted).listRowBackground(Color.clear)
            }
            // SwiftUI never runs a task on an empty view, so the search hangs off a row that is always there.
            Color.clear.frame(height: 0)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .task(id: query) { await search() }
        }
    }

    private func search() async {
        let term = query.trimmingCharacters(in: .whitespaces)
        status = nil
        guard term.count >= 2 else { results = []; return }
        try? await Task.sleep(nanoseconds: 300_000_000) // wait for a pause in typing
        guard !Task.isCancelled else { return }
        do {
            let found = try await account.searchUsers(term)
            guard !Task.isCancelled else { return }
            results = found
            status = found.isEmpty ? "No one found. You can also enter a full ID like @friend:matrix.org." : nil
        } catch {
            guard !Task.isCancelled else { return }
            results = []
            status = error.friendlyMessage
        }
    }
}

struct NewMessageView: View {
    @ObservedObject var account: MatrixAccount
    @EnvironmentObject private var navigator: AppNavigator
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let error { Text(error).foregroundStyle(Theme.danger).listRowBackground(Color.clear) }
                UserSearch(account: account, query: $query) { start($0) }
                if query.count < 2 {
                    Text(L("ios.finalUI.searchByNameOrEnterAFullIdLikeFriendMatrixOrg"))
                        .font(.footnote).foregroundStyle(Theme.muted).listRowBackground(Color.clear)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.sidebar.ignoresSafeArea())
            .overlay { if busy { ProgressView() } }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: L("ios.search.findSomeone"))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .navigationTitle(L("nav.home.newMessage"))
            .navigationBarTitleDisplayMode(.inline)
            .tint(Theme.accent)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("ios.settings.cancel")) { dismiss() } } }
        }
    }

    private func start(_ userId: String) {
        busy = true
        Task {
            do {
                let id = try await account.directMessage(with: userId)
                try await account.waitForRoom(id)
                dismiss()
                navigator.open(id, account: account)
            } catch { self.error = error.friendlyMessage }
            busy = false
        }
    }
}

struct InviteView: View {
    @ObservedObject var account: MatrixAccount
    let roomId: String
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var link: String?
    @State private var invited: Set<String> = []
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let link, let url = URL(string: link) {
                    Section {
                        ShareLink(item: url) { Label(L("ios.finalUI.shareInviteLink"), systemImage: "square.and.arrow.up") }
                            .listRowBackground(Color.clear)
                        Button { UIPasteboard.general.string = link } label: { Label(L("ios.finalUI.copyInviteLink"), systemImage: "link") }
                            .listRowBackground(Color.clear)
                    }
                }
                if !invited.isEmpty {
                    Section(L("ios.finalUI.invited")) {
                        ForEach(Array(invited), id: \.self) { userId in
                            Label(userId, systemImage: "checkmark.circle.fill").foregroundStyle(Theme.online)
                                .listRowBackground(Color.clear)
                        }
                    }
                }
                if let error { Text(error).foregroundStyle(Theme.danger).listRowBackground(Color.clear) }
                Section {
                    UserSearch(account: account, query: $query) { invite($0) }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.sidebar.ignoresSafeArea())
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: L("ios.search.nameOrUser"))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .navigationTitle(L("ios.chatMore.invitePeople"))
            .navigationBarTitleDisplayMode(.inline)
            .tint(Theme.accent)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L("ios.settings.done")) { dismiss() } } }
            .task { link = try? await account.room(roomId)?.matrixToPermalink() }
        }
    }

    private func invite(_ userId: String) {
        Task {
            do {
                try await account.room(roomId)?.inviteUserById(userId: userId)
                invited.insert(userId)
                query = ""
                error = nil
            } catch { self.error = error.friendlyMessage }
        }
    }
}

/// Opened by tapping a channel's name: topic, members, leave, and editing for those allowed to.
struct ChannelInfoView: View {
    @ObservedObject var account: MatrixAccount
    let roomId: String
    @EnvironmentObject private var navigator: AppNavigator
    @Environment(\.dismiss) private var dismiss
    @State private var showMembers = false
    @State private var showInvite = false
    @State private var showSettings = false
    @State private var confirmLeave = false
    @State private var canEdit = false
    @State private var name = ""
    @State private var topic = ""
    @State private var error: String?

    private var summary: RoomSummary? { account.summary(for: roomId) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 12) {
                        AvatarView(url: summary?.avatarUrl, name: summary?.name ?? "?", size: 52, cornerRadius: 14, account: account)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(summary?.name ?? "").font(.headline)
                            if let alias = summary?.canonicalAlias { Text(alias).font(.caption).foregroundStyle(Theme.muted) }
                            if summary?.isEncrypted == true {
                                Label(L("ios.finalUI.endToEndEncrypted"), systemImage: "lock.fill").font(.caption).foregroundStyle(Theme.muted)
                            }
                        }
                    }
                    if !canEdit, let text = summary?.topic, !text.isEmpty {
                        Text(text).font(.subheadline).foregroundStyle(Theme.muted)
                    }
                }
                if canEdit {
                    Section(L("settings.deviceTile.edit")) {
                        TextField(L("settings.badgeEditor.name"), text: $name)
                        TextField(L("ios.extraSettings.topic"), text: $topic, axis: .vertical)
                        Button(L("ios.finalUI.saveChanges")) { save() }
                            .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || (name == summary?.name && topic == (summary?.topic ?? "")))
                    }
                }
                Section {
                    Button { showMembers = true } label: {
                        LabeledContent {
                            Text("\(summary?.memberCount ?? 0)")
                        } label: {
                            Label(L("settings.diddyProfile.members"), systemImage: "person.2.fill")
                        }
                    }
                    if summary?.isDirect != true {
                        Button { showInvite = true } label: { Label(L("ios.chatMore.invitePeople"), systemImage: "person.badge.plus") }
                        Button { showSettings = true } label: { Label(L("ios.finalUI.channelSettings"), systemImage: "gearshape") }
                    }
                    NavigationLink {
                        MediaOverviewView(account: account, roomId: roomId)
                    } label: { Label(L("room.viewHeader.mediaFiles"), systemImage: "photo.on.rectangle") }
                }
                if let error { Text(error).foregroundStyle(Theme.danger) }
                Section {
                    Button(role: .destructive) { confirmLeave = true } label: {
                        Label(summary?.isDirect == true ? "Close Conversation" : "Leave Channel", systemImage: "rectangle.portrait.and.arrow.right")
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.sidebar.ignoresSafeArea())
            .navigationTitle(L("settings.profileCardEditor.details"))
            .navigationBarTitleDisplayMode(.inline)
            .tint(Theme.accent)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L("ios.settings.done")) { dismiss() } } }
            .sheet(isPresented: $showMembers) { MembersView(account: account, roomId: roomId) }
            .sheet(isPresented: $showInvite) { InviteView(account: account, roomId: roomId) }
            .sheet(isPresented: $showSettings) {
                RoomSettingsView(roomId: roomId, account: account, onOpenRoom: { id in
                    dismiss()
                    navigator.open(id, account: account)
                })
            }
            .confirmationDialog(L("ios.lastDynamic.leaveChannel", ["name": summary?.name ?? L("ios.lastDynamic.thisChannel")]), isPresented: $confirmLeave, titleVisibility: .visible) {
                Button(L("common.leaveRoomPrompt.leave"), role: .destructive) { leave() }
            }
            .task {
                name = summary?.name ?? ""
                topic = summary?.topic ?? ""
                if summary?.isDirect != true, let levels = try? await account.room(roomId)?.getPowerLevels() {
                    canEdit = levels.canOwnUserSendState(stateEvent: .roomName)
                }
            }
        }
    }

    private func save() {
        Task {
            do {
                guard let room = account.room(roomId) else { return }
                if name != summary?.name { try await room.setName(name: name.trimmingCharacters(in: .whitespaces)) }
                if topic != (summary?.topic ?? "") { try await room.setTopic(topic: topic) }
                await account.loadAllChannels()
                dismiss()
            } catch { self.error = error.friendlyMessage }
        }
    }

    private func leave() {
        Task {
            do {
                try await account.leave(roomId: roomId)
                dismiss()
                navigator.destination = nil
            } catch { self.error = error.friendlyMessage }
        }
    }
}
