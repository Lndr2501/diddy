import Combine
import Foundation
import MatrixRustSDK

/// A room as the channel list and server rail need it.
struct RoomSummary: Identifiable, Hashable {
    let id: String
    var name: String
    var avatarUrl: String?
    var isDirect: Bool
    var isSpace: Bool
    var unread: UInt64
    var mentions: UInt64
    /// Unread messages your notification settings say should alert you.
    var notifications: UInt64
    var hasCall: Bool
    var callParticipants: [String]
    var isEncrypted: Bool
    var membership: Membership
    var topic: String?
    var canonicalAlias: String?
    var memberCount: UInt64
    var inviterName: String?
    var lastMessage: String?
    /// When the newest message was sent, for the time in the chat list.
    var lastActivity: Date?
    var isVoiceRoom = false
    /// The other person of a direct message, when the room has exactly one other member.
    var dmUserId: String?
    /// Tagged `m.favourite`, shown in the Favourites section of Home.
    var isFavourite = false

    var isJoined: Bool { membership == .joined }
    var isInvite: Bool { membership == .invited }
    /// The number on the room's red badge. A call notification mentions the room without being an
    /// unread message, so a direct message counts whichever is higher.
    var badge: UInt64 { isDirect ? max(unread, mentions) : mentions }
}

/// Name and avatar of a user, as the call roster, member list and profile sheet show them.
struct UserSummary: Hashable {
    var name: String
    var avatarUrl: String?
}

/// Discord-style category: a sub-space of a server, or the server's own top-level rooms.
struct ChannelCategory: Identifiable, Hashable {
    let id: String
    var name: String
    var channels: [SpaceRoom]
}

extension Error {
    /// What the server said, instead of the SDK's whole error dump.
    var friendlyMessage: String {
        if let error = self as? ClientError {
            if case .MatrixApi(_, _, let message, _) = error { return message }
            if case .Generic(let message, _) = error { return message }
        }
        if let error = self as? ClientBuildError, case .ServerUnreachable = error {
            return "The server could not be reached. Check your connection and try again."
        }
        return localizedDescription
    }
}

/// A refused client API call, with the Matrix error code (`M_FORBIDDEN`, ...).
struct ClientAPIError: LocalizedError {
    let errcode: String?
    let message: String
    /// Set when a delayed send was refused as too long (MSC4140, SendLaterLogic.maxDelayExceeded).
    var maxDelay: SendLaterLogic.MaxDelay?
    var errorDescription: String? { message }
}

extension SpaceRoom: Identifiable {
    public var id: String { roomId }

    var isSubspace: Bool { roomType == .space }
    var isJoined: Bool { state == .joined }
}

@MainActor
final class MatrixAccount: ObservableObject, Identifiable {
    let record: AccountRecord
    let client: Client
    nonisolated var id: String { record.id }

    @Published private(set) var userId: String
    @Published private(set) var displayName: String?
    @Published private(set) var avatarUrl: String?
    @Published private(set) var rooms: [RoomSummary] = [] {
        didSet {
            let previous = roomsById
            roomsById = Dictionary(rooms.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            roomSlices = RoomSlices()
            onRoomsChanged?(previous, rooms)
        }
    }
    @Published private(set) var profiles: [String: UserSummary] = [:] {
        didSet { details.changed() }
    }
    /// Says when names, pictures, Diddy profiles or badges change, for views that show those beside
    /// a room or message they get as a value (message rows, chat list rows, status dots): they
    /// observe this instead of the whole account, which also changes for every update in any room.
    let details = AccountDetails()
    /// Says when a room's notification level changes (`roomNotifyLevels`), for the list rows that
    /// show the muted bell. Separate from `details`, which every message row and status dot watch.
    let roomSettings = AccountDetails()
    /// Servers whose channel list finished loading, so an empty server is not an endless spinner.
    @Published private(set) var loadedServers: Set<String> = []
    /// One `loadAllChannels` run at a time (see there).
    private var channelsTask: Task<Void, Never>?
    private var channelsRequested = 0
    private var channelsDone = 0
    private var channelsLoadedAt: Date?
    /// Cinny/Diddy voice channels are rooms of the MSC3417 call room type. `SpaceRoom.roomType`
    /// reports those as plain rooms, so the type is read from the server's hierarchy instead.
    @Published private(set) var voiceRoomIds: Set<String> = [] {
        didSet { if voiceRoomIds != oldValue { summarizedRooms = [:] } }
    }
    @Published private(set) var spaces: [SpaceRoom] = []
    @Published private(set) var categories: [String: [ChannelCategory]] = [:] {
        didSet {
            channelIdsCache = [:]
            serverRoomIdsCache = nil
            roomSlices.outside = nil
        }
    }
    /// Channel ids per server and of all servers, worked out once per change of `categories`:
    /// the rail asks for every server's badges on every redraw.
    private var channelIdsCache: [String: Set<String>] = [:]
    private var serverRoomIdsCache: Set<String>?
    /// Message lifetimes of rooms with automatic deletion (#245), read from the server; rooms
    /// without one are left out. Used to hide expired previews in the chat list.
    var retentionLifetimes: [String: Int64] = [:]
    /// Per-room write generation for `retentionLifetimes`, so a slower batch never overwrites a newer read.
    var retentionGenerations: [String: UInt64] = [:]
    var nextRetentionGeneration: UInt64 = 0
    /// Rooms with their own notification setting (RoomPrefs.swift); the others follow the default.
    @Published var roomNotifyLevels: [String: RoomNotifyLevel] = [:] {
        didSet { roomSettings.changed() }
    }
    /// `refreshNotifyLevels` is running, and was asked again meanwhile (RoomPrefs.swift).
    var notifyLevelsRunning = false
    var notifyLevelsAgain = false
    /// The server rail in the order of the account data `in.cinny.spaces` (ServerManagement.swift).
    @Published var railEntries: [RailEntry] = []
    /// That account data as stored, so writing keeps what only desktop knows.
    var railContent: [String: Any] = [:]
    @Published private(set) var syncState: SyncServiceState = .idle
    @Published private(set) var recoveryState: RecoveryState = .unknown
    @Published private(set) var verificationState: VerificationState = .unknown
    @Published private(set) var started = false
    /// Diddy profile extras by user id, read from the options rooms (see DiddyProfiles.swift).
    @Published var diddyProfiles: [String: DiddyProfile] = [:] {
        didSet { details.changed() }
    }
    /// The badges each user shows next to their name.
    @Published var diddyBadges: [String: [DiddyBadge]] = [:] {
        didSet { details.changed() }
    }
    /// Every badge you own (given to you), for choosing the shown ones in the profile editor.
    @Published var diddyOwnBadges: [DiddyBadge] = []
    /// Every badge definition that is known: the built-in ones and the custom ones (badge library).
    @Published var diddyBadgeLibrary: [DiddyBadge] = []
    var diddyOptionsRooms: Set<String> = [] {
        didSet { if diddyOptionsRooms != oldValue { roomSlices.outside = nil } }
    }
    var diddyCheckedRooms: Set<String> = []
    /// Whether the stored marker answers (DiddyMarkerChecks) were read this session.
    var diddyMarkerChecksLoaded = false
    var diddyPrimaryRoom: (id: String, encrypted: Bool)?
    /// Every options room that was read, in desktop's order (profiles and badges go into all of them).
    var diddyWriteRooms: [DiddyWriteRoom] = []
    /// Your own profile event as written, so an edit here keeps the fields only desktop knows.
    var diddyOwnProfileRaw: [String: Any]?
    /// Your profile as saved in your account data (DiddyOwnProfileBackup), and whether it was read.
    var diddyOwnBackup: DiddyCandidate?
    var diddyOwnBackupLoaded = false
    /// Servers (spaces) whose options room was looked for this session (joinDiddyOptionsRoomAutomatically).
    var diddyAutoJoinChecked: Set<String> = []
    var diddyAutoJoinRunning = false
    /// Options rooms are only made a while after the start, at a random moment (DiddyAutoCreate):
    /// when two of your devices start together, the first one's claim reaches the other first.
    let diddyAutoCreateFrom = Date().addingTimeInterval(60 + Double.random(in: 0...30))
    var diddyLoading = false
    var diddyLoadedAt: Date?
    /// Last summary written to the diagnostics log by `loadDiddyProfiles`.
    var diddyLastSummary = ""
    /// Decrypting readers of the encrypted options rooms, by room id (see DiddyOptionsFeed.swift).
    var diddyFeeds: [String: DiddyOptionsFeed] = [:]

    private var syncService: SyncService?
    private var roomList: RoomList?
    private var roomListController: RoomListDynamicEntriesController?
    private var spaceService: SpaceService?
    private var handles: [TaskHandle] = []
    private var roomObjects: [Room] = []
    private var summaryTask: Task<Void, Never>?
    /// The room objects the room list was last built from. The SDK hands over a new object for a
    /// room that changed; the others keep their summary instead of asking every room again on
    /// each change (docs/performance.md #27).
    private var summarizedRooms: [String: Room] = [:]
    /// Rooms whose info changed since (unread counts, call...); their newest message is read again.
    private var dirtySummaryIds: Set<String> = []
    private var lastFullSummary: Date?
    private var roomsById: [String: RoomSummary] = [:]
    /// `invites`, `directMessages` and `roomsOutsideServers`, worked out once per change instead of
    /// filtering every room on each read (the tab bar, lists, rail and call push all ask).
    private struct RoomSlices {
        var invites: [RoomSummary]?
        var directMessages: [RoomSummary]?
        var outside: [RoomSummary]?
        /// The message-mode rooms (in the defaults) `outside` was worked out with.
        var outsideLightRooms: Set<String> = []
    }
    private var roomSlices = RoomSlices()
    /// `Room.id()` crosses the FFI; read once per room object (the object is held, so its address
    /// is not reused by another room).
    private var roomIdCache: [ObjectIdentifier: (room: Room, id: String)] = [:]
    /// Room info updates waiting to be applied together (see `apply(_ info:)`).
    private var pendingRoomInfos: [String: RoomInfo] = [:]
    private var roomInfoFlush: Task<Void, Never>?
    /// Monotonic counter per room updated on every live `RoomInfo`, so an in-flight summary rebuild
    /// never rolls back a newer call/unread update that landed during `readRooms`.
    private var roomInfoGeneration: [String: UInt64] = [:]
    private var nextRoomInfoGeneration: UInt64 = 0
    /// Servers' channels read by `loadEveryServersChannels`, applied in one go when all are in.
    private var stagedChannels: [String: (gen: UInt64, voice: Set<String>, categories: [ChannelCategory])] = [:]
    private var publishedChannelGeneration: [String: UInt64] = [:]
    private var channelStopFloor: UInt64 = 0
    private var nextChannelGeneration: UInt64 = 0
    /// RoomInfo subscriptions per room. The room list only fires for "notable" changes, and people
    /// joining or leaving a call are not among them, so these keep the voice rosters live.
    private var roomInfoHandles: [String: TaskHandle] = [:]
    private var resolvingProfiles: Set<String> = []
    private var knownJoinedRooms: Set<String> = []
    private var restartTask: Task<Void, Never>?
    /// Set once sync has had time to catch up, so calls and messages that are already old when the
    /// app starts are not announced as if they just happened.
    private var alertsFrom: Date?

    var onRoomsChanged: (([String: RoomSummary], [RoomSummary]) -> Void)?
    var canRing: Bool { alertsFrom.map { Date() >= $0 } ?? false }

    init(record: AccountRecord, client: Client) {
        self.record = record
        self.client = client
        self.userId = (try? client.userId()) ?? record.userId
        self.displayName = record.displayName
    }

    var deviceId: String { (try? client.deviceId()) ?? "" }

    var title: String { displayName ?? userId }

    // MARK: - Lifecycle

    func start() async {
        guard !started else { return }
        started = true
        do {
            let encryption = client.encryption()
            recoveryState = encryption.recoveryState()
            verificationState = encryption.verificationState()
            handles.append(encryption.recoveryStateListener(listener: RecoveryListener { [weak self] state in
                Task { @MainActor in self?.recoveryState = state }
            }))
            handles.append(encryption.verificationStateListener(listener: VerificationListener { [weak self] state in
                Task { @MainActor in self?.verificationState = state }
            }))

            let sync = try await client.syncService().finish()
            syncService = sync
            handles.append(sync.state(listener: SyncStateListener { [weak self] state in
                Task { @MainActor in self?.syncStateChanged(state) }
            }))

            let list = try await sync.roomListService().allRooms()
            roomList = list
            let entries = list.entriesWithDynamicAdapters(pageSize: 1000, listener: RoomEntriesListener { [weak self] updates in
                Task { @MainActor in self?.apply(updates) }
            })
            handles.append(entries.entriesStream())
            let controller = entries.controller()
            _ = controller.setFilter(kind: .all(filters: [.nonLeft, .deduplicateVersions]))
            roomListController = controller

            let spaces = await client.spaceService()
            spaceService = spaces
            self.spaces = await spaces.topLevelJoinedSpaces()
            handles.append(await spaces.subscribeToTopLevelJoinedSpaces(listener: JoinedSpacesListener { [weak self] _ in
                Task { @MainActor in await self?.reloadSpaces() }
            }))

            await sync.start()
            // Name and picture come from the server; the app must not wait for them to open.
            Task { await self.refreshProfile() }
        } catch {
            syncState = .error
        }
    }

    func stop() async {
        restartTask?.cancel()
        // The running channel load ends early; it clears channelsTask itself when it returns, and
        // channelStopFloor keeps whatever it still finishes from being published.
        channelsTask?.cancel()
        roomInfoFlush?.cancel()
        roomInfoFlush = nil
        pendingRoomInfos = [:]
        roomInfoGeneration = [:]
        channelStopFloor = nextChannelGeneration
        publishedChannelGeneration = [:]
        stagedChannels = [:]
        retentionGenerations = [:]
        await syncService?.stop()
        handles.forEach { $0.cancel() }
        handles.removeAll()
        roomInfoHandles.values.forEach { $0.cancel() }
        roomInfoHandles.removeAll()
        ScheduledMessageStore.of(self).stop()
        started = false
    }

    /// iOS suspends the app in the background and sync ends in an error; without a restart the
    /// channel list, chats and voice rosters stay frozen until the app is killed.
    func resume() async {
        guard started else { return }
        restartTask?.cancel()
        // Independent of each other: sync, the rail's account data and the servers go side by side.
        async let syncRestarted: Void = restartSyncIfNeeded()
        async let railRefreshed: Void = refreshRail()
        await reloadSpaces()
        // Coming back often happens many times an hour; the channel lists only need a fresh look
        // now and then (joins and server changes reload them on their own).
        if channelsLoadedAt.map({ Date().timeIntervalSince($0) > 120 }) ?? true { await loadAllChannels() }
        _ = await (syncRestarted, railRefreshed)
        ScheduledMessageStore.of(self).wake()
    }

    private func restartSyncIfNeeded() async {
        if syncState != .running { await syncService?.start() }
    }

    private func syncStateChanged(_ state: SyncServiceState) {
        syncState = state
        // Send later: what came due while the app was closed goes out once sync runs.
        if state == .running { ScheduledMessageStore.of(self).wake() }
        if state == .running, alertsFrom == nil {
            alertsFrom = Date().addingTimeInterval(5)
            // Give the room list a moment to fill before looking for the Diddy Options room.
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                await self?.loadDiddyProfiles()
            }
        }
        guard state == .error, started else { return }
        restartTask?.cancel()
        restartTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled else { return }
            await self?.syncService?.start()
        }
    }

    /// Ends the session on the server first, then removes it from this device. When the server
    /// cannot be reached this throws and changes nothing: the account keeps running, so the
    /// device does not stay signed in on the server unnoticed. `localOnly` ("Remove Anyway")
    /// skips the server. A session the server already ended counts as logged out.
    func logout(localOnly: Bool = false) async throws {
        if !localOnly {
            do {
                _ = try await client.logout()
            } catch {
                let text = "\(error) \(error.localizedDescription)"
                if !AccountCleanupLogic.sessionAlreadyEnded(errorText: text) { throw error }
            }
        }
        await stop()
        SessionStore.delete(accountId: record.id)
        record.removeDirectories()
    }

    func refreshProfile() async {
        // A failed request (no connection yet at start) keeps what is known instead of wiping it;
        // the SDK's cached avatar shows until the server answers.
        if avatarUrl == nil, let cached = try? await client.cachedAvatarUrl() { avatarUrl = cached }
        if let name = try? await client.displayName() { displayName = name }
        do { avatarUrl = try await client.avatarUrl() } catch {}
    }

    // MARK: - Rooms

    private func apply(_ updates: [RoomListEntriesUpdate]) {
        for update in updates { ListDiff<Room>(update).apply(to: &roomObjects) }
        subscribeToRoomInfo()
        scheduleSummaryRebuild()
    }

    private func subscribeToRoomInfo() {
        // Only the current room objects stay in the id cache.
        var ids: [ObjectIdentifier: (room: Room, id: String)] = [:]
        ids.reserveCapacity(roomObjects.count)
        for room in roomObjects { ids[ObjectIdentifier(room)] = (room, roomId(of: room)) }
        roomIdCache = ids
        let current = Set(ids.values.map(\.id))
        for (id, handle) in roomInfoHandles where !current.contains(id) {
            handle.cancel()
            roomInfoHandles[id] = nil
        }
        for room in roomObjects {
            let id = roomId(of: room)
            guard roomInfoHandles[id] == nil else { continue }
            roomInfoHandles[id] = room.subscribeToRoomInfoUpdates(listener: RoomInfoUpdates { [weak self] info in
                Task { @MainActor in self?.apply(info) }
            })
        }
    }

    /// A room's id, read over the FFI only the first time this room object is seen.
    private func roomId(of room: Room) -> String {
        let key = ObjectIdentifier(room)
        if let known = roomIdCache[key], known.room === room { return known.id }
        let id = room.id()
        roomIdCache[key] = (room, id)
        return id
    }

    /// Sync brings room info updates in bursts (unread counts of many rooms at once). They are
    /// gathered for 120 ms and applied as one change of `rooms`, instead of one change (and one
    /// redraw of every list, one `onRoomsChanged`) each. A call starting or people joining or
    /// leaving one is applied at once, so ringing does not wait.
    private func apply(_ info: RoomInfo) {
        nextRoomInfoGeneration &+= 1
        roomInfoGeneration[info.id] = nextRoomInfoGeneration
        dirtySummaryIds.insert(info.id)
        pendingRoomInfos[info.id] = info
        if let existing = roomsById[info.id],
           existing.hasCall != info.hasRoomCall
            || existing.callParticipants != Self.uniqueParticipants(info.activeRoomCallParticipants) {
            flushRoomInfos()
            return
        }
        guard roomInfoFlush == nil else { return }
        roomInfoFlush = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 120_000_000)
            guard !Task.isCancelled else { return }
            self?.flushRoomInfos()
        }
    }

    private func flushRoomInfos() {
        roomInfoFlush?.cancel()
        roomInfoFlush = nil
        guard !pendingRoomInfos.isEmpty else { return }
        let infos = pendingRoomInfos
        pendingRoomInfos = [:]
        let knownIds = Set(roomObjects.map { roomId(of: $0) })
        var positions: [String: Int] = [:]
        positions.reserveCapacity(rooms.count)
        for (index, room) in rooms.enumerated() where positions[room.id] == nil { positions[room.id] = index }
        var next = rooms
        var changed = false
        var calls: [RoomSummary] = []
        for (id, info) in infos {
            guard let index = positions[id] else {
                // Keep updates for rooms still waiting on their first summary rebuild.
                if knownIds.contains(id) { pendingRoomInfos[id] = info }
                continue
            }
            let summary = makeSummary(info, lastMessage: next[index].lastMessage, lastActivity: next[index].lastActivity)
            if next[index] != summary {
                next[index] = summary
                changed = true
            }
            if !summary.callParticipants.isEmpty { calls.append(summary) }
        }
        if changed { rooms = next }
        for summary in calls { resolveProfiles(summary.callParticipants, in: summary.id) }
    }

    /// One entry per user, however many devices are in the call.
    private static func uniqueParticipants(_ userIds: [String]) -> [String] {
        var participants: [String] = []
        for userId in userIds where !participants.contains(userId) { participants.append(userId) }
        return participants
    }

    private func makeSummary(_ info: RoomInfo, lastMessage: String?, lastActivity: Date?) -> RoomSummary {
        let participants = Self.uniqueParticipants(info.activeRoomCallParticipants)
        // A direct message has no room avatar as a rule: it shows the other person's picture, from
        // the room's heroes (an invite has none yet, then the inviter is that person).
        var people: [String?] = info.heroes.map { AvatarChoice.usable($0.avatarUrl) ?? profiles[$0.userId]?.avatarUrl }
        if people.isEmpty, info.membership == .invited, let inviter = info.inviter { people = [inviter.avatarUrl] }
        return RoomSummary(
            id: info.id,
            name: info.displayName ?? info.rawName ?? info.canonicalAlias ?? info.id,
            avatarUrl: AvatarChoice.room(roomAvatar: info.avatarUrl, isDirect: info.isDirect, otherPeople: people),
            isDirect: info.isDirect,
            isSpace: info.isSpace,
            unread: info.numUnreadMessages,
            mentions: info.numUnreadMentions,
            notifications: info.numUnreadNotifications,
            hasCall: info.hasRoomCall,
            callParticipants: participants,
            isEncrypted: info.encryptionState == .encrypted,
            membership: info.membership,
            topic: info.topic,
            canonicalAlias: info.canonicalAlias,
            memberCount: info.joinedMembersCount,
            inviterName: info.inviter.map { $0.displayName ?? $0.userId },
            lastMessage: lastMessage,
            lastActivity: lastActivity,
            isVoiceRoom: isVoiceChannel(info.id),
            dmUserId: info.isDirect && info.heroes.count == 1 ? info.heroes.first?.userId : nil,
            isFavourite: info.isFavourite
        )
    }

    /// Keeps the newer preview date when combining an in-flight room read with a live summary.
    private static func mergePreview(
        liveMessage: String?, liveDate: Date?,
        readMessage: String?, readDate: Date?
    ) -> (message: String?, date: Date?) {
        if let readDate {
            if liveDate.map({ readDate >= $0 }) ?? true {
                return (readMessage, readDate)
            }
            return (liveMessage, liveDate)
        }
        if liveMessage == nil && liveDate == nil {
            return (readMessage, nil)
        }
        return (liveMessage, liveDate)
    }

    private func scheduleSummaryRebuild() {
        summaryTask?.cancel()
        let snapshot = roomObjects
        summaryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled, let owner = self else { return }
            // Every 10 minutes everything is read again (names and pictures of people in DMs);
            // rooms that changed in between are marked by their info updates (`dirtySummaryIds`).
            let full = owner.lastFullSummary.map { Date().timeIntervalSince($0) > 600 } ?? true
            let known = full ? [:] : owner.summarizedRooms
            let dirty = owner.dirtySummaryIds
            let infoGenBefore = owner.roomInfoGeneration
            let ids = snapshot.map { owner.roomId(of: $0) }
            var result: [RoomSummary?] = Array(repeating: nil, count: snapshot.count)
            var toRead: [(index: Int, room: Room)] = []
            for (index, room) in snapshot.enumerated() {
                let roomId = ids[index]
                if let previous = known[roomId], previous === room, !dirty.contains(roomId),
                   let existing = owner.roomsById[roomId] {
                    result[index] = existing
                } else {
                    toRead.append((index, room))
                }
            }
            // Up to six rooms at a time, away from the main actor; a room that cannot be read is left out.
            let reads = await MatrixAccount.readRooms(toRead)
            guard !Task.isCancelled, let self else { return }
            var stillDirty: Set<String> = []
            for (index, roomId) in ids.enumerated() {
                let infoAdvanced = self.roomInfoGeneration[roomId] != infoGenBefore[roomId]
                if let read = reads[index] {
                    // Spaces have no messages; every other room shows its newest one in the chat list.
                    let last = read.latest.flatMap { Self.preview(of: $0, isDirect: read.info.isDirect) }
                    let date = read.latest.flatMap { Self.date(of: $0) }
                    if infoAdvanced {
                        // A newer RoomInfo (for instance an incoming call) arrived during `readRooms`:
                        // keep its live fields and never regress `lastActivity` to an older/missing read.
                        stillDirty.insert(roomId)
                        let existing = self.roomsById[roomId]
                        let merged = Self.mergePreview(
                            liveMessage: existing?.lastMessage, liveDate: existing?.lastActivity,
                            readMessage: last, readDate: date)
                        if let pending = self.pendingRoomInfos.removeValue(forKey: roomId) {
                            result[index] = self.makeSummary(pending, lastMessage: merged.message, lastActivity: merged.date)
                        } else if var live = existing {
                            live.lastMessage = merged.message
                            live.lastActivity = merged.date
                            result[index] = live
                        } else {
                            result[index] = self.makeSummary(read.info, lastMessage: last, lastActivity: date)
                        }
                    } else {
                        // Drop any older RoomInfo queued before `infoGenBefore` so a later flush
                        // cannot overwrite this fresher first rebuild.
                        self.pendingRoomInfos.removeValue(forKey: roomId)
                        result[index] = self.makeSummary(read.info, lastMessage: last, lastActivity: date)
                    }
                } else if infoAdvanced, let prior = result[index] {
                    stillDirty.insert(roomId)
                    if let pending = self.pendingRoomInfos.removeValue(forKey: roomId) {
                        result[index] = self.makeSummary(pending, lastMessage: prior.lastMessage, lastActivity: prior.lastActivity)
                    } else if let live = self.roomsById[roomId] {
                        result[index] = live
                    }
                }
            }
            let rebuilt = result.compactMap { $0 }
            self.summarizedRooms = Dictionary(zip(ids, snapshot).map { ($0, $1) }, uniquingKeysWith: { first, _ in first })
            if full { self.lastFullSummary = Date() }
            // only what this run read cleanly; changes that came in during `readRooms` stay marked
            self.dirtySummaryIds.subtract(dirty.subtracting(stillDirty))
            // Setting publishes even an identical list, and every view of the account (chat list,
            // open chat, tabs) is re-evaluated; most rebuilds change nothing.
            if rebuilt != self.rooms { self.rooms = rebuilt }
            for summary in rebuilt where !summary.callParticipants.isEmpty {
                self.resolveProfiles(summary.callParticipants, in: summary.id)
            }
            let joined = Set(rebuilt.filter(\.isJoined).map(\.id))
            if joined != self.knownJoinedRooms {
                let first = self.knownJoinedRooms.isEmpty
                let added = joined.subtracting(self.knownJoinedRooms)
                self.knownJoinedRooms = joined
                Task { await self.loadRetentions(added) }
                if !first { await self.loadAllChannels() }
            }
        }
    }

    /// Info and newest message of rooms, six at a time and off the main actor, by their index.
    private nonisolated static func readRooms(_ rooms: [(index: Int, room: Room)]) async -> [Int: RoomRead] {
        guard !rooms.isEmpty else { return [:] }
        let reads = RoomReads()
        await withTaskGroup(of: Void.self) { group in
            var next = 0
            while next < min(6, rooms.count) {
                let entry = rooms[next]
                next += 1
                group.addTask { await MatrixAccount.readRoom(entry.room, index: entry.index, into: reads) }
            }
            while await group.next() != nil, next < rooms.count {
                let entry = rooms[next]
                next += 1
                group.addTask { await MatrixAccount.readRoom(entry.room, index: entry.index, into: reads) }
            }
        }
        return reads.all
    }

    private nonisolated static func readRoom(_ room: Room, index: Int, into reads: RoomReads) async {
        guard !Task.isCancelled, let info = try? await room.roomInfo() else { return }
        let latest: LatestEventValue? = info.isSpace ? nil : await room.latestEvent()
        reads.set(index, RoomRead(info: info, latest: latest))
    }

    /// The newest message for the chat list: "You: …" for your own, "Mia: …" in a group, the bare
    /// text in a direct message (it is clear who wrote it).
    private static func preview(of event: LatestEventValue, isDirect: Bool) -> String? {
        switch event {
        case .remote(_, let sender, let isOwn, let profile, let content):
            guard let text = TimelineController.preview(of: content) else { return nil }
            var name = sender
            if case .ready(let displayName?, _, _, _, _) = profile { name = displayName }
            return ChatListLogic.preview(text, isOwn: isOwn, isDirect: isDirect, senderName: name)
        case .local(_, _, _, let content, _):
            return TimelineController.preview(of: content).map { ChatListLogic.preview($0, isOwn: true, isDirect: isDirect, senderName: "") }
        default:
            return nil
        }
    }

    private static func date(of event: LatestEventValue) -> Date? {
        switch event {
        case .remote(let timestamp, _, _, _, _), .local(let timestamp, _, _, _, _), .remoteInvite(let timestamp, _, _):
            return Date(timeIntervalSince1970: TimeInterval(timestamp) / 1000)
        default:
            return nil
        }
    }

    func summary(for roomId: String) -> RoomSummary? { roomsById[roomId] }

    /// Sender and text of a room's newest message from someone else, for a notification.
    func notificationPreview(roomId: String) async -> (sender: String, text: String)? {
        guard let room = room(roomId),
              case .remote(_, let sender, let isOwn, let profile, let content) = await room.latestEvent(),
              !isOwn, let text = TimelineController.preview(of: content) else { return nil }
        if case .ready(let displayName?, _, _, _, _) = profile { return (displayName, text) }
        return (name(of: sender), text)
    }

    func room(_ roomId: String) -> Room? { try? client.getRoom(roomId: roomId) }

    var invites: [RoomSummary] {
        if let known = roomSlices.invites { return known }
        let found = rooms.filter(\.isInvite)
        roomSlices.invites = found
        return found
    }

    var directMessages: [RoomSummary] {
        if let known = roomSlices.directMessages { return known }
        let found = rooms.filter { $0.isDirect && !$0.isSpace && $0.isJoined }
        roomSlices.directMessages = found
        return found
    }

    /// Group rooms that are not part of any loaded server, shown under Home like Discord's DMs.
    var roomsOutsideServers: [RoomSummary] {
        // Message-mode rooms live in the defaults: read once per call, not once per room.
        let light = diddyLightRoomIds
        if let known = roomSlices.outside, roomSlices.outsideLightRooms == light { return known }
        let inServers = serverRoomIdsCache ?? Set(categories.values.flatMap { $0.flatMap { $0.channels.map(\.roomId) } })
        serverRoomIdsCache = inServers
        let found = rooms.filter {
            !$0.isDirect && !$0.isSpace && $0.isJoined && !inServers.contains($0.id)
                && !isDiddyOptionsRoom($0.id, topic: $0.topic, lightRooms: light)
        }
        roomSlices.outside = found
        roomSlices.outsideLightRooms = light
        return found
    }

    private func channelIds(inSpace spaceId: String) -> Set<String> {
        if let known = channelIdsCache[spaceId] { return known }
        let ids = Set((categories[spaceId] ?? []).flatMap { $0.channels.map(\.roomId) })
        channelIdsCache[spaceId] = ids
        return ids
    }

    func unreadCount(inSpace spaceId: String) -> UInt64 {
        channelIds(inSpace: spaceId).reduce(0) { $0 + (roomsById[$1]?.unread ?? 0) }
    }

    func mentionCount(inSpace spaceId: String) -> UInt64 {
        channelIds(inSpace: spaceId).reduce(0) { $0 + (roomsById[$1]?.mentions ?? 0) }
    }

    func isJoined(_ channel: SpaceRoom) -> Bool {
        roomsById[channel.roomId]?.isJoined ?? channel.isJoined
    }

    func isVoiceChannel(_ roomId: String) -> Bool { voiceRoomIds.contains(roomId) }
    /// For extensions in other files: `voiceRoomIds` can only be set in this file.
    func markVoiceRoom(_ roomId: String) { voiceRoomIds.insert(roomId) }

    func destination(for roomId: String) -> Destination {
        isVoiceChannel(roomId) ? .voice(roomId) : .text(roomId)
    }

    /// The server a channel belongs to, if any.
    func server(of roomId: String) -> String? {
        categories.first { $0.value.contains { $0.channels.contains { $0.roomId == roomId } } }?.key
    }

    // MARK: - People

    func name(of userId: String) -> String {
        profiles[userId]?.name ?? Self.localpart(userId)
    }

    nonisolated static func localpart(_ userId: String) -> String {
        let trimmed = userId.hasPrefix("@") ? String(userId.dropFirst()) : userId
        return trimmed.split(separator: ":").first.map(String.init) ?? userId
    }

    /// Fills in display names and avatars for ids the UI only knows as `@user:server`.
    func resolveProfiles(_ userIds: [String], in roomId: String) {
        let missing = userIds.filter { profiles[$0] == nil && !resolvingProfiles.contains($0) }
        guard !missing.isEmpty else { return }
        resolvingProfiles.formUnion(missing)
        let room = room(roomId)
        let client = client
        Task { [weak self] in
            // Four at a time, and one change of `profiles` per batch: each change re-evaluates
            // every view that shows people (a chat full of new senders asked one by one).
            for start in stride(from: 0, to: missing.count, by: 4) {
                let batch = Array(missing[start..<min(start + 4, missing.count)])
                let found = await withTaskGroup(of: (String, String?, String?)?.self) { group in
                    for userId in batch {
                        group.addTask {
                            if let member = try? await room?.member(userId: userId) {
                                return (userId, member.displayName, member.avatarUrl)
                            }
                            if let profile = try? await client.getProfile(userId: userId) {
                                return (userId, profile.displayName, profile.avatarUrl)
                            }
                            return nil
                        }
                    }
                    var results: [(userId: String, name: String?, avatarUrl: String?)] = []
                    while let next = await group.next() {
                        if let entry = next { results.append((entry.0, entry.1, entry.2)) }
                    }
                    return results
                }
                self?.remember(found)
                for userId in batch { self?.resolvingProfiles.remove(userId) }
            }
        }
    }

    func remember(userId: String, name: String?, avatarUrl: String?) {
        let summary = UserSummary(name: name ?? Self.localpart(userId), avatarUrl: avatarUrl)
        if profiles[userId] != summary { profiles[userId] = summary }
    }

    /// Many people at once (a member list): one change of `profiles` instead of one per person.
    /// Each change redraws every view that watches the account, and during a call rebuilds the
    /// call's member list.
    func remember(_ people: [(userId: String, name: String?, avatarUrl: String?)]) {
        var changed = profiles
        var any = false
        for person in people {
            let summary = UserSummary(name: person.name ?? Self.localpart(person.userId), avatarUrl: person.avatarUrl)
            if changed[person.userId] != summary {
                changed[person.userId] = summary
                any = true
            }
        }
        if any { profiles = changed }
    }

    /// Opens the existing direct message with someone or starts a new one.
    func directMessage(with userId: String) async throws -> String {
        if let existing = try? client.getDmRoom(userId: userId) { return existing.id() }
        return try await client.createRoom(request: CreateRoomParameters(
            name: nil,
            isEncrypted: true,
            isDirect: true,
            visibility: .private,
            preset: .trustedPrivateChat,
            invite: [userId]
        ))
    }

    func searchUsers(_ term: String) async throws -> [UserProfile] {
        try await client.searchUsers(searchTerm: term, limit: 25).results.filter { $0.userId != userId }
    }

    func acceptInvite(_ roomId: String) async throws {
        try await room(roomId)?.join()
        await reloadSpaces()
        await loadAllChannels()
    }

    func declineInvite(_ roomId: String) async throws {
        try await room(roomId)?.leave()
    }

    func leave(roomId: String) async throws {
        try await room(roomId)?.leave()
        await loadAllChannels()
    }

    // MARK: - Spaces ("servers")

    func reloadSpaces() async {
        guard let spaceService else { return }
        spaces = await spaceService.topLevelJoinedSpaces()
    }

    private func takeChannelGeneration() -> UInt64 {
        nextChannelGeneration += 1
        return nextChannelGeneration
    }

    private func publishChannels(spaceId: String, gen: UInt64, voice: Set<String>, categories loadedCategories: [ChannelCategory]) {
        publishedChannelGeneration[spaceId] = gen
        // Only real changes are published: each one redraws every view of the account.
        if !voice.isSubset(of: voiceRoomIds) { voiceRoomIds.formUnion(voice) }
        if categories[spaceId] != loadedCategories { categories[spaceId] = loadedCategories }
        if !loadedServers.contains(spaceId) { loadedServers.insert(spaceId) }
    }

    private func publishedChannelFloor(_ spaceId: String) -> UInt64 {
        max(channelStopFloor, publishedChannelGeneration[spaceId] ?? 0)
    }

    /// Loads the channels of a server: its rooms, and the rooms of each sub-space as a category.
    func loadChannels(spaceId: String) async {
        let gen = takeChannelGeneration()
        guard let loaded = await fetchChannels(spaceId: spaceId) else { return }
        let published = publishedChannelFloor(spaceId)
        // If a concurrent batch already fetched an even newer snapshot for this server, publish it
        // now so manual refreshes never return before the UI reflects the server's channels.
        if let staged = stagedChannels.removeValue(forKey: spaceId), staged.gen > max(gen, published) {
            publishChannels(spaceId: spaceId, gen: staged.gen, voice: staged.voice, categories: staged.categories)
            return
        }
        guard gen > published else { return }
        publishChannels(spaceId: spaceId, gen: gen, voice: loaded.voice, categories: loaded.categories)
    }

    /// A server's voice rooms and channel categories, read without changing anything yet.
    private func fetchChannels(spaceId: String) async -> (voice: Set<String>, categories: [ChannelCategory])? {
        guard let spaceService else { return nil }
        let voice = await fetchVoiceRooms(inSpace: spaceId)
        let top = await children(of: spaceId, service: spaceService)
        var result: [ChannelCategory] = []
        let direct = top.filter { !$0.isSubspace }
        if !direct.isEmpty {
            result.append(ChannelCategory(id: spaceId, name: "Channels", channels: direct))
        }
        for subspace in top where subspace.isSubspace {
            let channels = await channelsInCategory(subspace.roomId, service: spaceService, depth: 0)
            result.append(ChannelCategory(id: subspace.roomId, name: subspace.displayName, channels: channels))
        }
        return (voice, result)
    }

    /// For `loadEveryServersChannels`: reads one server and keeps the answer for the batch.
    private func stageChannels(spaceId: String) async {
        let gen = takeChannelGeneration()
        guard let loaded = await fetchChannels(spaceId: spaceId),
              gen > publishedChannelFloor(spaceId),
              gen > (stagedChannels[spaceId]?.gen ?? 0) else { return }
        stagedChannels[spaceId] = (gen: gen, voice: loaded.voice, categories: loaded.categories)
    }

    private func fetchVoiceRooms(inSpace spaceId: String) async -> Set<String> {
        var result: Set<String> = []
        var next: String?
        let encoded = spaceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? spaceId
        for _ in 0..<10 {
            var path = "/_matrix/client/v1/rooms/\(encoded)/hierarchy?limit=200"
            if let next, let token = next.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) { path += "&from=\(token)" }
            guard let json = try? await clientRequest(path) else { break }
            for room in json["rooms"] as? [[String: Any]] ?? [] where room["room_type"] as? String == "org.matrix.msc3417.call" {
                if let id = room["room_id"] as? String { result.insert(id) }
            }
            next = json["next_batch"] as? String
            if next == nil { break }
        }
        return result
    }

    /// Categories are flat like Discord's, so spaces nested deeper fold into their category.
    private func channelsInCategory(_ spaceId: String, service: SpaceService, depth: Int) async -> [SpaceRoom] {
        var result: [SpaceRoom] = []
        for child in await children(of: spaceId, service: service) {
            if !child.isSubspace {
                result.append(child)
            } else if depth < 3 {
                result += await channelsInCategory(child.roomId, service: service, depth: depth + 1)
            }
        }
        return result
    }

    /// The channels of every server. Many places ask for this (start, a changed server list,
    /// coming back to the app, joins). Only one run goes at a time: a request during a run gets one
    /// more run afterwards instead of a second one alongside, and the servers load side by side.
    func loadAllChannels() async {
        channelsRequested += 1
        let wanted = channelsRequested
        while channelsDone < wanted {
            if let running = channelsTask {
                await running.value
                continue
            }
            let generation = channelsRequested
            let task = Task { @MainActor in
                await self.loadEveryServersChannels()
                self.channelsDone = max(self.channelsDone, generation)
                self.channelsLoadedAt = Date()
                self.channelsTask = nil
            }
            channelsTask = task
            await task.value
        }
    }

    /// Reads every server (four at a time) and publishes voice rooms, categories and loaded
    /// servers once at the end, instead of three changes per server.
    private func loadEveryServersChannels() async {
        let ids = spaces.map(\.roomId)
        stagedChannels = [:]
        await withTaskGroup(of: Void.self) { group in
            var next = 0
            while next < min(4, ids.count) {
                let id = ids[next]
                next += 1
                group.addTask { await self.stageChannels(spaceId: id) }
            }
            while await group.next() != nil, next < ids.count {
                let id = ids[next]
                next += 1
                group.addTask { await self.stageChannels(spaceId: id) }
            }
        }
        let staged = stagedChannels
        stagedChannels = [:]
        var voice = voiceRoomIds
        var allCategories = categories
        var loaded = loadedServers
        for (spaceId, entry) in staged where entry.gen > publishedChannelFloor(spaceId) {
            publishedChannelGeneration[spaceId] = entry.gen
            voice.formUnion(entry.voice)
            allCategories[spaceId] = entry.categories
            loaded.insert(spaceId)
        }
        if voice != voiceRoomIds { voiceRoomIds = voice }
        if allCategories != categories { categories = allCategories }
        if loaded != loadedServers { loadedServers = loaded }
    }

    private func children(of spaceId: String, service: SpaceService) async -> [SpaceRoom] {
        guard let list = try? await service.spaceRoomList(spaceId: spaceId) else { return [] }
        for _ in 0..<20 {
            if case .idle(let endReached) = list.paginationState(), endReached { break }
            do { try await list.paginate() } catch { break }
        }
        // A joined Diddy Options room is plumbing, not a channel; desktop hides it too. One you
        // have not joined stays visible, since profiles can only be read from inside it.
        return await list.rooms().filter { !(isDiddyOptionsRoom($0.roomId, topic: $0.topic) && isJoined($0)) }
    }

    func join(_ channel: SpaceRoom) async throws {
        _ = try await client.joinRoomByIdOrAlias(roomIdOrAlias: channel.roomId, serverNames: channel.via)
        if let spaceId = server(of: channel.roomId) {
            await loadChannels(spaceId: spaceId)
        }
    }

    func unjoinedChannels(inSpace spaceId: String) -> [SpaceRoom] {
        (categories[spaceId] ?? []).flatMap(\.channels).filter { !isJoined($0) }
    }

    /// The desktop app's "Join All Rooms": a Matrix server does not put you in its channels on its own.
    func joinAllChannels(inSpace spaceId: String) async -> Int {
        var failed = 0
        for channel in unjoinedChannels(inSpace: spaceId) {
            do { _ = try await client.joinRoomByIdOrAlias(roomIdOrAlias: channel.roomId, serverNames: channel.via) } catch { failed += 1 }
        }
        await loadChannels(spaceId: spaceId)
        return failed
    }

    /// Joins a server or room from an alias, room id or matrix.to link. Returns its room id.
    func joinServer(from input: String) async throws -> String {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        var via: [String] = []
        if let range = text.range(of: "matrix.to/#/") {
            text = String(text[range.upperBound...])
            if let query = text.firstIndex(of: "?") {
                via = URLComponents(string: "x:/?" + text[text.index(after: query)...])?
                    .queryItems?.filter { $0.name == "via" }.compactMap(\.value) ?? []
                text = String(text[..<query])
            }
            text = text.removingPercentEncoding ?? text
        }
        guard text.hasPrefix("#") || text.hasPrefix("!") else {
            throw DiddyError(L("ios.errorsExtra.enterAnAddressLikeCommunityMatrixOrgOrAMatrixToLink"))
        }
        let room = try await client.joinRoomByIdOrAlias(roomIdOrAlias: text, serverNames: via)
        await reloadSpaces()
        await loadAllChannels()
        return room.id()
    }

    /// A server is a Matrix space, joinable by invite or, if public, by anyone with the address.
    func createServer(name: String, topic: String, isPublic: Bool) async throws -> String {
        let id = try await client.createRoom(request: CreateRoomParameters(
            name: name,
            topic: topic.isEmpty ? nil : topic,
            isEncrypted: false,
            visibility: .private,
            preset: isPublic ? .publicChat : .privateChat,
            isSpace: true
        ))
        try? await waitForRoom(id)
        await reloadSpaces()
        // Every server starts with a place to talk, like on Discord. The server already exists at
        // this point, so a failure here must not read as "try again": that would make a duplicate.
        // The empty channel list offers "Create a channel" instead.
        _ = try? await createChannel(in: id, name: "general", topic: "", isVoice: false, encrypted: !isPublic)
        _ = try? await createChannel(in: id, name: "General", topic: "", isVoice: true, encrypted: !isPublic)
        await loadChannels(spaceId: id)
        return id
    }

    /// Creates a channel any server member can join. The SDK's request type cannot set a room type,
    /// which voice channels need, so this goes to the client API directly.
    func createChannel(in spaceId: String, name: String, topic: String, isVoice: Bool, encrypted: Bool) async throws -> String {
        guard let space = room(spaceId) else { throw DiddyError(L("ios.errorsExtra.thisServerIsNotAvailableYet")) }
        let via = [(try? client.userIdServerName()) ?? record.serverName]
        var state: [[String: Any]] = [
            [
                "type": "m.room.join_rules",
                "state_key": "",
                "content": [
                    "join_rule": "restricted",
                    "allow": [["type": "m.room_membership", "room_id": spaceId, "via": via]],
                ],
            ],
            ["type": "m.space.parent", "state_key": spaceId, "content": ["via": via, "canonical": true]],
        ]
        if encrypted {
            state.append(["type": "m.room.encryption", "state_key": "", "content": ["algorithm": "m.megolm.v1.aes-sha2"]])
        }
        var body: [String: Any] = ["name": name, "preset": "private_chat", "visibility": "private", "initial_state": state]
        if !topic.isEmpty { body["topic"] = topic }
        if isVoice {
            body["creation_content"] = ["type": "org.matrix.msc3417.call"]
            // Joining a call writes a state event; members must be allowed to.
            body["power_level_content_override"] = ["events": ["org.matrix.msc3401.call.member": 0]]
        }
        let id = try await postCreateRoom(body)
        if isVoice { voiceRoomIds.insert(id) }
        // Written directly: the SDK's addChildToSpace fails until the new room has synced.
        let child = try JSONSerialization.data(withJSONObject: ["via": via, "suggested": true])
        _ = try await space.sendStateEventRaw(
            eventType: "m.space.child",
            stateKey: id,
            content: String(decoding: child, as: UTF8.self),
            requestConfigOverride: nil
        )
        try? await waitForRoom(id)
        await loadChannels(spaceId: spaceId)
        return id
    }

    private func postCreateRoom(_ body: [String: Any]) async throws -> String {
        let json = try await clientRequest("/_matrix/client/v3/createRoom", body: body)
        guard let id = json["room_id"] as? String else { throw DiddyError(L("ios.errorsExtra.theServerCouldNotCreateTheChannel")) }
        return id
    }

    /// For the few client API calls the SDK has no way to make. A body is sent with POST unless
    /// another method is given.
    func clientRequest(_ path: String, body: [String: Any]? = nil, method: String? = nil) async throws -> [String: Any] {
        let data = try await clientRequestData(path, body: body, method: method)
        return await Self.parsedJSON(data) as? [String: Any] ?? [:]
    }

    /// The same for the calls that answer with a JSON array, such as a room's whole state.
    func clientRequestArray(_ path: String) async throws -> [[String: Any]] {
        let data = try await clientRequestData(path, body: nil, method: nil)
        return await Self.parsedJSON(data) as? [[String: Any]] ?? []
    }

    /// Parses away from the main thread: a room's whole state or 300 messages can be megabytes.
    private nonisolated static func parsedJSON(_ data: Data) async -> Any? {
        await Task.detached(priority: .utility) {
            ParsedJSON(value: try? JSONSerialization.jsonObject(with: data))
        }.value.value
    }

    private func clientRequestData(_ path: String, body: [String: Any]?, method: String?) async throws -> Data {
        let session = try client.session()
        let base = session.homeserverUrl.hasSuffix("/") ? String(session.homeserverUrl.dropLast()) : session.homeserverUrl
        guard let url = URL(string: base + path) else { throw DiddyError(L("ios.errorsExtra.invalidHomeserverUrl")) }
        var request = URLRequest(url: url)
        request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
        if let method { request.httpMethod = method }
        if let body {
            if method == nil { request.httpMethod = "POST" }
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            throw ClientAPIError(
                errcode: json["errcode"] as? String,
                message: json["error"] as? String ?? "The server refused the request.",
                maxDelay: SendLaterLogic.maxDelayExceeded(json)
            )
        }
        return data
    }

    func joinedMembers(of roomId: String) async throws -> [String] {
        let json = try await clientRequest("/_matrix/client/v3/rooms/\(Self.pathComponent(roomId))/joined_members")
        return (json["joined"] as? [String: Any]).map { Array($0.keys) } ?? []
    }

    /// The content of one state event, read from the server. Throws when the room has none.
    func stateContent(of roomId: String, type: String, stateKey: String) async throws -> [String: Any] {
        try await clientRequest(
            "/_matrix/client/v3/rooms/\(Self.pathComponent(roomId))/state/\(Self.pathComponent(type))/\(Self.pathComponent(stateKey))"
        )
    }

    private static func pathComponent(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#"))) ?? value
    }

    /// A room created or joined a moment ago reaches the client with the next sync.
    func waitForRoom(_ roomId: String) async throws {
        for _ in 0..<40 {
            if room(roomId) != nil { return }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
        throw DiddyError(L("ios.errorsExtra.theRoomDidNotArriveFromTheServerInTime"))
    }

    /// Leaves a server, and its channels too as on Discord unless `withChannels` is off (desktop
    /// leaves only the server).
    func leaveServer(_ spaceId: String, withChannels: Bool = true) async throws {
        guard let spaceService else { return }
        let handle = try await spaceService.leaveSpace(spaceId: spaceId)
        let everything = handle.rooms().map(\.spaceRoom.roomId)
        try await handle.leave(roomIds: withChannels ? (everything.contains(spaceId) ? everything : everything + [spaceId]) : [spaceId])
        categories[spaceId] = nil
        loadedServers.remove(spaceId)
        await reloadSpaces()
    }

    // MARK: - Encryption

    var needsRecovery: Bool {
        verificationState == .unverified || recoveryState == .incomplete
    }

    func recover(with key: String) async throws {
        try await client.encryption().recover(recoveryKey: key.trimmingCharacters(in: .whitespacesAndNewlines))
    }
}

/// What `MatrixAccount.readRooms` read of one room.
private struct RoomRead {
    let info: RoomInfo
    let latest: LatestEventValue?
}

/// Filled by several tasks at once (`MatrixAccount.readRooms`).
private final class RoomReads: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [Int: RoomRead] = [:]

    func set(_ index: Int, _ read: RoomRead) {
        lock.lock()
        entries[index] = read
        lock.unlock()
    }

    var all: [Int: RoomRead] {
        lock.lock()
        defer { lock.unlock() }
        return entries
    }
}

/// Parsed JSON, handed across tasks (`Any` is not `Sendable`; nothing else holds it).
private struct ParsedJSON: @unchecked Sendable {
    let value: Any?
}

/// See `MatrixAccount.people`.
@MainActor
final class AccountDetails: ObservableObject {
    func changed() { objectWillChange.send() }
}

/// One room of an account, for the open chat: says when that room's summary or notification level
/// changes, not when any other room does (the account itself changes for every room).
@MainActor
final class RoomWatch: ObservableObject {
    @Published private(set) var summary: RoomSummary?
    @Published private(set) var notifyLevel: RoomNotifyLevel?
    private var subscriptions: [AnyCancellable] = []

    init(account: MatrixAccount, roomId: String) {
        summary = account.summary(for: roomId)
        notifyLevel = account.roomNotifyLevels[roomId]
        subscriptions = [
            account.$rooms
                .map { rooms in rooms.first { $0.id == roomId } }
                .removeDuplicates()
                .sink { [weak self] in self?.summary = $0 },
            account.$roomNotifyLevels
                .map { $0[roomId] }
                .removeDuplicates()
                .sink { [weak self] in self?.notifyLevel = $0 },
        ]
    }
}
