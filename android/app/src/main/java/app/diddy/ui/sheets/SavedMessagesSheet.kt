package app.diddy.ui.sheets

import androidx.annotation.StringRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.diddy.R
import app.diddy.app.ChatSettings
import app.diddy.matrix.MatrixAccount
import app.diddy.matrix.MentionText
import app.diddy.matrix.MessageRow
import app.diddy.matrix.SavedMessage
import app.diddy.matrix.SavedMessagesLogic
import app.diddy.matrix.TimelineController
import app.diddy.ui.Card
import app.diddy.ui.FullSheet
import app.diddy.ui.theme.Theme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.matrix.rustcomponents.sdk.TimelineFocus
import uniffi.matrix_sdk_ui.TimelineEventFocusThreadMode

/**
 * Bookmarked messages synced through `app.diddy.saved_messages` (ios SavedMessagesView).
 * Each entry loads and decrypts its event locally via a focused SDK timeline.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SavedMessagesSheet(
    account: MatrixAccount,
    onClose: () -> Unit,
    onOpen: (roomId: String, eventId: String) -> Unit,
) {
    val saved = account.savedMessages
    val scope = rememberCoroutineScope()
    var refreshing by remember { mutableStateOf(false) }
    var initialDone by remember(account.id) { mutableStateOf(saved.loaded) }

    LaunchedEffect(account.id) {
        saved.refresh(reportError = true)
        initialDone = true
    }

    FullSheet(
        title = stringResource(R.string.saved_messages_title),
        onClose = onClose,
        closeLabel = stringResource(R.string.saved_messages_close),
        background = Theme.sidebar,
    ) {
        PullToRefreshBox(
            isRefreshing = refreshing,
            onRefresh = {
                refreshing = true
                scope.launch {
                    saved.refresh(reportError = true)
                    refreshing = false
                    initialDone = true
                }
            },
            modifier = Modifier.fillMaxSize(),
        ) {
            when {
                !saved.loaded && !initialDone && saved.state.saved.isEmpty() -> {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(color = Theme.accent)
                    }
                }
                saved.state.saved.isEmpty() -> {
                    Column(
                        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Icon(
                            Icons.Outlined.BookmarkBorder,
                            contentDescription = null,
                            tint = Theme.faint,
                            modifier = Modifier.size(44.dp),
                        )
                        Spacer(Modifier.height(10.dp))
                        Text(
                            stringResource(R.string.saved_messages_empty_title),
                            color = Theme.text,
                            fontSize = 17.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            stringResource(R.string.saved_messages_empty_body),
                            color = Theme.muted,
                            fontSize = 14.sp,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
                else -> {
                    LazyColumn(
                        Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        items(saved.state.saved, key = { it.id }) { item ->
                            SavedMessageCard(
                                account = account,
                                item = item,
                                onOpen = { onOpen(item.roomId, item.eventId) },
                                onRemove = {
                                    account.scope.launch { saved.remove(item.roomId, item.eventId) }
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SavedMessageCard(
    account: MatrixAccount,
    item: SavedMessage,
    onOpen: () -> Unit,
    onRemove: () -> Unit,
) {
    var focused by remember(item.id) { mutableStateOf<TimelineController?>(null) }
    @StringRes var issueRes by remember(item.id) { mutableStateOf<Int?>(null) }

    DisposableEffect(focused) {
        val current = focused
        onDispose { current?.close() }
    }

    LaunchedEffect(item.id) {
        issueRes = null
        focused = null
        val summary = account.summary(item.roomId)
        val room = if (summary != null && summary.isJoined) account.room(item.roomId) else null
        if (summary == null || room == null) {
            issueRes = R.string.saved_messages_not_in_room
            return@LaunchedEffect
        }
        try {
            // Check access/redaction before opening the focused SDK timeline.
            val json = account.clientRequest(SavedMessagesLogic.eventPath(item.roomId, item.eventId))
            if (SavedMessagesLogic.isRedactedEventJson(json)) {
                issueRes = R.string.saved_messages_deleted
                return@LaunchedEffect
            }
            val controller = TimelineController(
                room = room,
                ownUserId = account.userId,
                isDirect = summary.isDirect,
                focus = TimelineFocus.Event(
                    eventId = item.eventId,
                    numContextEvents = 0u,
                    threadMode = TimelineEventFocusThreadMode.Automatic(hideThreadedEvents = false),
                ),
            )
            focused = controller
            controller.start()
            // The SDK delivers the focused event asynchronously through its listener.
            var waited = 0
            while (isActive && waited < 3_000) {
                if (controller.rows.any { it.remoteEventId == item.eventId } || controller.sendError != null) break
                delay(100)
                waited += 100
            }
            if (isActive && controller.rows.none { it.remoteEventId == item.eventId }) {
                issueRes = R.string.saved_messages_load_failed
                focused = null
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            issueRes = R.string.saved_messages_unavailable
        }
    }

    val row = focused?.rows?.firstOrNull { it.remoteEventId == item.eventId }
    val roomName = account.summary(item.roomId)?.name ?: item.roomId

    Card {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                roomName,
                color = Theme.text,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            when {
                issueRes != null -> {
                    Text(stringResource(issueRes!!), color = Theme.muted, fontSize = 14.sp)
                }
                row != null -> {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            row.senderName,
                            color = Theme.muted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            "${ChatSettings.date(row.date)} ${ChatSettings.time(row.date)}",
                            color = Theme.faint,
                            fontSize = 11.sp,
                        )
                    }
                    if (row.isRedactedMessage) {
                        Text(
                            stringResource(R.string.saved_messages_deleted),
                            color = Theme.muted,
                            fontSize = 14.sp,
                        )
                    } else {
                        val preview = savedMessagePreviewText(account, row)
                        Text(
                            preview,
                            color = Theme.text,
                            fontSize = 15.sp,
                            maxLines = 4,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.fillMaxWidth().clickable(onClick = onOpen),
                        )
                    }
                }
                else -> {
                    val label = stringResource(
                        if (focused != null) R.string.saved_messages_decrypting else R.string.saved_messages_loading,
                    )
                    CircularProgressIndicator(
                        color = Theme.accent,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(18.dp).semantics { contentDescription = label },
                    )
                }
            }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                if (issueRes == null && row != null && !row.isRedactedMessage) {
                    OutlinedButton(onClick = onOpen) {
                        Text(stringResource(R.string.saved_messages_open), color = Theme.text, fontSize = 13.sp)
                    }
                }
                Spacer(Modifier.weight(1f))
                TextButton(onClick = onRemove) {
                    Text(
                        stringResource(R.string.saved_messages_remove_action),
                        color = Theme.muted,
                        fontSize = 13.sp,
                    )
                }
            }
        }
    }
}

@Composable
private fun savedMessagePreviewText(account: MatrixAccount, row: MessageRow): String {
    if (row.isSticker) return stringResource(R.string.saved_messages_preview_sticker)
    if (row.video != null) return stringResource(R.string.saved_messages_preview_video)
    if (row.location != null) return stringResource(R.string.saved_messages_preview_location)
    return when (val body = row.body) {
        is MessageRow.Body.Text -> MentionText.readable(body.text) { account.name(it) }
            .trim()
            .ifEmpty { stringResource(R.string.saved_messages_preview_message) }
        is MessageRow.Body.Image -> if (body.filename.isNotBlank()) {
            stringResource(R.string.saved_messages_preview_photo_named, body.filename)
        } else {
            stringResource(R.string.saved_messages_preview_photo)
        }
        is MessageRow.Body.File -> if (body.filename.isNotBlank()) {
            stringResource(R.string.saved_messages_preview_file_named, body.filename)
        } else {
            stringResource(R.string.saved_messages_preview_file)
        }
        is MessageRow.Body.Audio -> stringResource(
            if (body.audio.isVoice) R.string.saved_messages_preview_voice else R.string.saved_messages_preview_audio,
        )
        is MessageRow.Body.Notice -> MentionText.readable(body.text) { account.name(it) }
            .trim()
            .ifEmpty { stringResource(R.string.saved_messages_preview_message) }
        MessageRow.Body.Undecryptable -> stringResource(R.string.saved_messages_preview_encrypted)
        MessageRow.Body.Redacted -> stringResource(R.string.saved_messages_deleted)
    }
}
