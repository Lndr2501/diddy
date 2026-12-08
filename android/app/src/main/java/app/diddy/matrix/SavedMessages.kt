package app.diddy.matrix

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import app.diddy.util.ClientApiError
import app.diddy.util.Json
import app.diddy.util.friendlyMessage
import app.diddy.util.obj
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * A bookmarked message stored in Matrix account data (`app.diddy.saved_messages`).
 * Account data is not encrypted: only room id, event id and timestamp are stored here,
 * never message content. Format and merge rules match `cinny/src/app/utils/savedMessages.ts`
 * and `ios/Diddy/Matrix/SavedMessages.swift`.
 */
data class SavedMessage(
    val roomId: String,
    val eventId: String,
    val savedTs: Long,
) {
    val id: String get() = SavedMessagesLogic.key(roomId, eventId)

    fun json(): Map<String, Any?> = linkedMapOf(
        "room_id" to roomId,
        "event_id" to eventId,
        "saved_ts" to savedTs,
    )
}

/** Short-lived removal marker so merges do not bring a removed message back. */
data class SavedRemoval(
    val roomId: String,
    val eventId: String,
    val removedTs: Long,
) {
    val id: String get() = SavedMessagesLogic.key(roomId, eventId)

    fun json(): Map<String, Any?> = linkedMapOf(
        "room_id" to roomId,
        "event_id" to eventId,
        "removed_ts" to removedTs,
    )
}

/** The saved messages list as stored and used by the app: saved newest first. */
data class SavedMessagesState(
    val saved: List<SavedMessage> = emptyList(),
    val removed: List<SavedRemoval> = emptyList(),
) {
    fun contains(roomId: String, eventId: String): Boolean =
        saved.any { it.roomId == roomId && it.eventId == eventId }

    fun json(): Map<String, Any?> = linkedMapOf(
        "version" to 1,
        "saved" to saved.map { it.json() },
        "removed" to removed.map { it.json() },
    )
}

object SavedMessagesLogic {
    const val TYPE = "app.diddy.saved_messages"
    /** At most this many saved messages (300 plus markers stay well under the 64 KB event limit). */
    const val SAVED_MESSAGES_LIMIT = 300
    /** Removal markers older than this are dropped. */
    const val REMOVED_KEEP_MS = 30L * 24 * 60 * 60 * 1000
    /** At most this many removal markers, keeping the newest. */
    const val REMOVED_LIMIT = 100

    enum class SaveResult { SAVED, ALREADY, FULL }

    data class SaveOutcome(val state: SavedMessagesState, val result: SaveResult)

    fun key(roomId: String, eventId: String): String = "$roomId\u0000$eventId"

    fun isValidId(value: Any?, sigil: Char): Boolean =
        value is String && value.length in 2..255 && value[0] == sigil

    fun validTimestamp(value: Any?): Long? = when (value) {
        is Long -> value.takeIf { it >= 0L }
        is Int -> value.toLong().takeIf { it >= 0L }
        is Short -> value.toLong().takeIf { it >= 0L }
        is Byte -> value.toLong().takeIf { it >= 0L }
        is Number -> {
            val doubleValue = value.toDouble()
            if (!doubleValue.isFinite() || doubleValue < 0.0 || doubleValue >= Long.MAX_VALUE.toDouble()) {
                null
            } else {
                val longValue = doubleValue.toLong()
                if (longValue.toDouble() == doubleValue) longValue else null
            }
        }
        else -> null
    }

    /** Reads stored content; malformed entries are skipped and duplicates keep their newest time. */
    fun parse(raw: Any?, now: Long): SavedMessagesState = merge(now, raw)

    fun parseJson(text: String?, now: Long): SavedMessagesState = parse(Json.parse(text), now)

    /** Merges multiple sources: per message the newer of saved and removed wins (equal -> removed). */
    fun merge(now: Long, vararg sources: Any?): SavedMessagesState {
        val saves = HashMap<String, SavedMessage>()
        val removals = HashMap<String, SavedRemoval>()
        for (source in sources) {
            val map = source.obj() ?: continue
            for (raw in map["saved"] as? List<*> ?: emptyList<Any?>()) {
                val item = raw.obj() ?: continue
                val roomId = item["room_id"]?.takeIf { isValidId(it, '!') } as? String ?: continue
                val eventId = item["event_id"]?.takeIf { isValidId(it, '$') } as? String ?: continue
                val ts = validTimestamp(item["saved_ts"]) ?: continue
                val id = key(roomId, eventId)
                if (ts > (saves[id]?.savedTs ?: -1L)) {
                    saves[id] = SavedMessage(roomId, eventId, ts)
                }
            }
            for (raw in map["removed"] as? List<*> ?: emptyList<Any?>()) {
                val item = raw.obj() ?: continue
                val roomId = item["room_id"]?.takeIf { isValidId(it, '!') } as? String ?: continue
                val eventId = item["event_id"]?.takeIf { isValidId(it, '$') } as? String ?: continue
                val ts = validTimestamp(item["removed_ts"]) ?: continue
                val id = key(roomId, eventId)
                if (ts > (removals[id]?.removedTs ?: -1L)) {
                    removals[id] = SavedRemoval(roomId, eventId, ts)
                }
            }
        }
        val saved = saves.values
            .filter { it.savedTs > (removals[it.id]?.removedTs ?: -1L) }
            .sortedWith(compareByDescending<SavedMessage> { it.savedTs }.thenBy { it.id })
            .take(SAVED_MESSAGES_LIMIT)
        val removed = removals.values
            .filter { it.removedTs >= (saves[it.id]?.savedTs ?: -1L) && now - it.removedTs <= REMOVED_KEEP_MS }
            .sortedWith(compareByDescending<SavedRemoval> { it.removedTs }.thenBy { it.id })
            .take(REMOVED_LIMIT)
        return SavedMessagesState(saved = saved, removed = removed)
    }

    /** Adds a message at the top. A full list stays unchanged and reports `FULL`. */
    fun save(state: SavedMessagesState, roomId: String, eventId: String, now: Long): SaveOutcome {
        if (!isValidId(roomId, '!') || !isValidId(eventId, '$')) return SaveOutcome(state, SaveResult.ALREADY)
        if (state.contains(roomId, eventId)) return SaveOutcome(state, SaveResult.ALREADY)
        if (state.saved.size >= SAVED_MESSAGES_LIMIT) return SaveOutcome(state, SaveResult.FULL)
        val previousRemoved = state.removed.firstOrNull { it.roomId == roomId && it.eventId == eventId }?.removedTs ?: -1L
        // Newer than its removal marker even when this device's clock is behind another device's.
        val savedTs = maxOf(now, previousRemoved + 1L)
        val next = merge(
            now,
            state.json(),
            mapOf("saved" to listOf(SavedMessage(roomId, eventId, savedTs).json())),
        )
        return SaveOutcome(next, SaveResult.SAVED)
    }

    /** Removes a single saved message and records a removal marker so merges keep it removed. */
    fun remove(state: SavedMessagesState, roomId: String, eventId: String, now: Long): SavedMessagesState =
        remove(state, listOf(roomId to eventId), now)

    /** Removes multiple saved messages and records a removal marker for each existing entry. */
    fun remove(state: SavedMessagesState, items: List<Pair<String, String>>, now: Long): SavedMessagesState {
        val markers = mutableListOf<Map<String, Any?>>()
        for ((roomId, eventId) in items) {
            val current = state.saved.firstOrNull { it.roomId == roomId && it.eventId == eventId } ?: continue
            markers += SavedRemoval(roomId, eventId, maxOf(now, current.savedTs + 1L)).json()
        }
        if (markers.isEmpty()) return state
        return merge(now, state.json(), mapOf("removed" to markers))
    }

    /** Whether the server's list misses something of ours (crossed write), so the merge must be rewritten. */
    fun needsRewrite(remote: Any?, ours: SavedMessagesState, now: Long): Boolean =
        parse(remote, now) != merge(now, remote, ours.json())

    fun accountDataPath(userId: String): String =
        "/_matrix/client/v3/user/${MatrixAccount.pathComponent(userId)}/account_data/${MatrixAccount.pathComponent(TYPE)}"

    fun eventPath(roomId: String, eventId: String): String =
        "/_matrix/client/v3/rooms/${MatrixAccount.pathComponent(roomId)}/event/${MatrixAccount.pathComponent(eventId)}"

    fun isRedactedEventJson(json: Map<String, Any?>?): Boolean =
        json?.get("unsigned").obj()?.get("redacted_because") != null
}

/** Transport seam so `SavedMessagesStore` can be unit-tested without a live Matrix client. */
interface SavedMessagesTransport {
    suspend fun readCached(): Map<String, Any?>?
    suspend fun fetchRemote(): Map<String, Any?>?
    suspend fun writeRemote(content: Map<String, Any?>)
}

/** Connects `SavedMessagesStore` to a signed-in `MatrixAccount` and `matrix-rust-sdk` account data. */
class MatrixAccountSavedMessagesTransport(private val account: MatrixAccount) : SavedMessagesTransport {
    override suspend fun readCached(): Map<String, Any?>? =
        runCatching { account.client.accountData(SavedMessagesLogic.TYPE)?.let { Json.obj(it) } }.getOrNull()

    override suspend fun fetchRemote(): Map<String, Any?>? = try {
        account.clientRequest(SavedMessagesLogic.accountDataPath(account.userId))
    } catch (e: ClientApiError) {
        if (e.status == 404) null else throw e
    }

    override suspend fun writeRemote(content: Map<String, Any?>) {
        account.client.setAccountData(SavedMessagesLogic.TYPE, Json.encode(content))
    }
}

/**
 * Per-account store for saved messages. Operations are serialized; every mutation fetches the
 * latest server list first and reconciles once after writing to handle crossed writes.
 */
class SavedMessagesStore(
    private val transport: SavedMessagesTransport,
    private val now: () -> Long = { System.currentTimeMillis() },
) {
    var state by mutableStateOf(SavedMessagesState())
        private set
    var loaded by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
    var limitReached by mutableStateOf(false)

    private val mutex = Mutex()

    suspend fun refresh(reportError: Boolean = true) = mutex.withLock {
        if (!loaded) {
            runCatching { transport.readCached() }.getOrNull()?.let { cached ->
                state = SavedMessagesLogic.parse(cached, now())
            }
        }
        try {
            val remote = transport.fetchRemote()
            state = SavedMessagesLogic.parse(remote, now())
            loaded = true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (reportError) error = e.friendlyMessage
        }
    }

    suspend fun toggle(roomId: String, eventId: String) {
        if (state.contains(roomId, eventId)) remove(roomId, eventId) else save(roomId, eventId)
    }

    suspend fun save(roomId: String, eventId: String): SavedMessagesLogic.SaveResult = mutex.withLock {
        try {
            val remote = transport.fetchRemote()
            val base = SavedMessagesLogic.parse(remote, now())
            val outcome = SavedMessagesLogic.save(base, roomId, eventId, now())
            if (outcome.result == SavedMessagesLogic.SaveResult.FULL) {
                state = base
                loaded = true
                limitReached = true
                return@withLock outcome.result
            }
            if (outcome.state == base) {
                state = base
                loaded = true
                return@withLock outcome.result
            }
            writeAndReconcile(outcome.state)
            outcome.result
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = e.friendlyMessage
            SavedMessagesLogic.SaveResult.ALREADY
        }
    }

    suspend fun remove(roomId: String, eventId: String) = mutex.withLock {
        try {
            val remote = transport.fetchRemote()
            val base = SavedMessagesLogic.parse(remote, now())
            val next = SavedMessagesLogic.remove(base, roomId, eventId, now())
            if (next == base) {
                state = base
                loaded = true
                return@withLock
            }
            writeAndReconcile(next)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = e.friendlyMessage
        }
    }

    private suspend fun writeAndReconcile(next: SavedMessagesState) {
        transport.writeRemote(next.json())
        state = next
        loaded = true
        val after = transport.fetchRemote()
        val ts = now()
        val merged = SavedMessagesLogic.merge(ts, after, next.json())
        if (SavedMessagesLogic.needsRewrite(after, next, ts)) {
            transport.writeRemote(merged.json())
        }
        state = merged
    }
}
