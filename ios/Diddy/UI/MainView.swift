import MatrixRustSDK
import SwiftUI

/// What the detail column shows.
enum Destination: Hashable {
    case text(String)
    case voice(String)
}

/// Where the app is showing; anything can send you to a room, like Message on a profile card.
@MainActor
final class AppNavigator: ObservableObject {
    @Published var server: String? {
        didSet { UserDefaults.standard.set(server, forKey: "diddy.lastServer") }
    }
    @Published var destination: Destination?
    @Published var shellLink: ShellRoomLink?
    @Published var searchTarget: SearchEventTarget?
    /// The tab on iPhone (PhoneShell.swift); the iPad shows the rail and the channels instead.
    @Published var tab: PhoneTab = .chats

    init() { server = UserDefaults.standard.string(forKey: "diddy.lastServer") }

    func open(_ roomId: String, account: MatrixAccount) {
        server = account.server(of: roomId)
        tab = server == nil ? .chats : .servers
        destination = account.destination(for: roomId)
    }
}

/// Discord mobile layout: server rail on the far left, the selected server's channels next to it,
/// the channel itself as the detail (pushed on iPhone, side by side on iPad).
struct MainView: View {
    @ObservedObject var account: MatrixAccount
    @EnvironmentObject private var app: AppModel
    @EnvironmentObject private var calls: CallManager
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var navigator = AppNavigator()
    @StateObject private var savedMessages = SavedMessagesStore()
    @State private var showSettings = false
    @State private var showQuickSwitch = false
    @State private var showWelcome = false
    /// How far the open chat is pulled aside by the edge swipe (iPhone portrait).
    @State private var chatEdgeOffset: CGFloat = 0
    @ObservedObject private var themes = ThemeStore.shared
    /// Things shared from other apps through the share sheet (App/ShareInbox.swift).
    @ObservedObject private var inbox = ShareInbox.shared
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    var body: some View {
        GeometryReader { proxy in
            // iPhone in landscape (#212): the list and the chat side by side like on the iPad, instead
            // of the portrait tabs stretched across the whole width.
            if sizeClass == .compact, verticalSizeClass == .compact, proxy.size.width >= 600 {
                landscapeLayout
            } else if sizeClass == .compact {
                phoneLayout(width: proxy.size.width)
            } else {
                splitLayout
            }
        }
        // A new theme rebuilds the screens (the Theme colours are plain values); the sheets and
        // the navigator stay, so Settings remains open while you pick. The sheets below are their
        // own presentations and rebuild themselves (diddySheetAppearance).
        .id(themes.id)
        .environmentObject(navigator)
        .environmentObject(savedMessages)
        .sheet(isPresented: $showSettings) {
            SettingsSheet(account: account)
        }
        .fullScreenCover(isPresented: $calls.showCallScreen) {
            if let call = calls.current {
                NavigationStack {
                    VoiceChannelView(account: account, roomId: call.roomId, showsClose: true)
                }
                .environmentObject(navigator)
                .diddySheetAppearance()
            }
        }
        .callSwitchAlert(calls)
        .alert(L("ios.chatMore.savedMessages"), isPresented: Binding(get: { savedMessages.error != nil }, set: { if !$0 { savedMessages.error = nil } })) {
            Button(L("ios.common.ok"), role: .cancel) {}
        } message: { Text(savedMessages.error ?? "") }
        .alert(L("ios.calls.moreVoice"), isPresented: Binding(get: { calls.error != nil }, set: { if !$0 { calls.error = nil } })) {
            Button(L("ios.common.ok"), role: .cancel) {}
        } message: {
            Text(calls.error ?? "")
        }
        .task {
            await savedMessages.refresh(account: account)
            account.diddyOptionsRooms.formUnion(UserDefaults.standard.stringArray(forKey: "diddy.lightOptionsRooms.\(account.id)") ?? [])
            await account.loadAllChannels()
        }
        // Nameplates, name styles and badges of everyone; again once the room list has arrived.
        .task(id: account.rooms.isEmpty) { await account.loadDiddyProfiles() }
        // MyInstants sounds of the soundboard from your other devices (#248).
        .task(id: account.id) { SoundboardSync.shared.start(account: account) }
        .onChange(of: account.spaces.map(\.roomId)) { ids in
            // The server you were on may be gone: you left it, or were removed.
            if let server = navigator.server, !ids.contains(server) { navigator.server = nil }
            Task { await account.loadAllChannels() }
        }
        .onAppear { openRequestedRoom() }
        .onChange(of: app.openRequest) { _ in openRequestedRoom() }
        .onChange(of: scenePhase) { phase in
            guard phase == .active else { return }
            let account = account
            let saved = savedMessages
            Task {
                // Independent of each other, so side by side.
                async let resumed: Void = account.resume()
                async let savedRefreshed: Void = saved.refresh(account: account)
                SoundboardSync.shared.start(account: account)
                _ = await (resumed, savedRefreshed)
                // Back in the app: pick up profile changes made on another device meanwhile (#207).
                await account.loadDiddyProfiles(staleAfter: 15)
            }
        }
        // Online status of DM partners and others, and your own (PresenceViews.swift).
        .presenceUpdates(account: account)
        // Verification requests from your other devices and other people (VerificationViews.swift).
        .verificationRequests(account: account)
        .background(shortcuts)
        .sheet(isPresented: $showQuickSwitch) { QuickSwitchView(account: account).environmentObject(navigator).diddySheetAppearance() }
        .sheet(isPresented: $showWelcome, onDismiss: finishWelcome) {
            DiddyWelcomeView(account: account, onFinish: { finishWelcome(); showWelcome = false }).diddySheetAppearance()
        }
        .sheet(item: $navigator.shellLink) { ShellJoinRoomView(account: account, link: $0).environmentObject(navigator).diddySheetAppearance() }
        // "Send to …" after sharing from Photos, Apple Music, Safari, …: the picked chat opens
        // with the share in its composer.
        .sheet(item: $inbox.incoming) { share in
            ShareTargetSheet(account: account, inbox: inbox, share: share) { roomId in
                inbox.stage(inbox.incoming ?? share, roomId: roomId)
                navigator.open(roomId, account: account)
            }
            .diddySheetAppearance()
        }
        .task(id: account.id) { showWelcome = !UserDefaults.standard.bool(forKey: "diddy.welcome.done.\(account.id)") }
    }
}

extension MainView {
    /// iPhone in portrait: tabs at the bottom (Chats, Servers, Activity, You), the open chat lying
    /// over them. The list stays drawn underneath, so the swipe back from the edge (EdgeSwipeBack)
    /// uncovers it as the chat moves out; a split view only drew it once the chat was gone, and the
    /// gap showed black.
    private func phoneLayout(width: CGFloat) -> some View {
        let open = navigator.destination != nil
        // 0 with the chat fully in place, 1 when it is out of the way
        let uncovered = open ? min(1, chatEdgeOffset / max(width, 1)) : 1
        return ZStack {
            PhoneHome(account: account, showSettings: $showSettings, showSearch: $showQuickSwitch)
                .background(Theme.sidebar.ignoresSafeArea())
                // a little behind and darker while the chat covers it, like a system push
                .offset(x: -(1 - uncovered) * width * 0.25)
                .overlay {
                    Color.black.opacity((1 - uncovered) * 0.25)
                        .ignoresSafeArea()
                        .allowsHitTesting(false)
                }
                .accessibilityHidden(open)
                // Hidden under the chat: looping nameplates pause (DiddyNameplateBackdrop).
                .environment(\.isCoveredByChat, open && chatEdgeOffset == 0)
            if let destination = navigator.destination {
                // The edge swipe moves the whole stack: its background is opaque, so moving only
                // the chat inside it showed black where the list should come back.
                NavigationStack { detail(destination) }
                    .environment(\.chatEdgeOffset, $chatEdgeOffset)
                    // A soft edge while it moves; a shadow on the whole stack would draw the
                    // chat off screen all the time.
                    .overlay(alignment: .leading) {
                        if chatEdgeOffset > 0 {
                            LinearGradient(colors: [.clear, .black.opacity(0.3)], startPoint: .leading, endPoint: .trailing)
                                .frame(width: 14)
                                .offset(x: -14)
                                .ignoresSafeArea()
                                .allowsHitTesting(false)
                        }
                    }
                    .offset(x: chatEdgeOffset)
                    .transition(.move(edge: .trailing))
                    .zIndex(1)
            }
        }
        .animation(.easeOut(duration: 0.25), value: navigator.destination)
    }

    @ViewBuilder
    private func detail(_ destination: Destination) -> some View {
        switch destination {
        case .text(let roomId):
            ChatView(account: account, roomId: roomId)
                .id(roomId)
        case .voice(let roomId):
            VoiceChannelView(account: account, roomId: roomId)
                .id(roomId)
        }
    }

    /// iPad: server rail and channels beside the chat.
    private var splitLayout: some View {
        NavigationSplitView {
            HStack(spacing: 0) {
                ServerRail(account: account, selection: $navigator.server)
                ChannelSidebar(
                    account: account,
                    server: navigator.server,
                    destination: $navigator.destination,
                    showSettings: $showSettings,
                    showSearch: $showQuickSwitch
                )
            }
            .background(Theme.sidebar)
            .toolbar(.hidden, for: .navigationBar)
            .navigationSplitViewColumnWidth(min: 320, ideal: 360, max: 420)
        } detail: {
            NavigationStack {
                switch navigator.destination {
                case .text(let roomId)?:
                    ChatView(account: account, roomId: roomId)
                        .id(roomId)
                case .voice(let roomId)?:
                    VoiceChannelView(account: account, roomId: roomId)
                        .id(roomId)
                case nil:
                    EmptyChannelView()
                }
            }
        }
        .navigationSplitViewStyle(.balanced)
    }

    /// iPhone in landscape: tabs and lists on the left, the open chat (or channel) on the right.
    private var landscapeLayout: some View {
        HStack(spacing: 0) {
            PhoneHome(account: account, showSettings: $showSettings, showSearch: $showQuickSwitch)
                .frame(width: 340)
                .background(Theme.sidebar)
            Divider()
            NavigationStack {
                switch navigator.destination {
                case .text(let roomId)?:
                    ChatView(account: account, roomId: roomId)
                        .id(roomId)
                case .voice(let roomId)?:
                    VoiceChannelView(account: account, roomId: roomId)
                        .id(roomId)
                case nil:
                    EmptyChannelView()
                }
            }
            .environment(\.chatBesideList, true)
        }
        .background(Theme.chat.ignoresSafeArea())
    }

    private func finishWelcome() { UserDefaults.standard.set(true, forKey: "diddy.welcome.done.\(account.id)") }
    private var shortcuts: some View {
        Group {
            // The only Escape in the app: closes the topmost sheet. Sheets with unsaved changes
            // (interactiveDismissDisabled) stay open, like a swipe down.
            Button(L("ios.chatMore.closeSheet")) { closeTopSheet() }.keyboardShortcut(.cancelAction)
            Button(L("ios.chatMore.quickSwitcher")) { showQuickSwitch = true }.keyboardShortcut("k", modifiers: .command)
            Button(L("settings.page.settings")) { showSettings = true }.keyboardShortcut(",", modifiers: .command)
            Button(L("ios.chatMore.previousRoom")) { moveRoom(-1) }.keyboardShortcut(.upArrow, modifiers: .command)
            Button(L("ios.chatMore.nextRoom")) { moveRoom(1) }.keyboardShortcut(.downArrow, modifiers: .command)
        }.hidden()
    }
    private func closeTopSheet() {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
        var controller = scene?.windows.first { $0.isKeyWindow }?.rootViewController
        while let presented = controller?.presentedViewController { controller = presented }
        guard let top = controller, let presenter = top.presentingViewController, !top.isModalInPresentation else { return }
        if presenter.presentingViewController == nil {
            // A sheet of this screen: also reset its flag so it can open again.
            showSettings = false; showQuickSwitch = false; showWelcome = false
            navigator.shellLink = nil
        }
        top.dismiss(animated: true)
    }
    private func moveRoom(_ step: Int) {
        let ids: [String]
        if let server = navigator.server {
            ids = (account.categories[server] ?? []).flatMap { $0.channels }.filter { account.isJoined($0) }.map(\.roomId)
        } else { ids = (account.directMessages + account.roomsOutsideServers).map(\.id) }
        let current: String?
        switch navigator.destination { case .text(let id)?, .voice(let id)?: current = id; case nil: current = nil }
        if let next = ShellNavigation.neighbor(of: current, in: ids, step: step) { navigator.open(next, account: account) }
    }

    /// A tapped notification for this account.
    private func openRequestedRoom() {
        guard let request = app.openRequest, request.accountId == account.id else { return }
        app.openRequest = nil
        navigator.open(request.roomId, account: account)
    }
}

struct EmptyChannelView: View {
    var body: some View {
        ZStack {
            Theme.chat.ignoresSafeArea()
            VStack(spacing: 12) {
                Image("DiddyLogo").resizable().frame(width: 72, height: 72).opacity(0.8)
                Text(L("ios.list.pickConversation")).font(.headline).foregroundStyle(Theme.muted)
            }
        }
    }
}

// MARK: - Channel list

struct ChannelSidebar: View {
    @ObservedObject var account: MatrixAccount
    let server: String?
    @Binding var destination: Destination?
    @Binding var showSettings: Bool
    /// The quick switcher of the whole app (also Command-K), opened from the magnifier in the header.
    @Binding var showSearch: Bool
    /// The iPhone's tabs: a large title, round buttons, the chat list with times and previews, and
    /// no user panel or plugin dock at the bottom (those live in the You tab).
    var phone = false
    @EnvironmentObject private var calls: CallManager
    @State private var joinError: String?
    @State private var showRecovery = false
    @State private var showSaved = false
    @State private var filter = ""
    @State private var joining: Set<String> = []
    @State private var sheet: SidebarSheet?
    @State private var leavingServer: String?
    @State private var joiningAll = false
    @State private var leaveRequest: LeaveRequest?

    private enum SidebarSheet: Identifiable {
        case members(String), invite(String), createChannel(String), newMessage, roomSettings(String)
        case manage(String), createRoom, explore, preview(PublicRoomEntry, [String])
        var id: String {
            switch self {
            case .members(let id): return "members\(id)"
            case .invite(let id): return "invite\(id)"
            case .createChannel(let id): return "create\(id)"
            case .newMessage: return "new"
            case .roomSettings(let id): return "settings\(id)"
            case .manage(let id): return "manage\(id)"
            case .createRoom: return "createRoom"
            case .explore: return "explore"
            case .preview(let entry, _): return "preview\(entry.roomId)"
            }
        }
    }

    /// A room the long-press menu asked to leave, waiting for the answer.
    private struct LeaveRequest: Identifiable {
        let id: String
        let name: String
        let isDirect: Bool
        let inServer: Bool
    }

    private var query: String { filter.trimmingCharacters(in: .whitespaces) }

    private func matches(_ name: String) -> Bool {
        query.isEmpty || name.localizedCaseInsensitiveContains(query)
    }

    var body: some View {
        VStack(spacing: 0) {
            if phone { phoneHeader } else { header }
            ShellSyncBanner(account: account)
            ShellUpdateNotice()
            if account.needsRecovery {
                Button { showRecovery = true } label: {
                    Label(L("ios.chatMore.verifyThisDeviceToReadEncryptedMessages"), systemImage: "lock.shield")
                        .font(.footnote.weight(.semibold))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.accent.opacity(0.25)))
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 8)
                .padding(.bottom, 6)
            }
            searchField
            if phone && server == nil { PhoneCallCard(account: account) }
            List(selection: $destination) {
                if let server {
                    serverChannels(server)
                } else {
                    homeChannels
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .refreshable {
                if let server { await account.loadChannels(spaceId: server) }
            }
            if let call = calls.current, !(phone && server == nil) {
                VoiceStatusBar(session: call)
            }
            DiddyServerNotice(account: account)
            if !phone {
                PluginDockView()
                UserPanel(account: account, showSettings: $showSettings)
            }
        }
        .background(Theme.sidebar)
        .alert(L("ios.list.couldNotJoin"), isPresented: Binding(get: { joinError != nil }, set: { if !$0 { joinError = nil } })) {
            Button(L("ios.common.ok"), role: .cancel) {}
        } message: { Text(joinError ?? "") }
        .leaveServerDialog(account: account, serverId: $leavingServer) { joinError = $0 }
        .sheet(isPresented: $showRecovery) { RecoveryView(account: account) }
        .sheet(isPresented: $showSaved) { SavedMessagesView(account: account).diddySheetAppearance() }
        .sheet(item: $sheet) { sheet in
            switch sheet {
            case .members(let id): MembersView(account: account, roomId: id, title: serverName)
            case .invite(let id): InviteView(account: account, roomId: id)
            case .createChannel(let id): CreateRoomView(account: account, parentId: id)
            case .newMessage: NewMessageView(account: account)
            case .roomSettings(let id):
                RoomSettingsView(roomId: id, account: account, onOpenRoom: { destination = account.destination(for: $0) })
            case .manage(let id): ManageServerView(account: account, serverId: id)
            case .createRoom: CreateRoomView(account: account)
            case .explore: ExploreView(account: account)
            case .preview(let entry, let via): PublicRoomPreviewSheet(account: account, entry: entry, via: via)
            }
        }
        .confirmationDialog(
            leaveRequest.map { $0.isDirect ? "Close \($0.name)?" : "Leave \($0.name)?" } ?? "",
            isPresented: Binding(get: { leaveRequest != nil }, set: { if !$0 { leaveRequest = nil } }),
            titleVisibility: .visible,
            presenting: leaveRequest
        ) { request in
            Button(RoomMenuWording.leaveTitle(isDirect: request.isDirect, inServer: request.inServer), role: .destructive) {
                leave(request)
            }
            Button(L("settings.deviceTile.cancel"), role: .cancel) {}
        } message: { request in
            if request.isDirect {
                Text(L("ios.list.conversationDisappears"))
            } else {
                Text(L("ios.lastDynamic.leaveRoom", ["kind": RoomMenuWording.noun(isDirect: false, inServer: request.inServer).lowercased()]))
            }
        }
        .task { await account.watchNotificationSettings() }
        .task(id: account.rooms.count) {
            // The count climbs in steps while the room list fills: read once it settles.
            try? await Task.sleep(nanoseconds: 700_000_000)
            guard !Task.isCancelled else { return }
            await account.refreshNotifyLevels()
        }
    }

    /// Long press on a room, like desktop's room menu.
    @ViewBuilder
    private func roomMenu(_ roomId: String) -> some View {
        RoomContextMenu(
            account: account,
            roomId: roomId,
            onInvite: { sheet = .invite($0) },
            onSettings: { sheet = .roomSettings($0) },
            onLeave: { id in
                let summary = account.summary(for: id)
                leaveRequest = LeaveRequest(
                    id: id,
                    name: summary?.name ?? "this room",
                    isDirect: summary?.isDirect == true,
                    inServer: account.server(of: id) != nil
                )
            },
            onError: { joinError = $0 }
        )
    }

    private func leave(_ request: LeaveRequest) {
        Task {
            do {
                try await account.leave(roomId: request.id)
                switch destination {
                case .text(let id)?, .voice(let id)?:
                    if id == request.id { destination = nil }
                case nil:
                    break
                }
            } catch { joinError = error.friendlyMessage }
        }
    }

    private var header: some View {
        HStack(spacing: 4) {
            if let server {
                Menu {
                    serverMenu(server)
                } label: {
                    HStack(spacing: 4) {
                        Text(serverName).font(.headline).foregroundStyle(Theme.text).lineLimit(1)
                        Image(systemName: "chevron.down").font(.caption.weight(.bold)).foregroundStyle(Theme.muted)
                    }
                }
                .accessibilityLabel(L("ios.accessibility.serverMenu", ["name": serverName]))
                Spacer()
                headerButton("magnifyingglass", label: L("settings.page.search")) { showSearch = true }
                headerButton("person.2.fill", label: L("room.viewHeader.members")) { sheet = .members(server) }
            } else {
                Text(serverName).font(.headline).foregroundStyle(Theme.text).lineLimit(1)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                headerButton("bookmark", label: L("ios.chatMore.savedMessages")) { showSaved = true }
                headerButton("magnifyingglass", label: L("settings.page.search")) { showSearch = true }
                Menu {
                    composeMenu
                } label: {
                    Image(systemName: "square.and.pencil").foregroundStyle(Theme.muted)
                        .frame(width: 36, height: 36)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(L("ios.chatMore.newMessageOrRoom"))
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 8)
        .frame(height: 52)
    }

    @ViewBuilder
    private func serverMenu(_ server: String) -> some View {
        ServerMenuItems(
            account: account,
            serverId: server,
            onInvite: { sheet = .invite(server) },
            onCreateChannel: { sheet = .createChannel(server) },
            onManage: { sheet = .manage(server) },
            onSettings: { sheet = .roomSettings(server) },
            onJoinAll: joinAllAction(server),
            onLeave: { leavingServer = server }
        )
    }

    @ViewBuilder
    private var composeMenu: some View {
        Button { sheet = .newMessage } label: { Label(L("nav.home.newMessage"), systemImage: "square.and.pencil") }
        Button { sheet = .createRoom } label: { Label(L("nav.createRoom.createRoom"), systemImage: "plus.bubble") }
        Divider()
        Button { sheet = .explore } label: { Label(L("nav.explore.explore"), systemImage: "safari") }
    }

    /// The iPhone header: a large "Chats" with the compose button, or the server's name (its menu)
    /// with round Search and Members buttons.
    private var phoneHeader: some View {
        HStack(spacing: 8) {
            if let server {
                Menu {
                    serverMenu(server)
                } label: {
                    HStack(spacing: 5) {
                        Text(serverName).font(.title2.bold()).foregroundStyle(Theme.text).lineLimit(1)
                        Image(systemName: "chevron.down").font(.footnote.weight(.bold)).foregroundStyle(Theme.muted)
                    }
                }
                .accessibilityLabel(L("ios.accessibility.serverMenu", ["name": serverName]))
                Spacer(minLength: 8)
                roundButton("magnifyingglass", label: L("settings.page.search")) { showSearch = true }
                roundButton("person.2", label: L("room.viewHeader.members")) { sheet = .members(server) }
            } else {
                Text(L("nav.direct.chats")).font(.largeTitle.bold()).foregroundStyle(Theme.text)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                Menu {
                    composeMenu
                } label: {
                    roundIcon("square.and.pencil")
                }
                .accessibilityLabel(L("ios.chatMore.newMessageOrRoom"))
            }
        }
        .padding(.leading, 18)
        .padding(.trailing, 10)
        .padding(.top, server == nil ? 6 : 2)
        .padding(.bottom, 8)
    }

    private func roundIcon(_ systemImage: String) -> some View {
        Image(systemName: systemImage)
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(Theme.text)
            .frame(width: 36, height: 36)
            .background(Circle().fill(Theme.elevated))
            .frame(width: ChatStyle.minTapSize, height: ChatStyle.minTapSize)
            .contentShape(Rectangle())
    }

    private func roundButton(_ systemImage: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { roundIcon(systemImage) }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
    }

    private func headerButton(_ systemImage: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage).foregroundStyle(Theme.muted)
                .frame(width: 36, height: 36)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private var searchField: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass").font(.footnote).foregroundStyle(Theme.faint)
            TextField(phone ? "Search" : (server == nil ? "Find a conversation" : "Find a channel"), text: $filter)
                .font(.subheadline)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
            if !filter.isEmpty {
                Button { filter = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.faint) }
                    .accessibilityLabel(L("settings.profileSettingsUI.clear"))
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, phone ? 9 : 7)
        .background(RoundedRectangle(cornerRadius: phone ? 11 : 8, style: .continuous).fill(phone ? Theme.elevated : Theme.rail))
        .padding(.horizontal, phone ? 16 : 10)
        .padding(.bottom, phone ? 8 : 6)
    }

    private var serverName: String {
        guard let server else { return L("nav.home.directMessages") }
        return account.spaces.first { $0.roomId == server }?.displayName ?? "Server"
    }

    /// Join All Channels only shows in the server menu while some channels are not joined yet.
    private func joinAllAction(_ server: String) -> (() -> Void)? {
        if account.unjoinedChannels(inSpace: server).isEmpty { return nil }
        return { joinAll(server) }
    }

    private func joinAll(_ server: String) {
        joiningAll = true
        Task {
            let failed = await account.joinAllChannels(inSpace: server)
            joiningAll = false
            if failed > 0 { joinError = "\(failed) channel(s) could not be joined. They may need an invite." }
        }
    }

    @ViewBuilder
    private var homeChannels: some View {
        let invites = account.invites.filter { matches($0.name) }
        if !invites.isEmpty {
            Section {
                ForEach(invites) { invite in
                    InviteRow(account: account, invite: invite) { joinError = $0 }
                        .listRowBackground(Color.clear)
                }
            } header: { sectionHeader("Invites") }
        }
        if phone {
            phoneChats
        } else {
        let favourites = (account.directMessages + account.roomsOutsideServers).filter { $0.isFavourite && matches($0.name) }
        if !favourites.isEmpty {
            Section {
                ForEach(favourites) { room in
                    RoomRow(account: account, room: room, icon: room.isDirect ? nil : "number")
                        .tag(Destination.text(room.id))
                        .listRowBackground(rowBackground(.text(room.id)))
                        .contextMenu { roomMenu(room.id) }
                }
            } header: { sectionHeader("Favourites") }
        }
        let direct = account.directMessages.filter { !$0.isFavourite && matches($0.name) }
        let others = account.roomsOutsideServers.filter { !$0.isFavourite && matches($0.name) }
        if !query.isEmpty && invites.isEmpty && favourites.isEmpty && direct.isEmpty && others.isEmpty {
            noResults
        }
        if !direct.isEmpty || query.isEmpty {
        Section {
            ForEach(direct) { room in
                RoomRow(account: account, room: room, icon: nil)
                    .tag(Destination.text(room.id))
                    .listRowBackground(rowBackground(.text(room.id)))
                    .contextMenu { roomMenu(room.id) }
            }
            if direct.isEmpty && query.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L("ios.list.noDirectMessages")).font(.subheadline).foregroundStyle(Theme.muted)
                    Button(L("nav.home.newMessage")) { sheet = .newMessage }.font(.subheadline.weight(.semibold))
                }
                .listRowBackground(Color.clear)
            }
        } header: { sectionHeader("Direct Messages") }
        }
        if !others.isEmpty {
            Section {
                ForEach(others) { room in
                    RoomRow(account: account, room: room, icon: "number")
                        .tag(Destination.text(room.id))
                        .listRowBackground(rowBackground(.text(room.id)))
                        .contextMenu { roomMenu(room.id) }
                }
            } header: { sectionHeader("Rooms") }
        }
        }
    }

    /// The iPhone's chat list: favourites first, then everything by its newest message.
    @ViewBuilder
    private var phoneChats: some View {
        let all = (account.directMessages + account.roomsOutsideServers).filter { matches($0.name) }
        let pinned = ChatListLogic.sortedByActivity(all.filter(\.isFavourite)) { $0.lastActivity }
        let rest = ChatListLogic.sortedByActivity(all.filter { !$0.isFavourite }) { $0.lastActivity }
        ForEach(pinned + rest) { room in
            ChatListRow(account: account, room: room)
                .tag(Destination.text(room.id))
                .listRowBackground(rowBackground(.text(room.id)))
                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 12))
                .listRowSeparator(.hidden)
                .contextMenu { roomMenu(room.id) }
        }
        if all.isEmpty {
            if query.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L("ios.list.noChats")).font(.subheadline).foregroundStyle(Theme.muted)
                    Button(L("nav.home.newMessage")) { sheet = .newMessage }.font(.subheadline.weight(.semibold))
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } else {
                noResults
            }
        }
    }

    @ViewBuilder
    private func serverChannels(_ server: String) -> some View {
        let categories = account.categories[server] ?? []
        let unjoined = account.unjoinedChannels(inSpace: server)
        if categories.isEmpty {
            if account.loadedServers.contains(server) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L("ios.list.noChannels")).font(.subheadline).foregroundStyle(Theme.muted)
                    Button(L("ios.list.createChannel")) { sheet = .createChannel(server) }.font(.subheadline.weight(.semibold))
                }
                .listRowBackground(Color.clear)
            } else {
                HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear)
            }
        }
        // Matrix only shows who is in voice for channels you have joined, unlike Discord.
        if unjoined.count > 1 && query.isEmpty {
            Button { joinAll(server) } label: {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        if joiningAll { ProgressView() }
                        Text(L("ios.list.joinAllChannels", ["count": String(unjoined.count)])).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.accent)
                    }
                    Text(L("ios.list.seeVoiceEverywhere")).font(.caption).foregroundStyle(Theme.muted)
                }
            }
            .disabled(joiningAll)
            .listRowBackground(Color.clear)
        }
        if !query.isEmpty && !categories.isEmpty && !categories.contains(where: { $0.channels.contains { matches($0.displayName) } }) {
            noResults
        }
        ForEach(categories) { category in
            let channels = category.channels.filter { matches($0.displayName) }
            if !channels.isEmpty {
                Section {
                    ForEach(channels) { channel in
                        channelRow(channel)
                    }
                } header: { sectionHeader(category.name) }
            }
        }
    }

    @ViewBuilder
    private func channelRow(_ channel: SpaceRoom) -> some View {
        let destination = account.destination(for: channel.roomId)
        if account.isJoined(channel) {
            ChannelRow(account: account, channel: channel)
                .tag(destination)
                .listRowBackground(rowBackground(destination))
                .contextMenu { roomMenu(channel.roomId) }
        } else {
            Button {
                sheet = .preview(PublicRoomEntry(spaceRoom: channel), channel.via)
            } label: {
                ChannelRow(account: account, channel: channel, isJoining: joining.contains(channel.roomId))
                    .opacity(0.55)
            }
            .disabled(joining.contains(channel.roomId))
            .listRowBackground(Color.clear)
        }
    }

    private var noResults: some View {
        Text(L("ios.list.noResults", ["query": query]))
            .font(.subheadline)
            .foregroundStyle(Theme.muted)
            .listRowBackground(Color.clear)
    }

    private func rowBackground(_ value: Destination) -> some View {
        RoundedRectangle(cornerRadius: 6)
            .fill(destination == value ? Theme.elevated : Color.clear)
            .padding(.horizontal, 6)
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title.uppercased())
            .font(.caption.weight(.bold))
            .foregroundStyle(Theme.faint)
    }
}

/// An invite waiting for an answer, at the top of Direct Messages.
struct InviteRow: View {
    @ObservedObject var account: MatrixAccount
    let invite: RoomSummary
    let onError: (String) -> Void
    @EnvironmentObject private var navigator: AppNavigator
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                AvatarView(url: invite.avatarUrl, name: invite.name, size: 36, cornerRadius: invite.isSpace ? 10 : nil, account: account)
                VStack(alignment: .leading, spacing: 1) {
                    Text(invite.name).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                    Text(subtitle).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                }
            }
            HStack(spacing: 8) {
                Button(L("common.deviceVerification.accept")) { respond(accept: true) }
                    .buttonStyle(.borderedProminent)
                    .tint(Theme.online)
                Button(L("nav.invites.decline")) { respond(accept: false) }
                    .buttonStyle(.bordered)
            }
            .font(.footnote.weight(.semibold))
            .disabled(busy)
        }
        .padding(.vertical, 4)
    }

    private var subtitle: String {
        if invite.isDirect { return L("ios.finalComputed.wantsToMessage") }
        let what = invite.isSpace ? "Server invite" : "Room invite"
        return invite.inviterName.map { "\(what) from \($0)" } ?? what
    }

    private func respond(accept: Bool) {
        busy = true
        Task {
            do {
                if accept {
                    try await account.acceptInvite(invite.id)
                    if invite.isSpace {
                        navigator.server = invite.id
                    } else {
                        navigator.open(invite.id, account: account)
                    }
                } else {
                    try await account.declineInvite(invite.id)
                }
            } catch { onError(error.friendlyMessage) }
            busy = false
        }
    }
}

struct ChannelRow: View {
    /// Not observed: the sidebar hands over what changes (summary, voice, joined, muted); the
    /// names and pictures of people in a call come through `details`.
    let account: MatrixAccount
    @ObservedObject private var details: AccountDetails
    let channel: SpaceRoom
    let summary: RoomSummary?
    let isVoice: Bool
    let isJoined: Bool
    let muted: Bool
    var isJoining = false
    @EnvironmentObject private var calls: CallManager

    init(account: MatrixAccount, channel: SpaceRoom, isJoining: Bool = false) {
        self.account = account
        _details = ObservedObject(wrappedValue: account.details)
        self.channel = channel
        summary = account.summary(for: channel.roomId)
        isVoice = account.isVoiceChannel(channel.roomId)
        isJoined = account.isJoined(channel)
        muted = account.notifyLevel(for: channel.roomId) == .mute
        self.isJoining = isJoining
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Image(systemName: isVoice ? "speaker.wave.2.fill" : "number")
                    .foregroundStyle(summary?.hasCall == true ? Theme.online : Theme.faint)
                    .frame(width: 20)
                Text(channel.displayName)
                    .foregroundStyle((summary?.unread ?? 0) > 0 ? Theme.text : Theme.muted)
                    .fontWeight((summary?.unread ?? 0) > 0 ? .semibold : .regular)
                    .lineLimit(1)
                Spacer()
                if muted {
                    Image(systemName: "bell.slash.fill").font(.caption2).foregroundStyle(Theme.faint)
                        .accessibilityLabel(L("call.userMenu.muted"))
                }
                if isJoining {
                    ProgressView()
                } else if !isJoined {
                    Text(L("call.prescreenControls.join")).font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
                } else if let mentions = summary?.mentions, mentions > 0 {
                    UnreadBadge(count: mentions)
                }
            }
            .frame(minHeight: 28)
            // Discord lists who is connected right under a voice channel.
            if let session = calls.current, session.roomId == channel.roomId {
                LiveVoiceRoster(session: session, account: account)
            } else if let participants = summary?.callParticipants, !participants.isEmpty {
                ForEach(participants, id: \.self) { userId in
                    VoiceRosterRow(
                        name: account.name(of: userId),
                        avatarUrl: account.profiles[userId]?.avatarUrl,
                        account: account
                    )
                }
            }
        }
        .padding(.vertical, 2)
    }
}

/// Who is in the call you are in, with mute and speaking state from the media server.
private struct LiveVoiceRoster: View {
    @ObservedObject var session: CallSession
    let account: MatrixAccount

    var body: some View {
        ForEach(session.members) { member in
            VoiceRosterRow(
                name: member.name,
                avatarUrl: member.avatarUrl,
                isSpeaking: member.isSpeaking && member.microphoneOn,
                isMuted: !member.microphoneOn,
                isConnecting: member.isConnecting,
                account: account
            )
        }
    }
}

struct VoiceRosterRow: View {
    let name: String
    let avatarUrl: String?
    var isSpeaking = false
    var isMuted = false
    var isConnecting = false
    var account: MatrixAccount?

    var body: some View {
        HStack(spacing: 6) {
            AvatarView(url: avatarUrl, name: name, size: 22, account: account)
                .overlay(Circle().stroke(isSpeaking ? Theme.online : .clear, lineWidth: 2))
            Text(name).font(.caption).foregroundStyle(isSpeaking ? Theme.text : Theme.muted).lineLimit(1)
            Spacer(minLength: 0)
            if isConnecting {
                ProgressView().scaleEffect(0.6).frame(width: 14, height: 14)
            } else if isMuted {
                Image(systemName: "mic.slash.fill").font(.caption2).foregroundStyle(Theme.danger)
            }
        }
        .padding(.leading, 28)
        .opacity(isConnecting ? 0.6 : 1)
    }
}

struct RoomRow: View {
    /// Not observed, like ChatListRow: `room` comes new from the list, the rest through `details`.
    let account: MatrixAccount
    @ObservedObject private var details: AccountDetails
    /// The mute state (`roomNotifyLevels`).
    @ObservedObject private var roomSettings: AccountDetails
    let room: RoomSummary
    let icon: String?

    init(account: MatrixAccount, room: RoomSummary, icon: String?) {
        self.account = account
        _details = ObservedObject(wrappedValue: account.details)
        _roomSettings = ObservedObject(wrappedValue: account.roomSettings)
        self.room = room
        self.icon = icon
    }

    var body: some View {
        HStack(spacing: 10) {
            if let icon {
                Image(systemName: icon).foregroundStyle(Theme.faint).frame(width: 20)
            } else {
                AvatarView(url: room.avatarUrl, name: room.name, size: 32, account: account)
                    .overlay(alignment: .bottomTrailing) { PresenceDot(userId: room.dmUserId, account: account, size: 10).offset(x: 2, y: 2) }
            }
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    if let dm = room.dmUserId, let diddy = account.diddyProfiles[dm] {
                        // A direct message shows the other person's Diddy name style and badges.
                        DiddyName(name: room.name, profile: diddy, fallback: room.unread > 0 ? Theme.text : Theme.muted)
                            .fontWeight(room.unread > 0 ? .semibold : .regular)
                            .lineLimit(1)
                        if let badges = account.diddyBadges[dm] { DiddyBadges(badges: badges, size: 12, account: account) }
                    } else {
                        Text(room.name)
                            .foregroundStyle(room.unread > 0 ? Theme.text : Theme.muted)
                            .fontWeight(room.unread > 0 ? .semibold : .regular)
                            .lineLimit(1)
                    }
                }
                if let last = account.shownLastMessage(room) {
                    Text(last).font(.caption).foregroundStyle(Theme.faint).lineLimit(1)
                }
            }
            Spacer()
            if account.notifyLevel(for: room.id) == .mute {
                Image(systemName: "bell.slash.fill").font(.caption2).foregroundStyle(Theme.faint)
                    .accessibilityLabel(L("call.userMenu.muted"))
            }
            if room.hasCall {
                Image(systemName: "speaker.wave.2.fill").foregroundStyle(Theme.online)
                    .accessibilityLabel(L("ios.chatMore.callInProgress"))
            }
            if room.badge > 0 { UnreadBadge(count: room.badge) }
        }
        // Rooms with a # icon and conversations with an avatar get the same height.
        .frame(minHeight: 36)
        .diddyNameplate(room.dmUserId.flatMap { account.diddyProfiles[$0]?.nameplate }, account: account)
    }
}

/// Bottom-left panel: own avatar and name, settings.
struct UserPanel: View {
    @ObservedObject var account: MatrixAccount
    @Binding var showSettings: Bool

    var body: some View {
        HStack(spacing: 10) {
            OwnStatusMenu(account: account)
            VStack(alignment: .leading, spacing: 1) {
                Text(account.title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                Text(OwnStatusOptions.info(account.diddyProfiles[account.userId]?.status?.rawValue).shownLabel).font(.caption2).foregroundStyle(Theme.faint).lineLimit(1)
            }
            Spacer()
            PluginsPanelButton()
            Button { showSettings = true } label: {
                Image(systemName: "gearshape.fill").foregroundStyle(Theme.muted)
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel(L("settings.page.settings"))
        }
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .padding(.vertical, 6)
        .background(Theme.rail)
    }
}
