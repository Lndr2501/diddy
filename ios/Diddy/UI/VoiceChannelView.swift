import LiveKit
import SwiftUI

struct VoiceChannelView: View {
    @ObservedObject var account: MatrixAccount
    let roomId: String
    /// Set when shown full screen over wherever the call was started.
    var showsClose = false
    @EnvironmentObject private var calls: CallManager
    @Environment(\.dismiss) private var dismiss
    /// iPhone in landscape: the list is beside the channel, no back button needed.
    @Environment(\.chatBesideList) private var besideList
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @EnvironmentObject private var navigator: AppNavigator
    @State private var showMembers = false
    @State private var joining = false
    @State private var profile: ProfileTarget?

    private var summary: RoomSummary? { account.summary(for: roomId) }
    private var title: String { summary?.name ?? L("ios.calls.moreVoice") }

    /// iPhone in landscape inside this call: the call draws its own slim header row instead of the
    /// navigation bar, so the stage gets nearly the whole height.
    private var landscapeCall: Bool {
        verticalSizeClass == .compact && calls.current?.roomId == roomId
    }

    var body: some View {
        ZStack {
            Theme.rail.ignoresSafeArea()
            if let session = calls.current, session.roomId == roomId, session.companion != nil {
                // this iPhone works as the computer's camera and microphone: its own screen
                CompanionCallView(session: session, title: title)
            } else if let session = calls.current, session.roomId == roomId {
                ConnectedVoiceView(
                    session: session,
                    title: title,
                    showsClose: showsClose,
                    showMembers: { showMembers = true },
                    showProfile: { profile = ProfileTarget(userId: $0) }
                )
            } else {
                lobby
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Theme.rail, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar(landscapeCall ? .hidden : .automatic, for: .navigationBar)
        .toolbar {
            if showsClose {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button { calls.showCallScreen = false } label: { Image(systemName: "chevron.down") }
                        .accessibilityLabel(L("ios.calls.minimizeCall"))
                }
            } else if horizontalSizeClass == .compact && !besideList {
                // iPhone: the channel lies over the list (MainView), there is no system back button
                ToolbarItem(placement: .navigationBarLeading) {
                    Button { navigator.destination = nil } label: { Image(systemName: "chevron.left") }
                        .accessibilityLabel(L("settings.insetList.back"))
                }
            }
            ToolbarItem(placement: .navigationBarTrailing) {
                Button { showMembers = true } label: { Image(systemName: "person.2.fill") }
                    .accessibilityLabel(L("settings.diddyProfile.members"))
            }
        }
        .sheet(isPresented: $showMembers) { MembersView(account: account, roomId: roomId) }
        .sheet(item: $profile) { UserProfileSheet(account: account, userId: $0.userId, roomId: roomId) }
    }

    private var lobby: some View {
        VStack(spacing: 18) {
            Spacer()
            Image(systemName: "speaker.wave.2.circle.fill")
                .font(.system(size: 72))
                .foregroundStyle(summary?.hasCall == true ? Theme.online : Theme.accent)
            Text(title).font(.title2.bold()).foregroundStyle(Theme.text)
            if let participants = summary?.callParticipants, !participants.isEmpty {
                Text(L("ios.callDynamic.peopleInVoice", ["count": String(participants.count)]))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.online)
                ScrollView {
                    VStack(spacing: 10) {
                        ForEach(participants, id: \.self) { userId in
                            Button { profile = ProfileTarget(userId: userId) } label: {
                                PersonRow(name: account.name(of: userId), avatarUrl: account.profiles[userId]?.avatarUrl, account: account)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 32)
                }
                .frame(maxHeight: 280)
            } else {
                Text(L("ios.calls.noOneHere")).foregroundStyle(Theme.muted)
            }
            Spacer()
            Button {
                joining = true
                Task {
                    await calls.requestJoin(account: account, roomId: roomId, roomName: title)
                    joining = false
                }
            } label: {
                HStack {
                    if joining { ProgressView().tint(.white) }
                    Text(joining ? L("ios.calls.moreConnecting") : (calls.current == nil ? L("ios.calls.moreJoinVoice") : L("ios.calls.moreSwitchToThisChannel"))).bold()
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
                .background(Capsule().fill(Theme.online))
                .foregroundStyle(.white)
            }
            .disabled(joining)
            .padding(.horizontal, 24)
            .padding(.bottom, 24)
        }
    }
}

struct ProfileTarget: Identifiable {
    let userId: String
    var id: String { userId }
}

private struct ConnectedVoiceView: View {
    @ObservedObject var session: CallSession
    @ObservedObject private var extras: CallLiveExtras
    let title: String
    /// Shown full screen: the header's left button minimizes the call instead of going back.
    let showsClose: Bool
    let showMembers: () -> Void
    let showProfile: (String) -> Void
    @EnvironmentObject private var calls: CallManager
    @EnvironmentObject private var app: AppModel
    @EnvironmentObject private var navigator: AppNavigator
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    init(session: CallSession, title: String, showsClose: Bool, showMembers: @escaping () -> Void, showProfile: @escaping (String) -> Void) {
        self.session = session
        self.title = title
        self.showsClose = showsClose
        self.showMembers = showMembers
        self.showProfile = showProfile
        _extras = ObservedObject(wrappedValue: session.extras)
    }

    /// The login that joined this call: member avatars are that account's media.
    private var callAccount: MatrixAccount? { app.accounts.first { $0.id == session.accountId } }

    /// iPhone in landscape: one slim header row and the buttons in a column on the right, so the
    /// stage gets nearly the whole height (the navigation bar is hidden, see VoiceChannelView).
    private var landscape: Bool { verticalSizeClass == .compact }

    // One layout that switches between column and row, so turning the phone keeps the focused
    // tile and an open sheet of the "More" button instead of building them again.
    var body: some View {
        let outer = landscape ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
        outer {
            VStack(spacing: 0) {
                if landscape {
                    landscapeHeader
                } else {
                    CallStatusHeader(session: session, extras: extras)
                }
                // The video of Watch together above the stage (beside it in landscape), then one tile
                // per person and per screen share; a tap focuses one (CallStageView.swift).
                WatchTogetherStage(watch: session.watchTogether) {
                    CallStageView(session: session, account: callAccount, showProfile: showProfile)
                }
                notices
                // Push-to-talk (Settings > Calls): the big Talk button, and the keyboard key
                if session.usesPushToTalk {
                    PushToTalkButton(session: session, compact: landscape)
                }
            }
            controls
        }
    }

    /// Back (or minimize), the title, the call status and the members, in one row.
    private var landscapeHeader: some View {
        HStack(spacing: 6) {
            if showsClose {
                headerButton("chevron.down", label: L("ios.calls.minimizeCall")) { calls.showCallScreen = false }
            } else if horizontalSizeClass == .compact {
                // the hidden navigation bar took the back button with it
                headerButton("chevron.left", label: L("settings.insetList.back")) { navigator.destination = nil }
            }
            Text(title)
                .font(.subheadline.bold())
                .foregroundStyle(Theme.text)
                .lineLimit(1)
                .accessibilityAddTraits(.isHeader)
            CallStatusHeader(session: session, extras: extras, horizontalPadding: 6)
            headerButton("person.2.fill", label: L("room.viewHeader.members"), action: showMembers)
        }
        .padding(.horizontal, 6)
        .padding(.top, 2)
    }

    private func headerButton(_ icon: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Theme.accent)
                .frame(width: 36, height: 36)
                .background(Circle().fill(Theme.elevated))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    @ViewBuilder
    private var notices: some View {
        if session.awaitingBroadcast {
            Label(L("ios.calls.chooseBroadcast"), systemImage: "info.circle")
                .font(.footnote)
                .foregroundStyle(Theme.muted)
                .padding(.horizontal)
                .padding(.bottom, 6)
        }
        if session.screenSharing && !CallSession.sharesWholeScreen && !session.sharingWholeScreen {
            Label(L("ios.calls.sharingDiddyOnly"), systemImage: "info.circle")
                .font(.footnote)
                .foregroundStyle(Theme.muted)
                .padding(.horizontal)
                .padding(.bottom, 6)
        }
        if let error = session.lastError {
            Label(error, systemImage: "exclamationmark.triangle.fill")
                .font(.footnote)
                .foregroundStyle(Theme.danger)
                .multilineTextAlignment(.center)
                .padding(.horizontal)
                .padding(.bottom, 6)
        }
    }

    /// The core actions in one row, like FaceTime: speaker, camera, microphone, share, more, leave.
    /// Each button gets an equal share of the width, so it fits the iPhone SE. In landscape the
    /// same buttons stand in a column on the right, smaller (44 pt) and spread over the height,
    /// beside the island and above the home indicator.
    private var controls: some View {
        let stack = landscape ? AnyLayout(VStackLayout(spacing: 4)) : AnyLayout(HStackLayout(spacing: 0))
        return stack { controlButtons }
            .buttonStyle(.plain)
            .environment(\.callBarIconSize, landscape ? 44 : 50)
            .padding(.horizontal, landscape ? 10 : 8)
            .padding(.top, landscape ? 6 : 12)
            .padding(.bottom, landscape ? 6 : 10)
            .frame(maxWidth: landscape ? nil : 520, maxHeight: landscape ? .infinity : nil)
            .frame(maxWidth: landscape ? nil : .infinity)
            .background(Theme.sidebar.ignoresSafeArea(edges: controlBackgroundEdges))
    }

    /// The bar's colour runs under the home indicator, the column's also to the right edge.
    private var controlBackgroundEdges: Edge.Set {
        landscape ? [.trailing, .vertical] : .bottom
    }

    /// One slot per button: an equal share of the row's width, or of the column's height.
    private func slot<Content: View>(_ content: Content) -> some View {
        content.frame(maxWidth: landscape ? nil : .infinity, maxHeight: landscape ? .infinity : nil)
    }

    @ViewBuilder
    private var controlButtons: some View {
        slot(
            Button { session.toggleSpeaker() } label: {
                CallBarIcon(icon: session.speakerOn ? "speaker.wave.2.fill" : "speaker.fill", highlight: session.speakerOn)
            }
            .accessibilityLabel(L("ios.calls.speaker"))
            .accessibilityValue(session.speakerOn ? L("ios.calls.moreOn") : L("settings.agentVoice.off"))
        )
        slot(
            Button { Task { await session.toggleCamera() } } label: {
                CallBarIcon(icon: session.cameraOn ? "video.fill" : "video.slash.fill", highlight: session.cameraOn)
            }
            .accessibilityLabel(L("settings.general.camera"))
            .accessibilityValue(session.cameraOn ? L("ios.calls.moreOn") : L("settings.agentVoice.off"))
            // Long press: pick the camera (#201), like the camera chevron on desktop.
            .contextMenu {
                if session.cameras.count > 1 {
                    Button {
                        Task { await session.flipCamera() }
                    } label: {
                        Label(L("ios.calls.flipCamera"), systemImage: "arrow.triangle.2.circlepath.camera")
                    }
                }
                if session.cameras.isEmpty {
                    Text(L("ios.calls.noCamera"))
                } else {
                    ForEach(session.cameras) { camera in
                        Button {
                            Task { await session.selectCamera(camera.id) }
                        } label: {
                            if camera.id == session.activeCameraId {
                                Label(camera.name, systemImage: "checkmark")
                            } else {
                                Text(camera.name)
                            }
                        }
                    }
                }
            }
            .task { await session.loadCameras() }
        )
        slot(
            Button { Task { await session.toggleMicrophone() } } label: {
                // with push-to-talk a closed microphone is normal, not a warning; Talk opens it
                CallBarIcon(
                    icon: session.microphoneOn ? "mic.fill" : "mic.slash.fill",
                    highlight: session.usesPushToTalk && session.microphoneOn,
                    warn: !session.microphoneOn && !session.usesPushToTalk
                )
            }
            .accessibilityLabel(session.usesPushToTalk ? L("ios.calls.moreMicrophonePushToTalk") : L("ios.calls.moreMicrophone"))
            .accessibilityValue(session.microphoneOn ? L("ios.calls.moreOn") : L("call.userMenu.muted"))
        )
        slot(ShareControl(session: session, extras: extras))
        slot(CallMoreButton(session: session, extras: extras, watch: session.watchTogether))
        slot(
            Button { Task { await calls.leave() } } label: {
                CallBarIcon(icon: "phone.down.fill", destructive: true)
            }
            .accessibilityLabel(L("call.panel.leaveCall"))
        )
    }
}

/// The line above the stage: connecting, ringing, reconnecting or how many are here, a "Deafened"
/// chip (a tap undeafens) and the ping.
private struct CallStatusHeader: View {
    @ObservedObject var session: CallSession
    @ObservedObject var extras: CallLiveExtras
    var horizontalPadding: CGFloat = 14

    private var reconnecting: Bool { session.isReconnecting }

    /// One lit bar: the round trip is 250 ms or more.
    private var weakConnection: Bool {
        guard session.connected, let ms = extras.pingMs else { return false }
        return CallPing.bars(forMs: ms) == 1
    }

    private var busy: Bool { !session.connected || reconnecting || session.outgoing == .ringing }

    private var text: String {
        switch session.outgoing {
        case .ringing: return L("ios.calls.moreRinging")
        case .noAnswer: return L("ios.calls.moreNoAnswer")
        case .none: break
        }
        if reconnecting { return L("ios.calls.moreReconnecting") }
        guard session.connected else { return session.state }
        let count = session.members.count
        let people = L("ios.callDynamic.inVoice", ["count": String(count)])
        return weakConnection ? L("ios.callDynamic.weakConnection", ["people": people]) : people
    }

    private var color: Color {
        if reconnecting || weakConnection { return Color.orange }
        if session.connected && session.outgoing != .noAnswer { return Theme.online }
        return Theme.muted
    }

    var body: some View {
        HStack(spacing: 8) {
            if busy { ProgressView().scaleEffect(0.7).frame(width: 16, height: 16) }
            Text(text)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(color)
                .lineLimit(1)
            Spacer(minLength: 4)
            if session.deafened {
                Button { Task { await session.toggleDeafen() } } label: {
                    Label(L("ios.calls.deafened"), systemImage: "speaker.slash.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(Theme.danger))
                        .frame(minHeight: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L("ios.calls.deafened"))
                .accessibilityHint(L("ios.calls.moreUndeafensYou"))
            }
            if session.connected {
                CallEncryptionBadge(session: session)
                PingBadge(extras: extras)
            }
        }
        .padding(.horizontal, horizontalPadding)
        .frame(minHeight: 36)
        .accessibilityElement(children: .contain)
    }
}

/// The lock in the call header: whether the call is end-to-end encrypted (the room is) and
/// whether everyone's media key has arrived. A tap tells what it means.
private struct CallEncryptionBadge: View {
    @ObservedObject var session: CallSession

    var body: some View {
        let encryption = session.encryption
        Menu {
            Text(Self.title(encryption))
            Text(Self.detail(encryption))
        } label: {
            Image(systemName: Self.icon(encryption))
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Self.color(encryption))
                .frame(minWidth: 28, minHeight: 36)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(Self.title(encryption))
        .accessibilityHint(Self.detail(encryption))
    }

    private static func title(_ encryption: CallKeyLogic.Encryption) -> String {
        switch encryption {
        case .off: return L("ios.callEncryption.notEncrypted")
        case .on: return L("ios.callEncryption.encrypted")
        case .waiting: return L("ios.callEncryption.keysMissing")
        }
    }

    private static func detail(_ encryption: CallKeyLogic.Encryption) -> String {
        switch encryption {
        case .off: return L("ios.callEncryption.roomUnencrypted")
        case .on: return L("ios.callEncryption.allKeysArrived")
        case .waiting(let count): return L("ios.callEncryption.waiting", ["count": String(count)])
        }
    }

    private static func icon(_ encryption: CallKeyLogic.Encryption) -> String {
        switch encryption {
        case .off: return "lock.open.fill"
        case .on: return "lock.fill"
        case .waiting: return "exclamationmark.lock.fill"
        }
    }

    private static func color(_ encryption: CallKeyLogic.Encryption) -> Color {
        switch encryption {
        case .off: return Theme.muted
        case .on: return Theme.online
        case .waiting: return Color.orange
        }
    }
}

extension CallSession {
    /// LiveKit lost the server and is trying again (`state` is "Reconnecting…" then).
    var isReconnecting: Bool { state.hasPrefix("Reconnecting") }

    /// The status colour of the call bars: orange while reconnecting, green when connected.
    fileprivate var statusColor: Color {
        if isReconnecting { return Color.orange }
        return connected ? Theme.online : Theme.muted
    }
}

/// Discord's green "Voice Connected" panel above the user panel. Tapping it opens the call.
struct VoiceStatusBar: View {
    @ObservedObject var session: CallSession
    @EnvironmentObject private var calls: CallManager

    var body: some View {
        HStack(spacing: 4) {
            Button { calls.showCallScreen = true } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Label(session.state, systemImage: "antenna.radiowaves.left.and.right")
                        .font(.footnote.weight(.bold))
                        .foregroundStyle(session.statusColor)
                        .lineLimit(1)
                    Text(L("ios.callDynamic.roomPeople", ["room": session.roomName, "people": L("ios.callDynamic.inVoice", ["count": String(session.members.count)])]))
                        .font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(L("ios.callDynamic.roomStatePeople", ["room": session.roomName, "state": session.state, "people": L("ios.callDynamic.inVoice", ["count": String(session.members.count)])]))
            .accessibilityHint(L("ios.calls.moreOpensTheCall"))
            .accessibilityAddTraits(.isButton)
            barButton(session.microphoneOn ? "mic.fill" : "mic.slash.fill", tint: session.microphoneOn || session.usesPushToTalk ? Theme.muted : Theme.danger, label: session.usesPushToTalk ? L("ios.calls.moreMicrophonePushToTalk") : (session.microphoneOn ? L("ios.calls.moreMute") : L("ios.calls.moreUnmute"))) {
                Task { await session.toggleMicrophone() }
            }
            barButton(session.deafened ? "speaker.slash.fill" : "headphones", tint: session.deafened ? Theme.danger : Theme.muted, label: session.deafened ? L("ios.calls.moreUndeafen") : L("ios.calls.moreDeafen")) {
                Task { await session.toggleDeafen() }
            }
            barButton("phone.down.fill", tint: Theme.danger, label: L("ios.calls.moreLeaveCall")) {
                Task { await calls.leave() }
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .padding(.vertical, 4)
        .background(Theme.rail.opacity(0.85))
        .overlay(Rectangle().fill(Theme.elevated).frame(height: 1), alignment: .top)
    }

    private func barButton(_ icon: String, tint: Color, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).foregroundStyle(tint).frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}
