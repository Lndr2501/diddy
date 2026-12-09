import SwiftUI

/// Sets up the hidden Diddy Options room, like desktop's "Set up the data room" (Settings >
/// Profile): create a new one, use an existing room, or join the one of your servers. Without the
/// room your profile is saved on your account only and others cannot see it. Shown as the sections of a form.
@MainActor
struct DiddyOptionsSetupView: View {
    @ObservedObject var account: MatrixAccount
    /// Header of the first section; the Data Room page uses it to add another room.
    var title = L("settings.diddyProfile.setUpTheData")
    /// Called when a room is ready, so the editor can read the profile again.
    var onReady: () -> Void

    private enum Mode: String, CaseIterable {
        case create = "New Room"
        case existing = "Existing Room"
        case join = "My Servers"
    }

    @State private var mode = Mode.create
    @State private var roomName = DiddyOptionsRoomLogic.roomName
    @State private var spaceId = ""
    @State private var choices: [DiddyRoomChoice] = []
    @State private var choiceId = ""
    @State private var tagTopic = true
    @State private var loadingChoices = false
    @State private var serverRooms: [DiddyRoomChoice] = []
    @State private var lookedForServerRooms = false
    @State private var working = false
    @State private var error: String?
    @State private var usedWithoutAdmin = false
    @State private var done = false

    private var selected: DiddyRoomChoice? { choices.first { $0.id == choiceId } }

    var body: some View {
        Section {
            Text(L("ios.remainingUI.profileSavedOnAccountShareHint"))
                .font(.footnote)
                .foregroundStyle(Theme.muted)
            Picker(L("settings.diddyProfile.mode"), selection: $mode) {
                ForEach(Mode.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .disabled(working)
        } header: {
            Text(title)
        }
        switch mode {
        case .create: createSection
        case .existing: existingSection
        case .join: joinSection
        }
        if let error {
            Section {
                Text(error).foregroundStyle(Theme.danger)
                if mode == .existing, let selected, selected.joined, !usedWithoutAdmin {
                    Button(L("ios.remainingUI.useWithoutAdminRights")) { Task { await useWithoutAdmin(selected) } }
                        .disabled(working)
                    Text(L("ios.remainingUI.everyoneHasToChooseThisSameRoomThemselvesYourProfileIsThen"))
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                }
            }
        }
        if done {
            Section {
                Label(usedWithoutAdmin ? "Room is used in message mode. You can customize your profile now."
                                       : "Room is ready. You can customize your profile now.",
                      systemImage: "checkmark.circle.fill")
                    .foregroundStyle(Theme.online)
            }
        }
    }

    // MARK: Modes

    @ViewBuilder
    private var createSection: some View {
        Section {
            TextField(DiddyOptionsRoomLogic.roomName, text: $roomName)
                .disabled(working)
            Picker(L("settings.diddyProfile.createItIn"), selection: $spaceId) {
                Text(L("settings.diddyProfile.noSpacePrivateRoom")).tag("")
                ForEach(account.spaces) { space in Text(space.displayName).tag(space.roomId) }
            }
            .disabled(working)
            actionButton(L("ios.remainingUI.createDiddyOptionsRoom")) {
                try await account.createDiddyOptionsRoom(name: roomName, spaceId: spaceId.isEmpty ? nil : spaceId)
            }
        } footer: {
            Text(L("ios.remainingUI.inASpaceEveryoneInTheServerCanJoinTheRoomAndDiddyDoesItFor"))
        }
    }

    @ViewBuilder
    private var existingSection: some View {
        Section {
            Picker(L("settings.diddyProfile.room"), selection: $choiceId) {
                Text(L("ios.remainingUI.chooseARoom")).tag("")
                ForEach(choices) { choice in Text(label(choice)).tag(choice.id) }
            }
            .disabled(working)
            if loadingChoices { HStack(spacing: 8) { ProgressView(); Text(L("ios.remainingUI.lookingInYourServers")).foregroundStyle(Theme.muted) } }
            Toggle(isOn: $tagTopic) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L("ios.remainingUI.letOthersFindIt"))
                    Text(L("ios.remainingUI.addsDiddyOptionsToTheTopicSoDiddyInTheSameServerJoinsItAut"))
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
            }
            .disabled(working)
            actionButton(selected?.joined == false ? "Join and Use" : "Use This Room", enabled: selected != nil) {
                guard let selected else { throw DiddyError(L("ios.errorsExtra.chooseARoomFirst")) }
                try await account.adoptRoomAsDiddyOptions(roomId: selected.id, via: selected.via, tagTopic: tagTopic)
            }
            Button(L("settings.diddyProfile.refresh")) { Task { await loadChoices() } }.disabled(loadingChoices || working)
        } footer: {
            Text(L("ios.remainingUI.theRoomIsThenHiddenFromTheRoomListsInDiddyYouNeedPermissio"))
        }
        .task { if choices.isEmpty { await loadChoices() } }
    }

    @ViewBuilder
    private var joinSection: some View {
        Section {
            if account.spaces.isEmpty {
                Text(L("ios.remainingUI.youAreNotInAServerYet")).foregroundStyle(Theme.muted)
            } else {
                Button { Task { await lookInServers() } } label: {
                    Label(L("ios.remainingUI.lookInMyServers"), systemImage: "magnifyingglass")
                }
                .disabled(working || loadingChoices)
                if loadingChoices { HStack(spacing: 8) { ProgressView(); Text(L("ios.remainingUI.looking")).foregroundStyle(Theme.muted) } }
                ForEach(serverRooms) { room in
                    Button {
                        Task { await run { try await account.connectDiddyRoom(roomId: room.id, via: room.via) } }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(room.name)
                            Text(L("ios.settings.inNamedSpace", ["name": room.spaceName ?? L("ios.settings.yourServer")]))
                                .font(.caption).foregroundStyle(Theme.muted)
                        }
                    }
                    .disabled(working)
                }
                if lookedForServerRooms && serverRooms.isEmpty && !loadingChoices {
                    Text(L("ios.remainingUI.noDiddyOptionsRoomFoundInYourServersAskAnAdminToSetOneUpOr"))
                        .foregroundStyle(Theme.muted)
                }
            }
        } footer: {
            Text(L("ios.lastDynamic.optionsRoomFound", ["name": DiddyOptionsRoomLogic.roomName, "tag": DiddyEvents.topicTag]))
        }
    }

    // MARK: Work

    private func actionButton(_ title: String, enabled: Bool = true, _ work: @escaping @MainActor () async throws -> Void) -> some View {
        Button {
            Task { await run(work) }
        } label: {
            HStack {
                if working { ProgressView() }
                Text(working ? "Working…" : title)
            }
        }
        .disabled(working || !enabled)
    }

    private func run(_ work: @MainActor () async throws -> Void) async {
        working = true
        error = nil
        usedWithoutAdmin = false
        defer { working = false }
        do {
            try await work()
            finish()
        } catch {
            self.error = error.friendlyMessage
        }
    }

    private func useWithoutAdmin(_ choice: DiddyRoomChoice) async {
        working = true
        error = nil
        defer { working = false }
        do {
            try await account.useDiddyRoomWithoutAdmin(roomId: choice.id, via: choice.via)
            usedWithoutAdmin = true
            finish()
        } catch {
            self.error = error.friendlyMessage
        }
    }

    private func finish() {
        if account.diddyPrimaryRoom != nil {
            done = true
            error = nil
            onReady()
        } else {
            error = L("ios.errorsExtra.theRoomWasSetUpButItHasNotArrivedFromTheServerYetTryAgainInA")
        }
    }

    private func loadChoices() async {
        loadingChoices = true
        let found = await account.diddyRoomChoices()
        choices = found
        if selected == nil { choiceId = (found.first { $0.looksLikeDiddy && $0.joined } ?? found.first { $0.looksLikeDiddy })?.id ?? "" }
        loadingChoices = false
    }

    private func lookInServers() async {
        loadingChoices = true
        serverRooms = []
        for space in account.spaces {
            if let room = await account.findDiddyRoom(ofServer: space.roomId) { serverRooms.append(room) }
        }
        lookedForServerRooms = true
        loadingChoices = false
    }

    private func label(_ choice: DiddyRoomChoice) -> String {
        var text = choice.name
        if let space = choice.spaceName { text += " (\(space))" }
        if choice.looksLikeDiddy { text += " · Diddy room" }
        return text
    }
}
