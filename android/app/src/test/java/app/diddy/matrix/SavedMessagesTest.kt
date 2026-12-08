package app.diddy.matrix

import app.diddy.util.Json
import app.diddy.util.obj
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SavedMessagesTest {
    private val day = 24L * 60 * 60 * 1000
    private val now = 1_800_000_000_000L
    private val r1 = "!one:example.org"
    private val r2 = "!two:example.org"

    @Test fun usesSharedAccountDataKeyAndLimits() {
        assertEquals("app.diddy.saved_messages", SavedMessagesLogic.TYPE)
        assertEquals(300, SavedMessagesLogic.SAVED_MESSAGES_LIMIT)
        assertEquals(100, SavedMessagesLogic.REMOVED_LIMIT)
        assertEquals(30L * day, SavedMessagesLogic.REMOVED_KEEP_MS)
    }

    @Test fun sharedFixtureRoundTripMatchesDesktopAndIosWireFormat() {
        val text = javaClass.getResource("/saved-messages.json")!!.readText()
        for (raw in Json.arr(text)!!) {
            val fixture = raw.obj()!!
            val inputs = (fixture["inputs"] as List<*>).toTypedArray()
            val merged = SavedMessagesLogic.merge((fixture["now"] as Number).toLong(), *inputs)
            val encoded = Json.encode(merged.json())
            assertEquals(fixture["name"].toString(), Json.encode(fixture["expected"]), encoded)
            // JSON round trip must preserve exact state.
            val reparsed = SavedMessagesLogic.parseJson(encoded, (fixture["now"] as Number).toLong())
            assertEquals(merged, reparsed)
        }
    }

    @Test fun savingPutsNewestOnTopOnceAndStoresOnlyIdentifiers() {
        var state = SavedMessagesState()
        val first = SavedMessagesLogic.save(state, r1, "\$a", now)
        assertEquals(SavedMessagesLogic.SaveResult.SAVED, first.result)
        state = first.state

        val second = SavedMessagesLogic.save(state, r2, "\$b", now + 1)
        assertEquals(SavedMessagesLogic.SaveResult.SAVED, second.result)
        state = second.state
        assertEquals(listOf("\$b", "\$a"), state.saved.map { it.eventId })

        val duplicate = SavedMessagesLogic.save(state, r1, "\$a", now + 2)
        assertEquals(SavedMessagesLogic.SaveResult.ALREADY, duplicate.result)
        assertEquals(state, duplicate.state)
        assertTrue(state.contains(r1, "\$a"))
        assertFalse(state.contains(r2, "\$a"))

        // Wire format stores version, saved, removed with only room_id, event_id and timestamp.
        val wire = first.state.json()
        assertEquals(setOf("version", "saved", "removed"), wire.keys)
        assertEquals(1, wire["version"])
        @Suppress("UNCHECKED_CAST")
        val savedItem = (wire["saved"] as List<Map<String, Any?>>).single()
        assertEquals(mapOf("room_id" to r1, "event_id" to "\$a", "saved_ts" to now), savedItem)
        assertEquals(emptyList<Any?>(), wire["removed"])
    }

    @Test fun fullListRefusesOneMoreAndStaysUnder64Kb() {
        val saved = (0 until SavedMessagesLogic.SAVED_MESSAGES_LIMIT).map { i ->
            mapOf("room_id" to "!${"r".repeat(18)}:matrix.example.org", "event_id" to "\$${i.toString().padStart(43, 'x')}", "saved_ts" to now - i)
        }
        val state = SavedMessagesLogic.parse(mapOf("saved" to saved), now)
        assertEquals(300, state.saved.size)

        val full = SavedMessagesLogic.save(state, r2, "\$new", now + 1)
        assertEquals(SavedMessagesLogic.SaveResult.FULL, full.result)
        assertEquals(300, full.state.saved.size)
        assertFalse(full.state.contains(r2, "\$new"))

        val fewer = SavedMessagesLogic.remove(state, "!${"r".repeat(18)}:matrix.example.org", "\$${"3".padStart(43, 'x')}", now + 2)
        val afterRemove = SavedMessagesLogic.save(fewer, r2, "\$new", now + 3)
        assertEquals(SavedMessagesLogic.SaveResult.SAVED, afterRemove.result)
        assertTrue(afterRemove.state.contains(r2, "\$new"))

        val removed = (0 until SavedMessagesLogic.REMOVED_LIMIT).map { i ->
            mapOf("room_id" to r1, "event_id" to "\$gone$i", "removed_ts" to now - i)
        }
        val maxPayload = SavedMessagesLogic.merge(now, state.json(), mapOf("removed" to removed))
        val bytes = Json.encode(maxPayload.json()).toByteArray(Charsets.UTF_8).size
        assertTrue("Expected < 65536 bytes, was $bytes", bytes < 65536)
    }

    @Test fun mergeOfConcurrentChangesAndClockSkew() {
        val base = SavedMessagesLogic.save(SavedMessagesState(), r1, "\$a", now).state
        val phone = SavedMessagesLogic.save(base, r1, "\$phone", now + 5).state
        val desktop = SavedMessagesLogic.save(base, r2, "\$desktop", now + 6).state
        val merged = SavedMessagesLogic.merge(now + 7, phone.json(), desktop.json())
        assertEquals(listOf("\$desktop", "\$phone", "\$a"), merged.saved.map { it.eventId })
        assertEquals(merged, SavedMessagesLogic.merge(now + 7, desktop.json(), phone.json()))
        assertEquals(merged, SavedMessagesLogic.merge(now + 7, merged.json(), merged.json()))

        // Removal on one device survives a concurrent save from a device with the old list.
        val removedOnPhone = SavedMessagesLogic.remove(merged, r1, "\$a", now + 10)
        val savedOnDesktop = SavedMessagesLogic.save(merged, r2, "\$c", now + 11).state
        val reconciled = SavedMessagesLogic.merge(now + 12, savedOnDesktop.json(), removedOnPhone.json())
        assertFalse(reconciled.contains(r1, "\$a"))
        assertTrue(reconciled.contains(r2, "\$c"))
        assertEquals(1, reconciled.removed.size)

        // Re-saving with a slower clock still beats the removal marker and clears it.
        val fastRemoved = SavedMessagesLogic.remove(base, r1, "\$a", now + 60_000)
        val resaved = SavedMessagesLogic.save(fastRemoved, r1, "\$a", now + 5)
        assertEquals(SavedMessagesLogic.SaveResult.SAVED, resaved.result)
        assertTrue(resaved.state.contains(r1, "\$a"))
        assertEquals(now + 60_001, resaved.state.saved.single().savedTs)
        assertTrue(resaved.state.removed.isEmpty())

        // Removing again with a slow clock still beats saved_ts.
        val removedAgain = SavedMessagesLogic.remove(resaved.state, r1, "\$a", now + 6)
        assertFalse(removedAgain.contains(r1, "\$a"))
        assertEquals(now + 60_002, removedAgain.removed.single().removedTs)
    }

    @Test fun mergeOverLimitKeepsNewestAndRemovalMarkersExpireAndCap() {
        val a = (0 until 200).map { i -> mapOf("room_id" to r1, "event_id" to "\$a$i", "saved_ts" to now - 2L * i) }
        val b = (0 until 200).map { i -> mapOf("room_id" to r2, "event_id" to "\$b$i", "saved_ts" to now - 2L * i - 1L) }
        val merged = SavedMessagesLogic.merge(now, mapOf("saved" to a), mapOf("saved" to b))
        assertEquals(300, merged.saved.size)
        assertEquals("\$a0", merged.saved.first().eventId)
        assertEquals(now - 299, merged.saved.last().savedTs)

        val removed = SavedMessagesLogic.remove(SavedMessagesLogic.save(SavedMessagesState(), r1, "\$a", now).state, r1, "\$a", now + 1)
        assertEquals(1, SavedMessagesLogic.parse(removed.json(), now + 29 * day).removed.size)
        assertEquals(0, SavedMessagesLogic.parse(removed.json(), now + 31 * day).removed.size)

        val manyRemoved = (0 until 150).map { i -> mapOf("room_id" to r1, "event_id" to "\$r$i", "removed_ts" to now - i) }
        val capped = SavedMessagesLogic.parse(mapOf("removed" to manyRemoved), now)
        assertEquals(SavedMessagesLogic.REMOVED_LIMIT, capped.removed.size)
        assertEquals("\$r0", capped.removed.first().eventId)
    }

    @Test fun defensiveParsingHandlesBrokenPayloads() {
        assertEquals(SavedMessagesState(), SavedMessagesLogic.parse(null, now))
        assertEquals(SavedMessagesState(), SavedMessagesLogic.parse("not-a-map", now))
        assertEquals(SavedMessagesState(), SavedMessagesLogic.parse(listOf(1, 2, 3), now))
        assertEquals(SavedMessagesState(), SavedMessagesLogic.parseJson("{broken json", now))
        assertEquals(SavedMessagesState(), SavedMessagesLogic.parse(mapOf("saved" to mapOf("a" to 1), "removed" to 42), now))

        val tooLongRoom = "!" + "a".repeat(255)
        val tooLongEvent = "$" + "b".repeat(255)
        val broken = mapOf(
            "saved" to listOf(
                mapOf("room_id" to r1, "event_id" to "\$nan", "saved_ts" to Double.NaN),
                mapOf("room_id" to r1, "event_id" to "\$inf", "saved_ts" to Double.POSITIVE_INFINITY),
                mapOf("room_id" to r1, "event_id" to "\$frac", "saved_ts" to 123.5),
                mapOf("room_id" to r1, "event_id" to "\$neg", "saved_ts" to -5L),
                mapOf("room_id" to tooLongRoom, "event_id" to "\$ok", "saved_ts" to now),
                mapOf("room_id" to r1, "event_id" to tooLongEvent, "saved_ts" to now),
                mapOf("room_id" to r1, "event_id" to "\$valid", "saved_ts" to now.toDouble()),
            ),
            "removed" to listOf(
                mapOf("room_id" to r1, "event_id" to "\$bad", "removed_ts" to Double.NaN),
            ),
        )
        val parsed = SavedMessagesLogic.parse(broken, now)
        assertEquals(listOf(SavedMessage(r1, "\$valid", now)), parsed.saved)
        assertTrue(parsed.removed.isEmpty())
    }

    @Test fun needsRewriteDetectsCrossedWrites() {
        val ours = SavedMessagesLogic.save(SavedMessagesState(), r1, "\$a", now).state
        assertFalse(SavedMessagesLogic.needsRewrite(ours.json(), ours, now + 1))

        val theirs = SavedMessagesLogic.save(SavedMessagesState(), r2, "\$b", now + 1).state
        assertTrue(SavedMessagesLogic.needsRewrite(theirs.json(), ours, now + 2))

        val both = SavedMessagesLogic.merge(now + 2, ours.json(), theirs.json())
        assertFalse(SavedMessagesLogic.needsRewrite(both.json(), ours, now + 3))
        assertFalse(SavedMessagesLogic.needsRewrite(null, SavedMessagesState(), now))
        assertTrue(SavedMessagesLogic.needsRewrite(null, ours, now))
    }

    @Test fun storeRefreshesSavesRemovesAndReconcilesCrossedWrites() = runTest {
        var clock = now
        var serverData: Map<String, Any?>? = null
        var crossedWriteOnce: Map<String, Any?>? = null
        val writes = mutableListOf<Map<String, Any?>>()

        val transport = object : SavedMessagesTransport {
            override suspend fun readCached(): Map<String, Any?>? = null
            override suspend fun fetchRemote(): Map<String, Any?>? = serverData
            override suspend fun writeRemote(content: Map<String, Any?>) {
                writes += content
                // Simulate another device overwriting the server right after our first write.
                serverData = crossedWriteOnce?.also { crossedWriteOnce = null } ?: content
            }
        }
        val store = SavedMessagesStore(transport) { clock++ }

        store.refresh()
        assertTrue(store.loaded)
        assertTrue(store.state.saved.isEmpty())
        assertNull(store.error)

        // Another device writes $other right after our write of $mine -> reconcile rewrites both.
        crossedWriteOnce = SavedMessagesLogic.save(SavedMessagesState(), r2, "\$other", clock + 1).state.json()
        val res = store.save(r1, "\$mine")
        assertEquals(SavedMessagesLogic.SaveResult.SAVED, res)
        assertEquals(2, writes.size)
        assertTrue(store.state.contains(r1, "\$mine"))
        assertTrue(store.state.contains(r2, "\$other"))
        assertTrue(SavedMessagesLogic.parse(serverData, clock).contains(r1, "\$mine"))
        assertTrue(SavedMessagesLogic.parse(serverData, clock).contains(r2, "\$other"))

        // Toggle removes an already-saved item.
        store.toggle(r1, "\$mine")
        assertFalse(store.state.contains(r1, "\$mine"))
        assertTrue(store.state.contains(r2, "\$other"))
        assertEquals(1, store.state.removed.size)
    }

    @Test fun storeReportsLimitAndPreservesStateOnNetworkFailure() = runTest {
        val fullSaved = (0 until SavedMessagesLogic.SAVED_MESSAGES_LIMIT).map { i ->
            mapOf("room_id" to r1, "event_id" to "\$e$i", "saved_ts" to now - i)
        }
        var serverData: Map<String, Any?>? = mapOf("version" to 1, "saved" to fullSaved, "removed" to emptyList<Any?>())
        var shouldFail = false
        var writeCount = 0
        val transport = object : SavedMessagesTransport {
            override suspend fun readCached(): Map<String, Any?>? = null
            override suspend fun fetchRemote(): Map<String, Any?>? {
                if (shouldFail) throw IllegalStateException("offline")
                return serverData
            }
            override suspend fun writeRemote(content: Map<String, Any?>) {
                writeCount++
                serverData = content
            }
        }
        val store = SavedMessagesStore(transport) { now }

        val res = store.save(r2, "\$overflow")
        assertEquals(SavedMessagesLogic.SaveResult.FULL, res)
        assertTrue(store.limitReached)
        assertEquals(0, writeCount)
        assertEquals(300, store.state.saved.size)

        shouldFail = true
        store.remove(r1, "\$e0")
        assertNotNull(store.error)
        assertEquals(0, writeCount)
        assertEquals(300, store.state.saved.size)
    }
}
