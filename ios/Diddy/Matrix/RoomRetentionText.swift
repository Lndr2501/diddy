import Foundation

/// Texts and the server read for automatic message deletion (#245); the rules are in RoomRetention.
enum RoomRetentionText {
    /// "1 hour", "7 days" ... in the app language.
    static func duration(_ lifetime: Int64) -> String {
        let (unit, count) = RoomRetention.label(lifetime)
        let values = ["count": String(count)]
        switch unit {
        case .days: return L("room.retention.days", values)
        case .hours: return L("room.retention.hours", values)
        case .minutes: return L("room.retention.minutes", values)
        }
    }

    /// The line in the chat header, e.g. "Auto-delete: 1 day".
    static func header(_ lifetime: Int64) -> String {
        L("room.retention.header", ["duration": duration(lifetime)])
    }
}

extension MatrixAccount {
    private func bumpRetentionGeneration(_ roomId: String) -> UInt64 {
        nextRetentionGeneration &+= 1
        retentionGenerations[roomId] = nextRetentionGeneration
        return nextRetentionGeneration
    }

    /// The room's message lifetime read from the server: `.some(nil)` when the room keeps its
    /// history, nil when the server could not be asked (keep what was known).
    func roomRetention(_ roomId: String) async -> Int64?? {
        let gen = bumpRetentionGeneration(roomId)
        let result = await readRetention(roomId)
        guard retentionGenerations[roomId] == gen else {
            if let known = retentionLifetimes[roomId] { return .some(known) }
            return nil
        }
        if let lifetime = result {
            rememberRetention(lifetime, roomId)
        }
        return result
    }

    /// `roomRetention` without keeping the answer.
    private func readRetention(_ roomId: String) async -> Int64?? {
        do {
            let content = try await clientRequest(
                RoomSettingsAPI.rooms(roomId, "/state/\(RoomSettingsAPI.enc(RoomRetention.eventType))/"),
                method: "GET")
            return .some(RoomRetention.lifetime(content))
        } catch let error as ClientAPIError where error.errcode == "M_NOT_FOUND" {
            return .some(nil)
        } catch {
            return nil
        }
    }

    private func rememberRetention(_ lifetime: Int64?, _ roomId: String) {
        guard retentionLifetimes[roomId] != lifetime else { return }
        retentionLifetimes[roomId] = lifetime
        objectWillChange.send()
    }

    /// Reads the lifetime of newly joined rooms in the background, five at a time, and says the
    /// account changed once at the end (not once per room).
    func loadRetentions(_ roomIds: Set<String>) async {
        let ids = roomIds.sorted()
        guard !ids.isEmpty else { return }
        var found: [(roomId: String, gen: UInt64, lifetime: Int64?)] = []
        await withTaskGroup(of: (String, UInt64, Int64??).self) { group in
            var next = 0
            while next < min(5, ids.count) {
                let roomId = ids[next]
                next += 1
                let gen = bumpRetentionGeneration(roomId)
                group.addTask { (roomId, gen, await self.readRetention(roomId)) }
            }
            while let (roomId, gen, result) = await group.next() {
                if let lifetime = result { found.append((roomId, gen, lifetime)) }
                if next < ids.count, !Task.isCancelled {
                    let nextId = ids[next]
                    next += 1
                    let nextGen = bumpRetentionGeneration(nextId)
                    group.addTask { (nextId, nextGen, await self.readRetention(nextId)) }
                }
            }
        }
        var changed = false
        for entry in found
        where retentionGenerations[entry.roomId] == entry.gen
            && retentionLifetimes[entry.roomId] != entry.lifetime {
            retentionLifetimes[entry.roomId] = entry.lifetime
            changed = true
        }
        if changed { objectWillChange.send() }
    }

    /// The chat list preview, or nil once the newest message has expired in a room with
    /// automatic deletion.
    func shownLastMessage(_ room: RoomSummary) -> String? {
        guard let text = room.lastMessage else { return nil }
        guard let lifetime = retentionLifetimes[room.id], let date = room.lastActivity else { return text }
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return RoomRetention.isExpired(ts: Int64(date.timeIntervalSince1970 * 1000), lifetime: lifetime, now: now) ? nil : text
    }
}
