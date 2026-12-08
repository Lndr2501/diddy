import Foundation

/// The chat options under Settings > Chat, stored on this device like the desktop app's settings.
enum ChatSettings {
    enum TimeFormat: String, CaseIterable, Identifiable {
        case system, twelve, twentyFour
        var id: String { rawValue }

        var title: String {
            switch self {
            case .system: return L("ios.soundLabels.system")
            case .twelve: return L("ios.soundLabels.12Hour")
            case .twentyFour: return L("ios.soundLabels.24Hour")
            }
        }
    }

    /// Desktop's Settings > General > Messages > Message Layout, with the same numbers.
    enum MessageLayout: Int, CaseIterable, Identifiable {
        case modern = 0, compact = 1, bubble = 2
        var id: Int { rawValue }

        var title: String {
            switch self {
            case .modern: return L("ios.soundLabels.modern")
            case .compact: return L("ios.soundLabels.compact")
            case .bubble: return L("ios.soundLabels.bubble")
            }
        }
    }

    /// Desktop's Message Spacing: the gap above a message that starts a group, in points (the
    /// folds spacing steps S0 to S500). Continued messages keep a small gap.
    enum MessageSpacing: String, CaseIterable, Identifiable {
        case none = "0", ultraSmall = "100", extraSmall = "200", small = "300", normal = "400", large = "500"
        var id: String { rawValue }

        var title: String {
            switch self {
            case .none: return L("ios.soundLabels.none")
            case .ultraSmall: return L("ios.soundLabels.ultraSmall")
            case .extraSmall: return L("ios.soundLabels.extraSmall")
            case .small: return L("ios.soundLabels.small")
            case .normal: return L("ios.soundLabels.normal")
            case .large: return L("ios.soundLabels.large")
            }
        }

        var points: Double {
            switch self {
            case .none: return 0
            case .ultraSmall: return 2
            case .extraSmall: return 4
            case .small: return 8
            case .normal: return 12
            case .large: return 16
            }
        }
    }

    static let timeFormatKey = "chat.timeFormat"
    static let dateFormatKey = "chat.dateFormat"
    static let showMembershipKey = "chat.showMembershipEvents"
    static let hideProfileChangesKey = "chat.hideProfileChanges"
    static let showHiddenEventsKey = "chat.showHiddenEvents"
    static let shareActivityKey = "chat.shareTypingAndReceipts"
    static let autoLoadMediaKey = "chat.autoLoadMedia"
    static let enterForNewlineKey = "chat.enterForNewline"
    static let markdownKey = "chat.markdown"
    static let editorToolbarKey = "chat.editorToolbar"
    static let urlPreviewsKey = "chat.urlPreviews"
    static let encryptedUrlPreviewsKey = "chat.encryptedUrlPreviews"
    static let messageLayoutKey = "chat.messageLayout"
    static let messageSpacingKey = "chat.messageSpacing"
    static let legacyUsernameColorKey = "chat.legacyUsernameColor"

    static var timeFormat: TimeFormat {
        UserDefaults.standard.string(forKey: timeFormatKey).flatMap(TimeFormat.init(rawValue:)) ?? .system
    }

    /// "Lndr joined" and "Lndr left" lines in the chat.
    static var showMembership: Bool { bool(showMembershipKey) }

    /// Others see that you are typing and how far you have read. Off, Diddy still marks chats as
    /// read for you, with a private receipt.
    static var shareActivity: Bool { bool(shareActivityKey) }

    /// Off, pictures in the chat load only when tapped, to save mobile data.
    static var autoLoadMedia: Bool { bool(autoLoadMediaKey) }

    /// "Lndr changed their name" and "... changed their profile picture" stay hidden, like the
    /// desktop's Hide Profile Change (on by default there too).
    static var hideProfileChanges: Bool { bool(hideProfileChangesKey) }

    /// Desktop's Show Hidden Events: state changes and events Diddy has no view for, as a line.
    static var showHiddenEvents: Bool { bool(showHiddenEventsKey, default: false) }

    /// Return makes a new line; sending is the send button only (desktop: Ctrl/Cmd + Enter).
    static var enterForNewline: Bool { bool(enterForNewlineKey, default: false) }

    /// Messages are sent with Markdown formatting (desktop's Markdown Formatting, on by default).
    static var markdown: Bool { bool(markdownKey) }

    /// The formatting bar above the composer (desktop's editor toolbar, off by default).
    static var editorToolbar: Bool { bool(editorToolbarKey, default: false) }

    /// Link previews in chats without encryption (desktop's Url Preview, on by default).
    static var urlPreviews: Bool { bool(urlPreviewsKey) }

    /// Link previews in encrypted chats. The app reads the pages itself there, the homeserver never
    /// learns the links, so they are on by default like on desktop (#197).
    static var encryptedUrlPreviews: Bool { bool(encryptedUrlPreviewsKey) }

    /// Whether link previews show in a chat, by its encryption.
    static func urlPreviews(encrypted: Bool) -> Bool {
        encrypted ? encryptedUrlPreviews : urlPreviews
    }

    static var messageLayout: MessageLayout {
        (UserDefaults.standard.object(forKey: messageLayoutKey) as? Int).flatMap(MessageLayout.init(rawValue:)) ?? .modern
    }

    static var messageSpacing: MessageSpacing {
        UserDefaults.standard.string(forKey: messageSpacingKey).flatMap(MessageSpacing.init(rawValue:)) ?? .normal
    }

    /// Names in the colour of the user ID instead of the role colour (desktop's Legacy Username Color).
    static var legacyUsernameColor: Bool { bool(legacyUsernameColorKey, default: false) }

    /// The desktop's date format (dayjs tokens, for example `D MMM YYYY`).
    static var dateFormat: String {
        let stored = UserDefaults.standard.string(forKey: dateFormatKey) ?? ""
        return stored.isEmpty ? DateFormatRules.defaultFormat : stored
    }

    /// A date in the chosen date format, for example "11 Nov 2026".
    static func date(_ date: Date) -> String {
        DateFormatRules.string(from: date, format: dateFormat)
    }

    private static func bool(_ key: String, default fallback: Bool = true) -> Bool {
        UserDefaults.standard.object(forKey: key) as? Bool ?? fallback
    }

    /// The time of a message in the chosen format. Runs for every row drawn: the format is read
    /// from the defaults only after they change, and the formatters are made once per locale.
    static func time(_ date: Date) -> String {
        TimeFormatting.shared.string(from: date)
    }
}

/// `ChatSettings.time`'s formatters and the time format, kept until the defaults or the locale
/// change. Thread-safe: formatting may happen off the main thread.
private final class TimeFormatting: @unchecked Sendable {
    static let shared = TimeFormatting()

    private struct Formatters {
        let system: DateFormatter
        let twelveHour: DateFormatter
        let twentyFourHour: DateFormatter
    }

    private let lock = NSLock()
    private var format: ChatSettings.TimeFormat?
    private var formatters: Formatters?
    /// Goes up with every reset, so a value read before it is not stored after it.
    private var generation = 0
    private var observers: [NSObjectProtocol] = []

    private init() {
        let center = NotificationCenter.default
        // Any default may change; only the time format matters here, read again on next use.
        observers.append(center.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: nil) { [weak self] _ in
            self?.reset(formatters: false)
        })
        observers.append(center.addObserver(forName: NSLocale.currentLocaleDidChangeNotification, object: nil, queue: nil) { [weak self] _ in
            self?.reset(formatters: true)
        })
    }

    private func reset(formatters resetFormatters: Bool) {
        lock.lock()
        generation += 1
        format = nil
        if resetFormatters { formatters = nil }
        lock.unlock()
    }

    func string(from date: Date) -> String {
        lock.lock()
        let cachedFormat = self.format
        let cachedFormatters = self.formatters
        let seen = generation
        lock.unlock()
        // Read outside the lock; at worst two threads both read the defaults once.
        let format = cachedFormat ?? ChatSettings.timeFormat
        let formatters = cachedFormatters ?? Self.makeFormatters()
        if cachedFormat == nil || cachedFormatters == nil {
            lock.lock()
            if generation == seen {
                self.format = format
                self.formatters = formatters
            }
            lock.unlock()
        }
        // DateFormatter is safe to use from several threads at once.
        switch format {
        case .system: return formatters.system.string(from: date)
        case .twelve: return formatters.twelveHour.string(from: date)
        case .twentyFour: return formatters.twentyFourHour.string(from: date)
        }
    }

    private static func makeFormatters() -> Formatters {
        // Like `date.formatted(date: .omitted, time: .shortened)`: the device's short time.
        let system = DateFormatter()
        system.dateStyle = .none
        system.timeStyle = .short
        let twelveHour = DateFormatter()
        twelveHour.setLocalizedDateFormatFromTemplate("hmma")
        let twentyFourHour = DateFormatter()
        twentyFourHour.setLocalizedDateFormatFromTemplate("HHmm")
        return Formatters(system: system, twelveHour: twelveHour, twentyFourHour: twentyFourHour)
    }
}
