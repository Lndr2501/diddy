package app.diddy.app

import android.app.LocaleManager
import android.content.Context
import android.content.res.Resources
import android.os.Build
import androidx.appcompat.app.AppCompatDelegate
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.os.LocaleListCompat

/** Supported in-app language choices on Android. */
enum class AppLanguage(val raw: String, val languageTag: String?) {
    SYSTEM("system", null),
    GERMAN("de", "de"),
    ENGLISH("en", "en"),
}

/** Pure locale resolution and persistence rules, tested without Android. */
object AppLanguageLogic {
    const val PREF_KEY = "app.language"
    const val API_LOCALE_MANAGER = 33

    /** Extracts the lowercased primary language subtag (e.g. "de-AT" or "de_DE" -> "de"). */
    fun primarySubtag(tag: String?): String? {
        val cleaned = tag?.trim()?.lowercase()?.ifEmpty { null } ?: return null
        val primary = cleaned.substringBefore('-').substringBefore('_')
        return primary.ifEmpty { null }
    }

    /** Parses a stored preference value ("system", "de", "en", or a BCP-47 tag). */
    fun fromStored(raw: String?): AppLanguage = when (primarySubtag(raw)) {
        "de" -> AppLanguage.GERMAN
        "en" -> AppLanguage.ENGLISH
        else -> AppLanguage.SYSTEM
    }

    /** Parses a comma-separated LocaleList tag string (e.g. "de-DE,en-US" or ""). */
    fun fromLanguageTags(tags: String?): AppLanguage {
        val raw = tags?.trim().orEmpty()
        if (raw.isEmpty()) return AppLanguage.SYSTEM
        for (part in raw.split(',')) {
            when (primarySubtag(part)) {
                "de" -> return AppLanguage.GERMAN
                "en" -> return AppLanguage.ENGLISH
            }
        }
        return AppLanguage.SYSTEM
    }

    /** The LocaleList tag string to pass to AppCompatDelegate.setApplicationLocales. */
    fun toLanguageTags(language: AppLanguage): String = language.languageTag.orEmpty()

    /**
     * Resolves which concrete app language (German or English) is active given the user's
     * preference and the device's ordered system locales. Falls back to English (values/strings.xml).
     */
    fun resolveEffective(preference: AppLanguage, systemLanguageTags: List<String>): AppLanguage {
        if (preference != AppLanguage.SYSTEM) return preference
        for (tag in systemLanguageTags) {
            when (primarySubtag(tag)) {
                "de" -> return AppLanguage.GERMAN
                "en" -> return AppLanguage.ENGLISH
            }
        }
        return AppLanguage.ENGLISH
    }

    /**
     * Reconciles the stored preference with Android's LocaleManager state.
     * On API 33+, the OS per-app language setting (LocaleManager) is authoritative so changes made
     * in Android's system settings are respected. On older APIs, the app's persisted preference wins.
     */
    fun resolveInitial(apiLevel: Int, storedPref: String?, platformLanguageTags: String?): AppLanguage {
        if (apiLevel >= API_LOCALE_MANAGER && platformLanguageTags != null) {
            return fromLanguageTags(platformLanguageTags)
        }
        return fromStored(storedPref)
    }

    /**
     * Whether startup needs to apply the resolved language to AppCompatDelegate.
     * On API 33+, LocaleManager already owns and applies the per-app locale.
     * On older APIs, we apply it when it differs from the currently requested AppCompat locales.
     */
    fun shouldApplyOnStartup(apiLevel: Int, desired: AppLanguage, currentAppliedTags: String?): Boolean {
        if (apiLevel >= API_LOCALE_MANAGER) return false
        return toLanguageTags(desired) != toLanguageTags(fromLanguageTags(currentAppliedTags))
    }
}

/** Persistence and platform bridge for per-app language selection, testable without Android. */
class AppLanguageController(
    private val apiLevel: Int,
    private val readStored: () -> String?,
    private val writeStored: (String) -> Unit,
    private val readPlatformTags: () -> String?,
    private val readAppliedTags: () -> String?,
    private val applyTags: (String) -> Unit,
) {
    fun init(): AppLanguage {
        val desired = AppLanguageLogic.resolveInitial(apiLevel, readStored(), readPlatformTags())
        if (apiLevel >= AppLanguageLogic.API_LOCALE_MANAGER && readStored() != desired.raw) {
            writeStored(desired.raw)
        }
        if (AppLanguageLogic.shouldApplyOnStartup(apiLevel, desired, readAppliedTags())) {
            applyTags(AppLanguageLogic.toLanguageTags(desired))
        }
        return desired
    }

    fun select(language: AppLanguage): AppLanguage {
        writeStored(language.raw)
        val desiredTags = AppLanguageLogic.toLanguageTags(language)
        val activeTags = if (apiLevel >= AppLanguageLogic.API_LOCALE_MANAGER) {
            readPlatformTags() ?: readAppliedTags()
        } else {
            readAppliedTags()
        }
        val currentTags = AppLanguageLogic.toLanguageTags(AppLanguageLogic.fromLanguageTags(activeTags))
        if (desiredTags != currentTags) {
            applyTags(desiredTags)
        }
        return language
    }

    fun syncFromPlatform(): AppLanguage {
        val resolved = AppLanguageLogic.resolveInitial(apiLevel, readStored(), readPlatformTags())
        if (apiLevel >= AppLanguageLogic.API_LOCALE_MANAGER && readStored() != resolved.raw) {
            writeStored(resolved.raw)
        }
        return resolved
    }
}

/** App-wide in-app language state, backed by Prefs on API < 33 and LocaleManager on API 33+. */
object AppLanguageStore {
    var current by mutableStateOf(AppLanguage.SYSTEM)
        private set

    private var appContext: Context? = null

    fun init(context: Context) {
        val app = context.applicationContext ?: context
        appContext = app
        current = controller(app).init()
    }

    fun syncFromSystem(context: Context) {
        val app = context.applicationContext ?: context
        appContext = app
        current = controller(app).syncFromPlatform()
    }

    fun select(language: AppLanguage) {
        val context = appContext
        current = if (context != null) {
            controller(context).select(language)
        } else {
            Prefs.setString(AppLanguageLogic.PREF_KEY, language.raw)
            applyLanguageTags(AppLanguageLogic.toLanguageTags(language))
            language
        }
    }

    /** Device system locales (independent of the per-app override). */
    fun systemLanguageTags(): List<String> {
        val locales = Resources.getSystem().configuration.locales
        return List(locales.size()) { index -> locales.get(index).toLanguageTag() }
    }

    fun effectiveSystemLanguage(): AppLanguage =
        AppLanguageLogic.resolveEffective(AppLanguage.SYSTEM, systemLanguageTags())

    private fun controller(context: Context) = AppLanguageController(
        apiLevel = Build.VERSION.SDK_INT,
        readStored = { Prefs.string(AppLanguageLogic.PREF_KEY) },
        writeStored = { Prefs.setString(AppLanguageLogic.PREF_KEY, it) },
        readPlatformTags = { platformLanguageTags(context) },
        readAppliedTags = { AppCompatDelegate.getApplicationLocales().toLanguageTags() },
        applyTags = ::applyLanguageTags,
    )

    private fun platformLanguageTags(context: Context): String? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return null
        val manager = context.getSystemService(LocaleManager::class.java) ?: return null
        return manager.applicationLocales.toLanguageTags()
    }

    private fun applyLanguageTags(tags: String) {
        val locales = if (tags.isEmpty()) LocaleListCompat.getEmptyLocaleList() else LocaleListCompat.forLanguageTags(tags)
        AppCompatDelegate.setApplicationLocales(locales)
    }
}
