package app.diddy.ui.settings

import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.diddy.BuildConfig
import app.diddy.R
import app.diddy.app.AppLanguage
import app.diddy.app.AppLanguageStore
import app.diddy.app.AppearanceLogic
import app.diddy.app.ChatSettings
import app.diddy.app.CustomSounds
import app.diddy.app.CustomThemeConfig
import app.diddy.app.DateFormatRules
import app.diddy.app.DiagLog
import app.diddy.app.Sound
import app.diddy.app.Sounds
import app.diddy.matrix.AccountDevice
import app.diddy.matrix.DeviceSignOutResult
import app.diddy.matrix.KeyBackupInfo
import app.diddy.matrix.MatrixAccount
import app.diddy.matrix.NotificationLevel
import app.diddy.matrix.PushRuleLogic
import app.diddy.matrix.UiaChallenge
import app.diddy.matrix.VerificationCenter
import app.diddy.matrix.accessTokenForDeveloper
import app.diddy.matrix.accountDevices
import app.diddy.matrix.accountManagementUrl
import app.diddy.matrix.addNotificationKeyword
import app.diddy.matrix.changeRecoveryKey
import app.diddy.matrix.deletePushRule
import app.diddy.matrix.emailAddresses
import app.diddy.matrix.emailNotificationState
import app.diddy.matrix.enableKeyBackup
import app.diddy.matrix.enableRecovery
import app.diddy.matrix.keyBackupInfo
import app.diddy.matrix.pushRules
import app.diddy.matrix.renameDevice
import app.diddy.matrix.setEmailNotifications
import app.diddy.matrix.setPushRuleActions
import app.diddy.matrix.signOutDevices
import app.diddy.push.PushSettings
import app.diddy.ui.InputField
import app.diddy.ui.Navigator
import app.diddy.ui.Sheet
import app.diddy.ui.chat.shareFile
import app.diddy.ui.home.copyToClipboard
import app.diddy.ui.sheets.FormButton
import app.diddy.ui.sheets.FormChoice
import app.diddy.ui.sheets.FormDivider
import app.diddy.ui.sheets.FormField
import app.diddy.ui.sheets.FormSection
import app.diddy.ui.sheets.FormToggle
import app.diddy.ui.theme.DiddyTheme
import app.diddy.ui.theme.Theme
import app.diddy.ui.theme.ThemeStore
import app.diddy.util.friendlyMessage
import kotlinx.coroutines.launch
import org.matrix.rustcomponents.sdk.VerificationState
import java.text.DateFormat
import java.util.Date

@Composable
private fun Page(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(vertical = 8.dp)) { content() }
}

@Composable
private fun Value(title: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp)) {
        Text(title, color = Theme.text, modifier = Modifier.weight(1f))
        Text(value, color = Theme.muted)
    }
}

// MARK: - Language

@Composable
fun languageEndonym(language: AppLanguage): String = when (language) {
    AppLanguage.GERMAN -> stringResource(R.string.language_name_de)
    AppLanguage.ENGLISH, AppLanguage.SYSTEM -> stringResource(R.string.language_name_en)
}

@Composable
fun languageLabel(language: AppLanguage): String = when (language) {
    AppLanguage.SYSTEM -> stringResource(R.string.settings_language_system)
    AppLanguage.GERMAN -> stringResource(R.string.language_name_de)
    AppLanguage.ENGLISH -> stringResource(R.string.language_name_en)
}

@Composable
fun LanguageSettingsPage() {
    val selected = AppLanguageStore.current
    val systemEffective = remember { AppLanguageStore.effectiveSystemLanguage() }
    Page {
        FormSection(footer = stringResource(R.string.settings_language_description)) {
            FormChoice(
                title = stringResource(R.string.settings_language_system),
                selected = selected == AppLanguage.SYSTEM,
                detail = stringResource(R.string.settings_language_system_detail, languageEndonym(systemEffective)),
            ) { AppLanguageStore.select(AppLanguage.SYSTEM) }
            FormDivider()
            FormChoice(
                title = stringResource(R.string.language_name_de),
                selected = selected == AppLanguage.GERMAN,
            ) { AppLanguageStore.select(AppLanguage.GERMAN) }
            FormDivider()
            FormChoice(
                title = stringResource(R.string.language_name_en),
                selected = selected == AppLanguage.ENGLISH,
            ) { AppLanguageStore.select(AppLanguage.ENGLISH) }
        }
    }
}

// MARK: - Appearance

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AppearancePage(open: (SettingsPage) -> Unit) {
    val themes = DiddyTheme.all + DiddyTheme.custom(ThemeStore.custom)
    Page {
        FormSection(stringResource(R.string.settings_appearance_theme)) {
            FormToggle(
                stringResource(R.string.settings_appearance_match_system),
                ThemeStore.useSystem,
                stringResource(R.string.settings_appearance_match_system_detail),
            ) { ThemeStore.changeUseSystem(it) }
        }
        @Composable
        fun grid(title: String, selected: String, onPick: (DiddyTheme) -> Unit) {
            FormSection(title) {
                FlowRow(Modifier.padding(10.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    themes.forEach { theme -> ThemeTile(theme, theme.id == selected) { onPick(theme) } }
                }
            }
        }
        if (ThemeStore.useSystem) {
            grid(stringResource(R.string.settings_appearance_light), ThemeStore.lightId) { ThemeStore.setLight(it) }
            grid(stringResource(R.string.settings_appearance_dark), ThemeStore.darkId) { ThemeStore.setDark(it) }
        } else {
            grid(stringResource(R.string.settings_appearance_themes), ThemeStore.selectedId) { ThemeStore.select(it) }
        }
        FormSection { FormButton(stringResource(R.string.settings_appearance_custom_colors)) { open(SettingsPage.CUSTOM_THEME) } }
        FormSection(stringResource(R.string.settings_appearance_display), stringResource(R.string.settings_appearance_zoom_footer)) {
            Row(Modifier.padding(horizontal = 14.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(stringResource(R.string.settings_appearance_zoom), color = Theme.text, modifier = Modifier.weight(1f))
                Text("${ThemeStore.zoom}%", color = Theme.muted)
                TextButton(onClick = { ThemeStore.changeZoom(AppearanceLogic.DEFAULT_ZOOM) }, enabled = ThemeStore.zoom != AppearanceLogic.DEFAULT_ZOOM) {
                    Text(stringResource(R.string.common_reset))
                }
            }
            Slider(
                value = ThemeStore.zoom.toFloat(),
                onValueChange = { ThemeStore.changeZoom((it / 5).toInt() * 5) },
                valueRange = AppearanceLogic.zoomRange.first.toFloat()..AppearanceLogic.zoomRange.last.toFloat(),
                colors = SliderDefaults.colors(thumbColor = Theme.accent, activeTrackColor = Theme.accent),
                modifier = Modifier.padding(horizontal = 14.dp),
            )
        }
    }
}

@Composable
private fun ThemeTile(theme: DiddyTheme, selected: Boolean, onClick: () -> Unit) {
    Column(Modifier.width(96.dp).clickable(onClick = onClick), horizontalAlignment = Alignment.CenterHorizontally) {
        Box(
            Modifier.fillMaxWidth().height(64.dp).clip(RoundedCornerShape(12.dp)).background(theme.chat)
                .border(if (selected) 3.dp else 1.dp, if (selected) Theme.accent else Theme.input, RoundedCornerShape(12.dp)),
        ) {
            Row(Modifier.fillMaxSize()) {
                Box(Modifier.width(18.dp).fillMaxSize().background(theme.rail))
                Column(Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Box(Modifier.width(40.dp).height(6.dp).clip(CircleShape).background(theme.text.copy(alpha = 0.8f)))
                    Box(Modifier.width(28.dp).height(6.dp).clip(CircleShape).background(theme.muted))
                    Box(Modifier.width(22.dp).height(10.dp).clip(CircleShape).background(theme.accent))
                }
            }
        }
        Text(theme.name, color = if (selected) Theme.text else Theme.muted, fontSize = 12.sp, maxLines = 1, modifier = Modifier.padding(top = 4.dp))
    }
}

/** The three colours of the custom theme, as hex values (ios CustomThemeView). */
@Composable
fun CustomThemePage() {
    var draft by remember { mutableStateOf(ThemeStore.savedCustomConfig()) }
    Page {
        Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
            ThemeTile(DiddyTheme.custom(draft), ThemeStore.selectedId == AppearanceLogic.CUSTOM_THEME_ID) {}
        }
        FormSection(footer = stringResource(R.string.settings_custom_theme_footer)) {
            @Composable
            fun colorRow(title: String, value: String, change: (String) -> Unit) {
                Row(Modifier.padding(horizontal = 14.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    val parsed = AppearanceLogic.parseHex(value)
                    Box(Modifier.size(22.dp).clip(CircleShape).background(parsed?.let { Color(0xFF000000 or it) } ?: Color.Transparent).border(1.dp, Theme.faint, CircleShape))
                    Spacer(Modifier.width(12.dp))
                    Text(title, color = Theme.text, modifier = Modifier.weight(1f))
                    Box(Modifier.width(110.dp)) { InputField(value, change, "#RRGGBB") }
                }
            }
            colorRow(stringResource(R.string.settings_custom_theme_accent), draft.accent) { draft = draft.copy(accent = it) }
            FormDivider()
            colorRow(stringResource(R.string.settings_custom_theme_background), draft.background) { draft = draft.copy(background = it) }
            FormDivider()
            colorRow(stringResource(R.string.settings_custom_theme_text), draft.text) { draft = draft.copy(text = it) }
        }
        val valid = listOf(draft.accent, draft.background, draft.text).all { AppearanceLogic.parseHex(it) != null }
        FormSection {
            FormButton(stringResource(R.string.settings_custom_theme_save), enabled = valid && draft != ThemeStore.custom) {
                ThemeStore.changeCustom(CustomThemeConfig.decode(draft.encoded()))
            }
            FormDivider()
            FormButton(stringResource(R.string.settings_custom_theme_reset), enabled = draft != CustomThemeConfig.defaults) { draft = CustomThemeConfig.defaults }
        }
    }
}

// MARK: - Chat

@Composable
fun ChatSettingsPage() {
    val (showMembership, setShowMembership) = rememberBoolPref(ChatSettings.SHOW_MEMBERSHIP_KEY, true)
    val (autoLoad, setAutoLoad) = rememberBoolPref(ChatSettings.AUTO_LOAD_MEDIA_KEY, true)
    val (previews, setPreviews) = rememberBoolPref(ChatSettings.URL_PREVIEWS_KEY, true)
    val (encryptedPreviews, setEncryptedPreviews) = rememberBoolPref(ChatSettings.ENCRYPTED_URL_PREVIEWS_KEY, true)
    val (timeFormat, setTimeFormat) = rememberStringPref(ChatSettings.TIME_FORMAT_KEY, ChatSettings.TimeFormat.SYSTEM.raw)
    val (dateFormat, setDateFormat) = rememberStringPref(ChatSettings.DATE_FORMAT_KEY, DateFormatRules.DEFAULT_FORMAT)
    var customDate by remember { mutableStateOf(dateFormat !in DateFormatRules.presets) }
    val (enterNewline, setEnterNewline) = rememberBoolPref(ChatSettings.ENTER_FOR_NEWLINE_KEY, false)
    val (markdown, setMarkdown) = rememberBoolPref(ChatSettings.MARKDOWN_KEY, true)
    val (toolbar, setToolbar) = rememberBoolPref(ChatSettings.EDITOR_TOOLBAR_KEY, false)
    val (share, setShare) = rememberBoolPref(ChatSettings.SHARE_ACTIVITY_KEY, true)
    val (nameplates, setNameplates) = rememberBoolPref(DecorationPrefs.NAMEPLATES_KEY, true)
    Page {
        FormSection(stringResource(R.string.settings_chat_timeline)) {
            FormToggle(stringResource(R.string.settings_chat_hide_membership), !showMembership) { setShowMembership(!it) }
        }
        FormSection(stringResource(R.string.settings_chat_media_previews)) {
            FormToggle(stringResource(R.string.settings_chat_disable_auto_load), !autoLoad) { setAutoLoad(!it) }
            FormDivider()
            FormToggle(stringResource(R.string.settings_chat_url_preview), previews, onChange = setPreviews)
            FormDivider()
            FormToggle(stringResource(R.string.settings_chat_url_preview_encrypted), encryptedPreviews, onChange = setEncryptedPreviews)
        }
        FormSection(stringResource(R.string.settings_chat_time_format)) {
            ChatSettings.TimeFormat.entries.forEachIndexed { index, format ->
                if (index > 0) FormDivider()
                val title = when (format) {
                    ChatSettings.TimeFormat.SYSTEM -> stringResource(R.string.settings_chat_time_system)
                    ChatSettings.TimeFormat.TWELVE -> stringResource(R.string.settings_chat_time_12h)
                    ChatSettings.TimeFormat.TWENTY_FOUR -> stringResource(R.string.settings_chat_time_24h)
                }
                FormChoice(title, timeFormat == format.raw) { setTimeFormat(format.raw) }
            }
        }
        val exampleText = stringResource(R.string.settings_chat_date_example, ChatSettings.chatTimestamp(Date()))
        val dateFooter = if (customDate) "$exampleText\n${stringResource(R.string.settings_chat_date_custom_hint)}" else exampleText
        FormSection(stringResource(R.string.settings_chat_date_format), dateFooter) {
            DateFormatRules.presets.forEach { preset ->
                FormChoice(DateFormatRules.string(Date(), preset), !customDate && dateFormat == preset) { customDate = false; setDateFormat(preset) }
                FormDivider()
            }
            FormChoice(stringResource(R.string.settings_chat_custom), customDate) { customDate = true }
            if (customDate) {
                FormDivider()
                FormField(dateFormat, { setDateFormat(it.take(DateFormatRules.MAX_LENGTH)) }, "D MMM YYYY")
            }
        }
        FormSection(stringResource(R.string.settings_chat_editor)) {
            FormToggle(
                stringResource(R.string.settings_chat_enter_newline),
                enterNewline,
                stringResource(R.string.settings_chat_enter_newline_detail),
                onChange = setEnterNewline,
            )
            FormDivider()
            FormToggle(stringResource(R.string.settings_chat_markdown), markdown, onChange = setMarkdown)
            FormDivider()
            FormToggle(stringResource(R.string.settings_chat_toolbar), toolbar, onChange = setToolbar)
            FormDivider()
            FormToggle(
                stringResource(R.string.settings_chat_hide_activity),
                !share,
                stringResource(R.string.settings_chat_hide_activity_detail),
            ) { setShare(!it) }
        }
        FormSection(stringResource(R.string.settings_chat_decorations), stringResource(R.string.settings_chat_decorations_footer)) {
            FormToggle(
                stringResource(R.string.settings_chat_nameplates),
                nameplates,
                stringResource(R.string.settings_chat_nameplates_detail),
                onChange = setNameplates,
            )
        }
    }
}

/** Switches for what other people add to their profile (ios AvatarPrefs). */
object DecorationPrefs {
    const val NAMEPLATES_KEY = "diddy.nameplates"
    val nameplates: Boolean get() = app.diddy.app.Prefs.bool(NAMEPLATES_KEY, true)
}

// MARK: - Notifications

@Composable
fun NotificationsPage(account: MatrixAccount, open: (SettingsPage) -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var rules by remember { mutableStateOf<Map<String, Any?>>(emptyMap()) }
    var loaded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf<Set<String>>(emptySet()) }
    var error by remember { mutableStateOf<String?>(null) }
    var keyword by remember { mutableStateOf("") }
    var email by remember { mutableStateOf<PushRuleLogic.EmailState?>(null) }
    var emailFailed by remember { mutableStateOf(false) }
    var reload by remember { mutableIntStateOf(0) }
    var pushOn by remember { mutableStateOf(PushSettings.enabled) }
    // Push works without the permission too, but Android then hides the notifications.
    val pushPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) { PushSettings.setEnabled(context, true); pushOn = true }
    }
    LaunchedEffect(reload) {
        try {
            rules = account.pushRules()
            loaded = true
            error = null
        } catch (e: Exception) {
            error = e.friendlyMessage
        }
        try { email = account.emailNotificationState() } catch (_: Exception) { emailFailed = true }
    }
    fun change(ruleId: String, kind: String, level: NotificationLevel, highlight: Boolean) {
        busy = busy + ruleId
        scope.launch {
            try {
                account.setPushRuleActions(kind, ruleId, PushRuleLogic.actions(level, highlight))
                rules = account.pushRules()
            } catch (e: Exception) {
                error = e.friendlyMessage
            }
            busy = busy - ruleId
        }
    }
    Page {
        val push = app.diddy.push.UnifiedPushing
        var distributors by remember { mutableStateOf(push.distributors()) }
        // Back from installing ntfy: look again.
        androidx.lifecycle.compose.LifecycleResumeEffect(Unit) {
            distributors = push.distributors()
            onPauseOrDispose {}
        }
        FormSection(
            stringResource(R.string.settings_notifications_push),
            when {
                distributors.isEmpty() -> stringResource(R.string.settings_notifications_push_none)
                push.enabled -> push.status ?: stringResource(
                    R.string.settings_notifications_push_active,
                    push.savedDistributor ?: stringResource(R.string.settings_notifications_push_app_fallback),
                )
                else -> stringResource(R.string.settings_notifications_push_available, distributors.joinToString())
            },
        ) {
            FormToggle(stringResource(R.string.settings_notifications_push_toggle), push.enabled, enabled = distributors.isNotEmpty()) { on ->
                if (on) {
                    if (android.os.Build.VERSION.SDK_INT >= 33 &&
                        context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
                    ) pushPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
                    push.enable(context) {}
                } else push.disable()
            }
            if (push.enabled && distributors.size > 1) {
                FormDivider()
                FormButton(stringResource(R.string.settings_notifications_push_choose)) { push.pick(context) }
            }
        }
        FormSection(
            stringResource(R.string.settings_notifications_this_device),
            stringResource(R.string.settings_notifications_this_device_footer),
        ) {
            FormToggle(stringResource(R.string.settings_notifications_background), pushOn) { on ->
                if (on && android.os.Build.VERSION.SDK_INT >= 33 &&
                    context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
                ) {
                    permission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
                } else {
                    PushSettings.setEnabled(context, on)
                    pushOn = on
                }
            }
            FormDivider()
            FormButton(stringResource(R.string.settings_sounds), color = Theme.text) { open(SettingsPage.SOUNDS) }
            FormDivider()
            FormButton(stringResource(R.string.settings_call_alerts), color = Theme.text) { open(SettingsPage.CALL_ALERTS) }
        }
        error?.let {
            FormSection {
                Text(it, color = Theme.danger, fontSize = 13.sp, modifier = Modifier.padding(14.dp))
                FormButton(stringResource(R.string.common_try_again)) { reload++ }
            }
        }
        if (!loaded && error == null) Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(color = Theme.accent) }
        @Composable
        fun levelRow(title: String, description: String?, spec: PushRuleLogic.Spec) {
            val (kind, level) = PushRuleLogic.resolve(spec, rules)
            LevelRow(title, description, level, spec.ruleId in busy || !loaded) { change(spec.ruleId, kind, it, spec.highlight) }
        }
        FormSection(stringResource(R.string.settings_notifications_all_messages), stringResource(R.string.settings_notifications_all_messages_footer)) {
            PushRuleLogic.allMessages.forEachIndexed { index, row ->
                if (index > 0) FormDivider()
                levelRow(row.title, null, row.spec)
            }
        }
        val localpart = MatrixAccount.localpart(account.userId)
        FormSection(stringResource(R.string.settings_notifications_mentions)) {
            PushRuleLogic.mentions.forEachIndexed { index, row ->
                if (index > 0) FormDivider()
                val description = when (row.spec.ruleId) {
                    PushRuleLogic.IS_USER_MENTION -> account.userId
                    PushRuleLogic.CONTAINS_DISPLAY_NAME -> account.displayName?.let { "\"$it\"" }
                    PushRuleLogic.CONTAINS_USER_NAME -> "\"$localpart\""
                    else -> null
                }
                levelRow(row.title, description, row.spec)
            }
        }
        FormSection(stringResource(R.string.settings_notifications_keywords), stringResource(R.string.settings_notifications_keywords_footer)) {
            Row(Modifier.padding(horizontal = 14.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { InputField(keyword, { keyword = it }, stringResource(R.string.settings_notifications_keyword_placeholder)) }
                TextButton(onClick = {
                    val word = keyword.trim()
                    if (word.isEmpty()) return@TextButton
                    scope.launch {
                        try {
                            account.addNotificationKeyword(word)
                            keyword = ""
                            rules = account.pushRules()
                        } catch (e: Exception) {
                            error = e.friendlyMessage
                        }
                    }
                }, enabled = keyword.isNotBlank()) { Text(stringResource(R.string.common_save)) }
            }
            PushRuleLogic.keywords(rules).forEach { rule ->
                FormDivider()
                LevelRow("\"${rule.pattern ?: rule.ruleId}\"", null, rule.level, rule.ruleId in busy) { change(rule.ruleId, "content", it, true) }
                TextButton(onClick = {
                    scope.launch {
                        try {
                            account.deletePushRule("content", rule.ruleId)
                            rules = account.pushRules()
                        } catch (e: Exception) {
                            error = e.friendlyMessage
                        }
                    }
                }, modifier = Modifier.padding(start = 6.dp)) { Text(stringResource(R.string.common_remove), color = Theme.danger, fontSize = 13.sp) }
            }
        }
        FormSection(stringResource(R.string.settings_notifications_email)) {
            val address = email?.email
            FormToggle(
                stringResource(R.string.settings_notifications_email_toggle),
                email?.enabled ?: false,
                when {
                    emailFailed -> stringResource(R.string.settings_notifications_email_failed)
                    email != null && address == null -> stringResource(R.string.settings_notifications_email_none)
                    address != null -> stringResource(R.string.settings_notifications_email_with_address, address)
                    else -> stringResource(R.string.settings_notifications_email_generic)
                },
                enabled = address != null,
            ) { on ->
                val before = email
                email = PushRuleLogic.EmailState(address, on)
                scope.launch {
                    try {
                        account.setEmailNotifications(address!!, on)
                        email = account.emailNotificationState()
                    } catch (_: Exception) {
                        email = before
                        error = context.getString(R.string.settings_notifications_update_failed)
                    }
                }
            }
        }
    }
}

/** Sound, Silent or Off for one push rule. */
@Composable
private fun LevelRow(title: String, description: String?, level: NotificationLevel, busy: Boolean, onChange: (NotificationLevel) -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(title, color = Theme.text)
                description?.let { Text(it, color = Theme.muted, fontSize = 12.sp) }
            }
            if (busy) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = Theme.accent)
        }
        Row(Modifier.padding(top = 8.dp).clip(RoundedCornerShape(8.dp)).background(Theme.input)) {
            NotificationLevel.entries.forEach { option ->
                val selected = option == level
                Text(
                    option.shortTitle, color = if (selected) Theme.onAccent else Theme.text, fontSize = 13.sp,
                    modifier = Modifier.weight(1f).clip(RoundedCornerShape(8.dp)).background(if (selected) Theme.accent else Color.Transparent)
                        .clickable(enabled = !busy && !selected) { onChange(option) }.padding(vertical = 7.dp),
                    textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                )
            }
        }
    }
}

// MARK: - Sounds

@Composable
fun SoundsPage() {
    val context = LocalContext.current
    var version by remember { mutableIntStateOf(0) }
    var target by remember { mutableStateOf<Sound?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        val sound = target ?: return@rememberLauncherForActivityResult
        if (uri == null) return@rememberLauncherForActivityResult
        try {
            val name = context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            } ?: "sound"
            CustomSounds.set(context, sound, uri, name)
            version++
            Sounds.preview(sound)
        } catch (e: Exception) {
            error = e.friendlyMessage
        }
    }
    DisposableEffect(Unit) { onDispose { Sounds.stopLoop() } }
    Page {
        Sound.groups.forEachIndexed { index, (title, sounds) ->
            FormSection(
                title,
                when {
                    Sound.RINGTONE in sounds -> stringResource(R.string.settings_sounds_ringtone_footer)
                    index == Sound.groups.lastIndex -> stringResource(R.string.settings_sounds_own_footer)
                    else -> null
                },
            ) {
                sounds.forEachIndexed { i, sound ->
                    if (i > 0) FormDivider()
                    key(version, sound) {
                        var on by remember { mutableStateOf(sound.isEnabled) }
                        FormToggle(sound.title, on, sound.detail) { sound.setEnabled(it); on = it }
                        Row(Modifier.padding(start = 6.dp)) {
                            TextButton(onClick = { Sounds.preview(sound) }) { Text(stringResource(R.string.settings_sounds_listen), fontSize = 13.sp) }
                            TextButton(onClick = { target = sound; picker.launch("audio/*") }) { Text(stringResource(R.string.settings_sounds_replace), fontSize = 13.sp) }
                            if (CustomSounds.name(sound) != null) TextButton(onClick = { CustomSounds.reset(sound); version++ }) {
                                Text(stringResource(R.string.common_reset), color = Theme.danger, fontSize = 13.sp)
                            }
                        }
                        CustomSounds.name(sound)?.let { Text(stringResource(R.string.settings_sounds_own_label, it), color = Theme.muted, fontSize = 11.sp, modifier = Modifier.padding(start = 14.dp, bottom = 8.dp)) }
                    }
                }
            }
        }
    }
    error?.let { message ->
        AlertDialog(
            onDismissRequest = { error = null },
            confirmButton = { TextButton(onClick = { error = null }) { Text(stringResource(R.string.common_ok)) } },
            title = { Text(stringResource(R.string.settings_sounds_dialog_title)) },
            text = { Text(message) },
        )
    }
}

// MARK: - Call alerts

/** Ring through ntfy while Diddy is closed (ios CallAlertSettingsView). */
@Composable
fun CallAlertsPage() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val (enabled, setEnabled) = rememberBoolPref(app.diddy.push.CallPushSettings.ENABLED_KEY, false)
    val (server, setServer) = rememberStringPref(app.diddy.push.CallPushSettings.SERVER_KEY, app.diddy.push.CallPushSettings.DEFAULT_SERVER)
    var result by remember { mutableStateOf<String?>(null) }
    var testing by remember { mutableStateOf(false) }
    Page {
        FormSection(footer = stringResource(R.string.settings_call_alerts_footer)) {
            FormToggle(stringResource(R.string.settings_call_alerts_toggle), enabled) { setEnabled(it); app.diddy.push.CallPush.publishSoon() }
        }
        if (enabled) {
            FormSection("ntfy", stringResource(R.string.settings_call_alerts_ntfy_footer)) {
                Row(Modifier.padding(horizontal = 14.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(R.string.settings_call_alerts_server), color = Theme.text, modifier = Modifier.width(80.dp))
                    InputField(server, setServer, app.diddy.push.CallPushSettings.DEFAULT_SERVER, onGo = { app.diddy.push.CallPush.publishSoon() })
                }
                FormDivider()
                Column(Modifier.fillMaxWidth().clickable { copyToClipboard(context, app.diddy.push.CallPushSettings.topic) }.padding(14.dp)) {
                    Text(stringResource(R.string.settings_call_alerts_topic), color = Theme.text)
                    Text(app.diddy.push.CallPushSettings.topic, color = Theme.muted, fontFamily = FontFamily.Monospace, fontSize = 12.sp)
                }
                FormDivider()
                FormButton(stringResource(if (testing) R.string.settings_call_alerts_sending else R.string.settings_call_alerts_send_test), enabled = !testing) {
                    testing = true
                    scope.launch {
                        result = context.getString(
                            if (app.diddy.push.CallPush.sendTest()) R.string.settings_call_alerts_sent else R.string.settings_call_alerts_unreachable,
                        )
                        testing = false
                    }
                }
                result?.let { Text(it, color = Theme.muted, fontSize = 13.sp, modifier = Modifier.padding(14.dp)) }
            }
        }
    }
}

// MARK: - Devices

@Composable
fun DevicesPage(account: MatrixAccount) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var devices by remember { mutableStateOf<List<AccountDevice>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    var renaming by remember { mutableStateOf<AccountDevice?>(null) }
    var signOut by remember { mutableStateOf<List<String>?>(null) }
    var challenge by remember { mutableStateOf<Pair<List<String>, UiaChallenge>?>(null) }
    var passwordError by remember { mutableStateOf<String?>(null) }
    var manageUrl by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(reload) {
        try {
            devices = account.accountDevices()
            error = null
        } catch (e: Exception) {
            error = e.friendlyMessage
        }
        manageUrl = account.accountManagementUrl()
    }
    fun handle(ids: List<String>, outcome: DeviceSignOutResult) {
        when (outcome) {
            DeviceSignOutResult.Done -> { challenge = null; reload++ }
            is DeviceSignOutResult.NeedsPassword -> { challenge = ids to outcome.challenge; passwordError = outcome.error }
            DeviceSignOutResult.Unsupported -> {
                challenge = null
                error = context.getString(R.string.settings_devices_unsupported)
            }
        }
    }
    val current = account.deviceId
    Page {
        error?.let { Text(it, color = Theme.danger, modifier = Modifier.padding(16.dp)) }
        if (devices == null && error == null) Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(color = Theme.accent) }
        val list = devices ?: emptyList()
        list.firstOrNull { it.id == current }?.let { device ->
            FormSection(stringResource(R.string.settings_notifications_this_device)) { DeviceRow(device, true) { renaming = device } }
        }
        val others = list.filter { it.id != current }
        if (others.isNotEmpty()) {
            FormSection(stringResource(R.string.settings_devices_other), stringResource(R.string.settings_devices_other_footer)) {
                others.forEachIndexed { index, device ->
                    if (index > 0) FormDivider()
                    DeviceRow(device, false) { renaming = device }
                }
                FormDivider()
                FormButton(stringResource(R.string.settings_devices_sign_out_all), color = Theme.danger) { signOut = others.map { it.id } }
            }
        }
        manageUrl?.let { url ->
            FormSection(footer = stringResource(R.string.settings_devices_manage_footer)) {
                FormButton(stringResource(R.string.settings_open_account_page)) { runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } }
            }
        }
    }
    renaming?.let { device ->
        var name by remember(device.id) { mutableStateOf(device.name ?: "") }
        AlertDialog(
            onDismissRequest = { renaming = null },
            title = { Text(device.name ?: device.id) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    val lastSeenSuffix = device.lastSeen?.let {
                        " · " + stringResource(
                            R.string.settings_devices_last_seen,
                            DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(it),
                        )
                    } ?: ""
                    Text("${device.id}$lastSeenSuffix", color = Theme.muted, fontSize = 13.sp)
                    Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Theme.input).padding(10.dp)) {
                        InputField(name, { name = it }, stringResource(R.string.settings_devices_name_placeholder))
                    }
                    if (device.id != current) TextButton(onClick = { renaming = null; signOut = listOf(device.id) }) {
                        Text(stringResource(R.string.settings_devices_sign_out_this), color = Theme.danger)
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    renaming = null
                    scope.launch {
                        try { account.renameDevice(device.id, name.trim()); reload++ } catch (e: Exception) { error = e.friendlyMessage }
                    }
                }, enabled = name.isNotBlank()) { Text(stringResource(R.string.common_rename)) }
            },
            dismissButton = { TextButton(onClick = { renaming = null }) { Text(stringResource(R.string.common_cancel)) } },
        )
    }
    signOut?.let { ids ->
        AlertDialog(
            onDismissRequest = { signOut = null },
            title = {
                Text(
                    if (ids.size == 1) stringResource(R.string.settings_devices_sign_out_one_title)
                    else stringResource(R.string.settings_devices_sign_out_many_title, ids.size),
                )
            },
            text = { Text(stringResource(R.string.settings_devices_sign_out_message)) },
            confirmButton = {
                TextButton(onClick = {
                    signOut = null
                    scope.launch {
                        try { handle(ids, account.signOutDevices(ids)) } catch (e: Exception) { error = e.friendlyMessage }
                    }
                }) { Text(stringResource(R.string.settings_devices_sign_out_action), color = Theme.danger) }
            },
            dismissButton = { TextButton(onClick = { signOut = null }) { Text(stringResource(R.string.common_cancel)) } },
        )
    }
    challenge?.let { (ids, uia) ->
        var password by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { challenge = null },
            title = { Text(stringResource(R.string.settings_devices_password_title)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Theme.input).padding(10.dp)) {
                        InputField(password, { password = it }, stringResource(R.string.login_password_placeholder), password = true)
                    }
                    passwordError?.let { Text(it, color = Theme.danger, fontSize = 13.sp) }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    scope.launch {
                        try { handle(ids, account.signOutDevices(ids, password, uia)) } catch (e: Exception) { error = e.friendlyMessage; challenge = null }
                    }
                }, enabled = password.isNotEmpty()) { Text(stringResource(R.string.settings_devices_sign_out_action), color = Theme.danger) }
            },
            dismissButton = { TextButton(onClick = { challenge = null }) { Text(stringResource(R.string.common_cancel)) } },
        )
    }
}

@Composable
private fun DeviceRow(device: AccountDevice, isCurrent: Boolean, onClick: () -> Unit) {
    Column(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 14.dp, vertical = 10.dp)) {
        Text(device.name ?: device.id, color = Theme.text, fontWeight = if (isCurrent) FontWeight.SemiBold else null)
        val seen = device.lastSeen?.let { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(it) }
        Text(listOfNotNull(device.id, seen, device.lastSeenIp).joinToString(" · "), color = Theme.muted, fontSize = 12.sp)
    }
}

// MARK: - Encryption

@Composable
fun EncryptionPage(account: MatrixAccount, navigator: Navigator) {
    app.diddy.ui.ProtectSecrets()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var backup by remember { mutableStateOf<KeyBackupInfo?>(null) }
    var backupLoaded by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var progress by remember { mutableStateOf<String?>(null) }
    var newKey by remember { mutableStateOf<String?>(null) }
    var askPassphrase by remember { mutableStateOf(false) }
    var deviceKey by remember { mutableStateOf<String?>(null) }
    val verified = account.verificationState == VerificationState.VERIFIED
    LaunchedEffect(Unit) {
        backup = runCatching { account.keyBackupInfo() }.getOrNull()
        backupLoaded = true
        deviceKey = runCatching { account.client.encryption().ed25519Key() }.getOrNull()
    }
    Page {
        FormSection(
            stringResource(R.string.settings_notifications_this_device),
            stringResource(if (verified) R.string.settings_encryption_verified_footer else R.string.settings_encryption_unverified_footer),
        ) {
            Value(
                stringResource(R.string.settings_encryption_status),
                stringResource(if (verified) R.string.settings_verified else R.string.settings_not_verified),
            )
            if (!verified) {
                FormDivider()
                FormButton(stringResource(R.string.settings_recovery_other_device)) { scope.launch { VerificationCenter.of(account).requestDeviceVerification() } }
                FormDivider()
                FormButton(stringResource(R.string.settings_enter_recovery_key)) { navigator.show(Sheet.Recovery) }
            }
            deviceKey?.let {
                FormDivider()
                Column(Modifier.fillMaxWidth().clickable { copyToClipboard(context, it) }.padding(14.dp)) {
                    Text(stringResource(R.string.settings_encryption_device_key), color = Theme.text)
                    Text(it.chunked(4).joinToString(" "), color = Theme.muted, fontFamily = FontFamily.Monospace, fontSize = 12.sp)
                }
            }
        }
        FormSection(stringResource(R.string.settings_encryption_backup), stringResource(R.string.settings_encryption_backup_footer)) {
            when {
                !backupLoaded -> Box(Modifier.fillMaxWidth().padding(14.dp)) { CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = Theme.accent) }
                backup != null -> {
                    Value(stringResource(R.string.settings_encryption_backup_version), backup!!.version)
                    backup!!.count?.let { FormDivider(); Value(stringResource(R.string.settings_encryption_keys), "$it") }
                }
                else -> FormButton(stringResource(R.string.settings_encryption_create_backup)) {
                    scope.launch {
                        try { account.enableKeyBackup(); backup = account.keyBackupInfo() } catch (e: Exception) { error = e.friendlyMessage }
                    }
                }
            }
        }
        FormSection(stringResource(R.string.settings_encryption_recovery), stringResource(R.string.settings_encryption_recovery_footer)) {
            FormButton(stringResource(R.string.settings_encryption_setup_recovery)) { askPassphrase = true }
            FormDivider()
            FormButton(stringResource(R.string.settings_encryption_change_key)) {
                progress = context.getString(R.string.settings_encryption_creating_key)
                scope.launch {
                    try { newKey = account.changeRecoveryKey() } catch (e: Exception) { error = e.friendlyMessage }
                    progress = null
                }
            }
        }
        progress?.let { Text(it, color = Theme.muted, modifier = Modifier.padding(horizontal = 30.dp)) }
        error?.let { Text(it, color = Theme.danger, modifier = Modifier.padding(horizontal = 30.dp)) }
    }
    if (askPassphrase) {
        var phrase by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { askPassphrase = false },
            properties = SecretDialog,
            title = { Text(stringResource(R.string.settings_encryption_setup_dialog_title)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.settings_encryption_setup_dialog_message), color = Theme.muted)
                    Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(Theme.input).padding(10.dp)) {
                        InputField(phrase, { phrase = it }, stringResource(R.string.settings_encryption_passphrase_placeholder), password = true)
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    askPassphrase = false
                    progress = context.getString(R.string.settings_encryption_starting)
                    scope.launch {
                        try { newKey = account.enableRecovery(phrase) { text -> scope.launch { progress = text } } } catch (e: Exception) { error = e.friendlyMessage }
                        progress = null
                    }
                }) { Text(stringResource(R.string.common_continue)) }
            },
            dismissButton = { TextButton(onClick = { askPassphrase = false }) { Text(stringResource(R.string.common_cancel)) } },
        )
    }
    newKey?.let { key ->
        // DialogProperties defaults to inheriting the parent window's secure flag.
        AlertDialog(
            onDismissRequest = {},
            properties = SecretDialog,
            title = { Text(stringResource(R.string.settings_encryption_new_key_title)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(stringResource(R.string.settings_encryption_new_key_message), color = Theme.muted)
                    Text(key, color = Theme.text, fontFamily = FontFamily.Monospace, fontSize = 15.sp, modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(Theme.input).padding(10.dp))
                    TextButton(onClick = { copyToClipboard(context, key) }) { Text(stringResource(R.string.common_copy)) }
                }
            },
            confirmButton = { TextButton(onClick = { newKey = null }) { Text(stringResource(R.string.settings_encryption_saved_it)) } },
        )
    }
}

/** Dialogs with a recovery key or passphrase stay out of screenshots and screen sharing. */
private val SecretDialog = androidx.compose.ui.window.DialogProperties(securePolicy = androidx.compose.ui.window.SecureFlagPolicy.SecureOn)

// MARK: - Account

@Composable
fun ContactInfoPage(account: MatrixAccount) {
    val context = LocalContext.current
    var emails by remember { mutableStateOf<List<String>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var manageUrl by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        try { emails = account.emailAddresses() } catch (e: Exception) { error = e.friendlyMessage }
        manageUrl = account.accountManagementUrl()
    }
    Page {
        FormSection(stringResource(R.string.settings_contact_emails), stringResource(R.string.settings_contact_emails_footer)) {
            when {
                error != null -> Text(error!!, color = Theme.danger, modifier = Modifier.padding(14.dp))
                emails == null -> Box(Modifier.padding(14.dp)) { CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = Theme.accent) }
                emails!!.isEmpty() -> Text(stringResource(R.string.settings_contact_no_email), color = Theme.muted, modifier = Modifier.padding(14.dp))
                else -> emails!!.forEachIndexed { index, email ->
                    if (index > 0) FormDivider()
                    Text(email, color = Theme.text, modifier = Modifier.padding(14.dp))
                }
            }
        }
        manageUrl?.let { url ->
            FormSection(footer = stringResource(R.string.settings_contact_manage_footer)) {
                FormButton(stringResource(R.string.settings_open_account_page)) { runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } }
            }
        }
    }
}

@Composable
fun BlockedUsersPage(account: MatrixAccount) {
    val scope = rememberCoroutineScope()
    var users by remember { mutableStateOf<List<String>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { users = runCatching { account.client.ignoredUsers() }.getOrElse { error = it.friendlyMessage; emptyList() } }
    Page {
        FormSection(footer = stringResource(R.string.settings_blocked_footer)) {
            when {
                users == null -> Box(Modifier.padding(14.dp)) { CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = Theme.accent) }
                users!!.isEmpty() -> Text(stringResource(R.string.settings_blocked_empty), color = Theme.muted, modifier = Modifier.padding(14.dp))
                else -> users!!.forEachIndexed { index, userId ->
                    if (index > 0) FormDivider()
                    Row(Modifier.padding(horizontal = 14.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(userId, color = Theme.text, modifier = Modifier.weight(1f))
                        TextButton(onClick = {
                            scope.launch {
                                try {
                                    account.client.unignoreUser(userId)
                                    users = users!! - userId
                                } catch (e: Exception) {
                                    error = e.friendlyMessage
                                }
                            }
                        }) { Text(stringResource(R.string.common_unblock)) }
                    }
                }
            }
        }
        error?.let { Text(it, color = Theme.danger, modifier = Modifier.padding(horizontal = 30.dp)) }
    }
}

// MARK: - Help

@Composable
fun AboutPage() {
    val context = LocalContext.current
    fun openUrl(url: String) = runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
    Page {
        FormSection(stringResource(R.string.app_name)) {
            Value(stringResource(R.string.settings_about_version), "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
            FormDivider()
            Value("Android", "${android.os.Build.VERSION.RELEASE} (${android.os.Build.MODEL})")
        }
        FormSection(footer = stringResource(R.string.settings_about_footer)) {
            FormButton(stringResource(R.string.settings_about_github)) { openUrl("https://github.com/Lndr2501/diddy") }
            FormDivider()
            FormButton(stringResource(R.string.settings_about_report)) { openUrl("https://github.com/Lndr2501/diddy/issues") }
        }
        FormSection(stringResource(R.string.settings_about_diagnostics), stringResource(R.string.settings_about_diagnostics_footer)) {
            FormButton(stringResource(R.string.settings_about_share_diagnostics)) { shareFile(context, DiagLog.export(context), "text/plain") }
        }
    }
}

@Composable
fun DeveloperToolsPage(account: MatrixAccount) {
    val context = LocalContext.current
    var confirmToken by remember { mutableStateOf(false) }
    Page {
        FormSection(stringResource(R.string.settings_developer_session)) {
            Value(stringResource(R.string.settings_developer_user_id), account.userId)
            FormDivider()
            Value(stringResource(R.string.settings_developer_device_id), account.deviceId)
            FormDivider()
            Value(stringResource(R.string.settings_developer_homeserver), account.record.serverName)
        }
        FormSection(footer = stringResource(R.string.settings_developer_token_footer)) {
            FormButton(stringResource(R.string.settings_developer_copy_token), color = Theme.danger) { confirmToken = true }
        }
        FormSection {
            FormButton(stringResource(R.string.settings_about_share_diagnostics)) { shareFile(context, DiagLog.export(context), "text/plain") }
        }
    }
    if (confirmToken) {
        AlertDialog(
            onDismissRequest = { confirmToken = false },
            title = { Text(stringResource(R.string.settings_developer_token_title)) },
            text = { Text(stringResource(R.string.settings_developer_token_message)) },
            confirmButton = {
                TextButton(onClick = {
                    confirmToken = false
                    account.accessTokenForDeveloper()?.let { copyToClipboard(context, it) }
                }) { Text(stringResource(R.string.common_copy), color = Theme.danger) }
            },
            dismissButton = { TextButton(onClick = { confirmToken = false }) { Text(stringResource(R.string.common_cancel)) } },
        )
    }
}

/** A short tour of Diddy (ios DiddyWelcomeView, in short). */
@Composable
fun WelcomePage(account: MatrixAccount, onDone: () -> Unit) {
    Page {
        val steps = listOf(
            stringResource(R.string.tab_chats) to stringResource(R.string.settings_welcome_chats_text),
            stringResource(R.string.tab_servers) to stringResource(R.string.settings_welcome_servers_text),
            stringResource(R.string.tab_activity) to stringResource(R.string.settings_welcome_activity_text),
            stringResource(R.string.tab_you) to stringResource(R.string.settings_welcome_you_text),
            stringResource(R.string.settings_welcome_profile_title) to stringResource(R.string.settings_welcome_profile_text),
        )
        Text(stringResource(R.string.settings_welcome_heading, account.title), color = Theme.text, fontSize = 22.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(20.dp))
        steps.forEach { (title, text) ->
            FormSection(title) { Text(text, color = Theme.text, modifier = Modifier.padding(14.dp)) }
        }
        FormSection { FormButton(stringResource(R.string.common_done), onClick = onDone) }
    }
}
