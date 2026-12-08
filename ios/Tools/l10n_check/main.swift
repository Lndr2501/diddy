import Foundation

// Every L("key") in ios/Diddy must have German and English text, and both must use the same
// placeholders. The app bundles cinny/locales (see ios/project.yml) and L() falls back to English,
// so a key missing in German shows English to a German user and nothing in the build says so.
// cinny/scripts/i18n-check.cjs covers the same keys for the desktop; this check runs with the
// iOS rule checks (ios/Tools/run-checks.sh), next to the app they protect.
//
// Run from ios/:  swiftc Diddy/App/LocaleRules.swift Tools/l10n_check/main.swift [localeFolder]
// The locale folder defaults to ../cinny/locales, the files the app bundles.

let localeFolder = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "../cinny/locales"

var failures = 0
func report(_ message: String) {
    failures += 1
    print("FAIL: \(message)")
}

/// The `%@`, `%d`, `%lld` … style specifiers of a text, sorted. A `%` in prose ("Between 75% and
/// 150%.") is not one: a specifier needs its conversion character right behind the percent sign,
/// and prose puts a space or a word there. The `{{name}}` placeholders come from LocaleRules.
func formatSpecifiers(in text: String) -> [String] {
    let pattern = try! NSRegularExpression(
        pattern: #"%(\d+\$)?[-+#0]*[0-9.]*(hh|h|ll|l|q|z|t|j|L)?[@dDiIoOeEfFgGcCsSpP%]"#)
    let range = NSRange(text.startIndex..<text.endIndex, in: text)
    return pattern.matches(in: text, range: range).compactMap { match in
        guard let found = Range(match.range(at: 0), in: text) else { return nil }
        return String(text[found])
    }.sorted()
}

/// Every key of an `L("key")` call in one Swift source, with the line it sits on. The lookbehind
/// skips longer names (`SL("…")`) and members (`.L("…")`). A comment counts like code; that is
/// harmless, the key it names is checked anyway.
func localizationKeys(in source: String) -> [(key: String, line: Int)] {
    let pattern = try! NSRegularExpression(pattern: #"(?<![\w$.])L\(\s*"((?:[^"\\]|\\.)*)""#)
    let range = NSRange(source.startIndex..<source.endIndex, in: source)
    return pattern.matches(in: source, range: range).compactMap { match in
        guard let found = Range(match.range(at: 1), in: source) else { return nil }
        // A key never holds a backslash escape in this app; `\"` is the only one worth undoing.
        let key = String(source[found]).replacingOccurrences(of: "\\\"", with: "\"")
        let line = source[source.startIndex..<found.lowerBound].filter { $0 == "\n" }.count + 1
        return (key, line)
    }
}

/// The texts of one bundled language file, flattened the way the app flattens them, without `_meta`.
func textTable(_ code: String) -> [String: String] {
    let url = URL(fileURLWithPath: localeFolder).appendingPathComponent("\(code).json")
    guard let data = try? Data(contentsOf: url),
          let file = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        report("cannot read \(url.path)")
        return [:]
    }
    return LocaleRules.flatten(file).filter { !$0.key.hasPrefix("_meta") }
}

/// The rule above is only worth running if it catches something; a check that always passes is noise.
func selfTest() {
    func expect(_ condition: Bool, _ what: String) {
        if !condition { report("self-test: \(what)") }
    }
    expect(localizationKeys(in: "let a = L(\"ios.one\")\nlet b = L(\"ios.two\")").map { $0.key } == ["ios.one", "ios.two"],
           "finds the key of every L() call")
    expect(localizationKeys(in: "L(\"ios.plural\", [\"count\": \"1\"])").map { $0.key } == ["ios.plural"],
           "finds a key used with values")
    expect(localizationKeys(in: "SL(\"ios.no\") x = obj.L(\"ios.no\")").isEmpty, "ignores longer names")
    expect(localizationKeys(in: "L(\"ios.escaped\\\"quote\")").map { $0.key } == ["ios.escaped\"quote"],
           "undoes the quote escape")
    expect(formatSpecifiers(in: "adds %@ and %lld people") == ["%@", "%lld"], "finds format specifiers")
    expect(formatSpecifiers(in: "Between 75% and 150%.") == [], "a percent sign in prose is no specifier")
    expect(placeholderProblem(key: "k", german: "Hallo {{name}}", english: "Hello {{user}}", plural: false) != nil,
           "a different placeholder is a problem")
    expect(placeholderProblem(key: "k", german: "Hallo {{name}}", english: "Hello {{name}}", plural: false) == nil,
           "the same placeholder is no problem")
    expect(placeholderProblem(key: "k", german: "Stufe %d", english: "Level %d", plural: false) == nil,
           "the same specifier is no problem")
    expect(placeholderProblem(key: "k", german: "Stufe %d", english: "Level %@ %d", plural: false) != nil,
           "a specifier missing on one side is a problem")
}

/// What is wrong with one key, or nil when German and English agree. `plural` allows the extra
/// `count` placeholder that LocaleRules.validate allows for plural forms.
func placeholderProblem(key: String, german: String, english: String, plural: Bool) -> String? {
    let wanted = LocaleRules.placeholders(english)
    let have = LocaleRules.placeholders(german)
    let extra = have.subtracting(wanted)
    let missing = wanted.subtracting(have).subtracting(plural ? ["count"] : [String]())
    if !extra.isEmpty || !missing.isEmpty {
        return "\(key): placeholders differ (German \(extra.sorted()), English \(missing.sorted()))"
    }
    let germanSpecifiers = formatSpecifiers(in: german)
    let englishSpecifiers = formatSpecifiers(in: english)
    if germanSpecifiers != englishSpecifiers {
        return "\(key): format specifiers differ (German \(germanSpecifiers), English \(englishSpecifiers))"
    }
    return nil
}

/// The text of a key, or nil. A key used with `count` is stored as `<key>_one` / `<key>_other`,
/// so the plural form stands in for the stem, the way LocaleRules.resolve falls back.
func text(_ table: [String: String], _ key: String) -> String? {
    if let exact = table[key] { return exact }
    return table["\(LocaleRules.base(key))_other"]
}

/// Every Swift file below a folder, as paths relative to the working directory.
func swiftFiles(below folder: String) -> [String] {
    var files: [String] = []
    guard let enumerator = FileManager.default.enumerator(atPath: folder) else { return files }
    while let path = enumerator.next() as? String, path.hasSuffix(".swift") {
        files.append("\(folder)/\(path)")
    }
    return files.sorted()
}

selfTest()

let german = textTable("de")
let english = textTable("en")
guard !german.isEmpty, !english.isEmpty else {
    if failures == 0 { report("no language tables in \(localeFolder)") }
    print("l10n: \(failures) problem(s)")
    exit(1)
}

var used: [String: String] = [:]
let sources = swiftFiles(below: "Diddy")
for file in sources {
    guard let source = try? String(contentsOfFile: file, encoding: .utf8) else {
        report("cannot read \(file)")
        continue
    }
    for found in localizationKeys(in: source) where used[found.key] == nil {
        used[found.key] = "\(file):\(found.line)"
    }
}
if used.isEmpty { report("no L() call found below Diddy/") }

for key in used.keys.sorted() {
    let place = used[key]!
    guard let englishText = text(english, key) else {
        report("\(key) has no English text, used at \(place)")
        continue
    }
    guard let germanText = text(german, key) else {
        report("\(key) has no German text, used at \(place)")
        continue
    }
    if germanText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        report("\(key) is empty in German, used at \(place)")
    }
    let plural = LocaleRules.base(key) != key || english["\(key)_other"] != nil
    if let problem = placeholderProblem(key: key, german: germanText, english: englishText, plural: plural) {
        report("\(problem), used at \(place)")
    }
}

// A key in one table and not in the other is a translation nobody finished.
for key in english.keys.sorted() where german[key] == nil { report("\(key) is in en.json but not in de.json") }
for key in german.keys.sorted() where english[key] == nil { report("\(key) is in de.json but not in en.json") }

if failures > 0 {
    print("l10n: \(failures) problem(s) in \(used.count) keys of \(sources.count) Swift files")
    exit(1)
}
print("l10n: all \(used.count) keys of \(sources.count) iOS Swift files have German and English text")
