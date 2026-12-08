package app.diddy.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

class AppLanguageTest {
    @Test fun parsesPrimarySubtagsAndStoredPreferences() {
        assertEquals("de", AppLanguageLogic.primarySubtag("de"))
        assertEquals("de", AppLanguageLogic.primarySubtag(" de-AT "))
        assertEquals("de", AppLanguageLogic.primarySubtag("DE_de"))
        assertEquals("en", AppLanguageLogic.primarySubtag("en-GB"))
        assertNull(AppLanguageLogic.primarySubtag(""))
        assertNull(AppLanguageLogic.primarySubtag("   "))
        assertNull(AppLanguageLogic.primarySubtag(null))

        assertEquals(AppLanguage.SYSTEM, AppLanguageLogic.fromStored(null))
        assertEquals(AppLanguage.SYSTEM, AppLanguageLogic.fromStored(""))
        assertEquals(AppLanguage.SYSTEM, AppLanguageLogic.fromStored("system"))
        assertEquals(AppLanguage.SYSTEM, AppLanguageLogic.fromStored("fr"))
        assertEquals(AppLanguage.GERMAN, AppLanguageLogic.fromStored("de"))
        assertEquals(AppLanguage.GERMAN, AppLanguageLogic.fromStored("de-DE"))
        assertEquals(AppLanguage.ENGLISH, AppLanguageLogic.fromStored("en"))
        assertEquals(AppLanguage.ENGLISH, AppLanguageLogic.fromStored("en_US"))
    }

    @Test fun parsesAndFormatsLocaleListTags() {
        assertEquals(AppLanguage.SYSTEM, AppLanguageLogic.fromLanguageTags(null))
        assertEquals(AppLanguage.SYSTEM, AppLanguageLogic.fromLanguageTags(""))
        assertEquals(AppLanguage.SYSTEM, AppLanguageLogic.fromLanguageTags("fr-FR,ja-JP"))
        assertEquals(AppLanguage.GERMAN, AppLanguageLogic.fromLanguageTags("de"))
        assertEquals(AppLanguage.GERMAN, AppLanguageLogic.fromLanguageTags("fr-FR,de-AT,en-US"))
        assertEquals(AppLanguage.ENGLISH, AppLanguageLogic.fromLanguageTags("en-US,de-DE"))

        assertEquals("", AppLanguageLogic.toLanguageTags(AppLanguage.SYSTEM))
        assertEquals("de", AppLanguageLogic.toLanguageTags(AppLanguage.GERMAN))
        assertEquals("en", AppLanguageLogic.toLanguageTags(AppLanguage.ENGLISH))
    }

    @Test fun resolvesEffectiveLanguageFromPreferenceOrSystemLocales() {
        assertEquals(AppLanguage.GERMAN, AppLanguageLogic.resolveEffective(AppLanguage.GERMAN, listOf("en-US")))
        assertEquals(AppLanguage.ENGLISH, AppLanguageLogic.resolveEffective(AppLanguage.ENGLISH, listOf("de-DE")))

        assertEquals(AppLanguage.GERMAN, AppLanguageLogic.resolveEffective(AppLanguage.SYSTEM, listOf("de-DE", "en-US")))
        assertEquals(AppLanguage.GERMAN, AppLanguageLogic.resolveEffective(AppLanguage.SYSTEM, listOf("fr-FR", "de-CH")))
        assertEquals(AppLanguage.ENGLISH, AppLanguageLogic.resolveEffective(AppLanguage.SYSTEM, listOf("en-GB", "de-DE")))
        assertEquals(AppLanguage.ENGLISH, AppLanguageLogic.resolveEffective(AppLanguage.SYSTEM, listOf("fr-FR", "es-ES")))
        assertEquals(AppLanguage.ENGLISH, AppLanguageLogic.resolveEffective(AppLanguage.SYSTEM, emptyList()))
    }

    @Test fun persistsAndRestoresChoiceAcrossRestartsOnPreApi33() {
        var stored: String? = null
        var applied = ""
        val appliedCalls = mutableListOf<String>()

        fun makeController() = AppLanguageController(
            apiLevel = 26,
            readStored = { stored },
            writeStored = { stored = it },
            readPlatformTags = { null },
            readAppliedTags = { applied },
            applyTags = { tags ->
                applied = tags
                appliedCalls += tags
            },
        )

        // Fresh launch defaults to System without touching AppCompatDelegate.
        assertEquals(AppLanguage.SYSTEM, makeController().init())
        assertTrue(appliedCalls.isEmpty())

        // User picks German: saved and applied immediately.
        assertEquals(AppLanguage.GERMAN, makeController().select(AppLanguage.GERMAN))
        assertEquals("de", stored)
        assertEquals(listOf("de"), appliedCalls)

        // Selecting German again is a no-op.
        assertEquals(AppLanguage.GERMAN, makeController().select(AppLanguage.GERMAN))
        assertEquals(listOf("de"), appliedCalls)

        // Simulate app restart (in-memory applied locale resets to empty, Prefs survives).
        applied = ""
        appliedCalls.clear()
        assertEquals(AppLanguage.GERMAN, makeController().init())
        assertEquals("de", applied)
        assertEquals(listOf("de"), appliedCalls)

        // Switching back to System clears the per-app locale and survives restart.
        appliedCalls.clear()
        assertEquals(AppLanguage.SYSTEM, makeController().select(AppLanguage.SYSTEM))
        assertEquals("system", stored)
        assertEquals("", applied)
        assertEquals(listOf(""), appliedCalls)

        applied = ""
        appliedCalls.clear()
        assertEquals(AppLanguage.SYSTEM, makeController().init())
        assertTrue(appliedCalls.isEmpty())
    }

    @Test fun respectsPlatformLocaleManagerOnApi33AndAbove() {
        var stored: String? = "de"
        var platformTags = "en-US"
        val appliedCalls = mutableListOf<String>()

        val controller = AppLanguageController(
            apiLevel = 33,
            readStored = { stored },
            writeStored = { stored = it },
            readPlatformTags = { platformTags },
            readAppliedTags = { platformTags },
            applyTags = { tags ->
                platformTags = tags
                appliedCalls += tags
            },
        )

        // OS system settings changed the app to English: init reflects OS state without re-applying.
        assertEquals(AppLanguage.ENGLISH, controller.init())
        assertEquals("en", stored)
        assertTrue(appliedCalls.isEmpty())

        // User picks German in-app: updates LocaleManager via AppCompatDelegate.
        assertEquals(AppLanguage.GERMAN, controller.select(AppLanguage.GERMAN))
        assertEquals("de", stored)
        assertEquals("de", platformTags)
        assertEquals(listOf("de"), appliedCalls)

        // User resets to System in Android's own app settings: sync picks it up on resume.
        platformTags = ""
        assertEquals(AppLanguage.SYSTEM, controller.syncFromPlatform())
        assertEquals("system", stored)
    }

    @Test fun startupApplyGuardOnlyRunsBelowApi33WhenDifferent() {
        assertFalse(AppLanguageLogic.shouldApplyOnStartup(33, AppLanguage.GERMAN, ""))
        assertFalse(AppLanguageLogic.shouldApplyOnStartup(35, AppLanguage.ENGLISH, ""))
        assertFalse(AppLanguageLogic.shouldApplyOnStartup(26, AppLanguage.SYSTEM, ""))
        assertTrue(AppLanguageLogic.shouldApplyOnStartup(26, AppLanguage.GERMAN, ""))
        assertFalse(AppLanguageLogic.shouldApplyOnStartup(26, AppLanguage.GERMAN, "de"))
        assertTrue(AppLanguageLogic.shouldApplyOnStartup(32, AppLanguage.ENGLISH, "de"))
    }

    @Test fun englishAndGermanStringResourcesStayInSync() {
        val enFile = File("src/main/res/values/strings.xml")
        val deFile = File("src/main/res/values-de/strings.xml")
        val configFile = File("src/main/res/xml/locales_config.xml")
        assumeTrue("Android res directory not present at test working directory", enFile.exists() && deFile.exists() && configFile.exists())

        val en = parseStrings(enFile)
        val de = parseStrings(deFile)
        val translatableEn = en.filterValues { it.translatable }

        val missingInDe = translatableEn.keys - de.keys
        val extraInDe = de.keys - translatableEn.keys
        assertEquals("Missing German translations: $missingInDe", emptySet<String>(), missingInDe)
        assertEquals("Extra or non-translatable German strings: $extraInDe", emptySet<String>(), extraInDe)

        val placeholderRegex = Regex("""%\d+\$[sd]""")
        for ((key, entry) in translatableEn) {
            val enPlaceholders = placeholderRegex.findAll(entry.value).map { it.value }.toSet()
            val dePlaceholders = placeholderRegex.findAll(de.getValue(key).value).map { it.value }.toSet()
            assertEquals("Format placeholders mismatch for $key", enPlaceholders, dePlaceholders)
        }

        val configText = configFile.readText()
        assertTrue(configText.contains("""android:name="en""""))
        assertTrue(configText.contains("""android:name="de""""))
    }

    private data class StringEntry(val value: String, val translatable: Boolean)

    private fun parseStrings(file: File): Map<String, StringEntry> {
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = doc.getElementsByTagName("string")
        val result = linkedMapOf<String, StringEntry>()
        for (i in 0 until nodes.length) {
            val el = nodes.item(i)
            val attrs = el.attributes
            val name = attrs.getNamedItem("name").nodeValue
            val translatable = attrs.getNamedItem("translatable")?.nodeValue != "false"
            result[name] = StringEntry(el.textContent, translatable)
        }
        return result
    }
}
