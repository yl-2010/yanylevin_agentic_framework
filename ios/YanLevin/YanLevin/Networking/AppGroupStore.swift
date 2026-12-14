import Foundation
import WidgetKit

/// Shared container for the app + education widgets (`group.com.example.personalagent`).
enum AppGroupStore {
    static let suiteName = "group.com.example.personalagent"

    private static let tokenKey = "mobileSessionJWT"
    private static let emailKey = "sessionEmail"
    private static let nameKey = "sessionName"
    private static let accessKey = "sessionAccess"
    private static let educationDataKey = "educationTreeJSON"
    private static let pendingNewChatKey = "pendingOpenNewChat"
    private static let pendingOpenTodoKey = "pendingOpenTodoJSON"
    private static let pendingOpenClassKey = "pendingOpenClassJSON"
    private static let pendingOpenChatSessionKey = "pendingOpenChatSessionJSON"

    private static let cachedDefaults: UserDefaults? = {
        guard FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: suiteName) != nil else {
            return nil
        }
        return UserDefaults(suiteName: suiteName)
    }()

    /// False when the App Group entitlement isn’t provisioned (typical without Apple Developer Program).
    static var isAvailable: Bool { cachedDefaults != nil }

    static var defaults: UserDefaults? { cachedDefaults }

    static var hasFullAccess: Bool {
        guard let defaults else { return false }
        return defaults.string(forKey: accessKey) == "full" && !(token ?? "").isEmpty
    }

    static var token: String? {
        let value = defaults?.string(forKey: tokenKey)
        return (value?.isEmpty == false) ? value : nil
    }

    static var email: String? {
        defaults?.string(forKey: emailKey)
    }

    static var name: String? {
        let value = defaults?.string(forKey: nameKey)
        return (value?.isEmpty == false) ? value : nil
    }

    static var use24Hour: Bool {
        (email ?? "").lowercased() == "you@example.com"
    }

    static func saveSession(token: String, email: String, name: String, access: String) {
        guard let defaults else { return }
        defaults.set(token, forKey: tokenKey)
        defaults.set(email, forKey: emailKey)
        defaults.set(name, forKey: nameKey)
        defaults.set(access, forKey: accessKey)
        reloadWidgets()
    }

    static func clearSession() {
        guard let defaults else { return }
        defaults.removeObject(forKey: tokenKey)
        defaults.removeObject(forKey: emailKey)
        defaults.removeObject(forKey: nameKey)
        defaults.removeObject(forKey: accessKey)
        defaults.removeObject(forKey: educationDataKey)
        reloadWidgets()
    }

    /// Fields the home screen widgets never draw. The full tree is about 5MB.
    /// CFPreferences rejects a value at 4MB, the write is dropped, and the
    /// widget timeline comes back with no todos. The home screen says Nothing here.
    /// Same list as `slimHomeTreeForWidget` in server/home-data.js.
    private static let widgetTodoDrop: Set<String> = [
        "files", "capsules", "sites", "citations", "description", "notes",
        "linkedFiles", "canvasFiles", "canvasComments", "folderRevealedAt",
    ]
    private static let widgetClassDrop: Set<String> = ["files", "description", "dates"]
    private static let widgetProjectDrop: Set<String> = ["files", "cases", "dates", "description"]

    static func cacheEducationData(_ data: Data, reloadWidgets: Bool = true) {
        guard let defaults else { return }
        let stored = widgetSnapshot(from: data) ?? data
        guard stored.count < 3_500_000 else { return }
        defaults.set(stored, forKey: educationDataKey)
        defaults.synchronize()
        if reloadWidgets {
            Self.reloadWidgets()
        }
    }

    /// Copy the home JSON down to schedule + todo rows. Returns nil if `data` is not a JSON object.
    static func widgetSnapshot(from data: Data) -> Data? {
        guard var root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        if let todos = root["todos"] as? [Any] {
            root["todos"] = todos.map { slimWidgetTodo($0) }
        }
        if let classes = root["classes"] as? [Any] {
            root["classes"] = classes.map { slimWidgetClass($0) }
        }
        if let projects = root["projects"] as? [Any] {
            root["projects"] = projects.map { slimWidgetProject($0) }
        }
        root.removeValue(forKey: "dates")
        return try? JSONSerialization.data(withJSONObject: root)
    }

    private static func slimWidgetTodo(_ value: Any) -> Any {
        guard var todo = value as? [String: Any] else { return value }
        for key in widgetTodoDrop { todo.removeValue(forKey: key) }
        return todo
    }

    private static func slimWidgetClass(_ value: Any) -> Any {
        guard var cls = value as? [String: Any] else { return value }
        for key in widgetClassDrop { cls.removeValue(forKey: key) }
        if let todos = cls["todos"] as? [Any] {
            cls["todos"] = todos.map { slimWidgetTodo($0) }
        }
        if let todos = cls["classOnlyTodos"] as? [Any] {
            cls["classOnlyTodos"] = todos.map { slimWidgetTodo($0) }
        }
        return cls
    }

    private static func slimWidgetProject(_ value: Any) -> Any {
        guard var project = value as? [String: Any] else { return value }
        for key in widgetProjectDrop { project.removeValue(forKey: key) }
        if let todos = project["todos"] as? [Any] {
            project["todos"] = todos.map { slimWidgetTodo($0) }
        }
        return project
    }

    static func loadCachedEducationTree() -> EducationTreeResponse? {
        guard let data = defaults?.data(forKey: educationDataKey) else { return nil }
        return try? APIClient.decoder.decode(EducationTreeResponse.self, from: data)
    }

    static func reloadWidgets() {
        WidgetCenter.shared.reloadAllTimelines()
    }

    /// Lock Screen / Control Center Chat control. Written from the widget
    /// extension when the intent cannot reach `AppNavigationStore`.
    /// Stored as a timestamp so a leftover flag cannot revive hours later, and
    /// `synchronize()` so the app process sees the write on cold launch.
    static func setPendingNewChat() {
        guard let defaults else { return }
        defaults.set(Date().timeIntervalSince1970, forKey: pendingNewChatKey)
        defaults.synchronize()
    }

    static func hasPendingNewChat() -> Bool {
        guard let defaults else { return false }
        let raw = defaults.object(forKey: pendingNewChatKey)
        let stamp: TimeInterval
        if let value = raw as? TimeInterval, value > 1 {
            stamp = value
        } else if let flag = raw as? Bool, flag {
            stamp = Date().timeIntervalSince1970
        } else {
            return false
        }
        return Date().timeIntervalSince1970 - stamp < 120
    }

    static func consumePendingNewChat() -> Bool {
        guard hasPendingNewChat(), let defaults else { return false }
        defaults.removeObject(forKey: pendingNewChatKey)
        defaults.synchronize()
        return true
    }

    /// Widget text tap. Written from the extension when the intent cannot reach
    /// `AppNavigationStore`. Same 2-minute stamp window as the Chat control.
    static func setPendingOpenTodo(todoId: String, classId: String?, projectId: String?) {
        guard let defaults else { return }
        let pending = PendingOpenTodo(
            todoId: todoId,
            classId: emptyToNil(classId),
            projectId: emptyToNil(projectId),
            stamp: Date().timeIntervalSince1970
        )
        guard let data = try? JSONEncoder().encode(pending) else { return }
        defaults.set(data, forKey: pendingOpenTodoKey)
        defaults.synchronize()
    }

    static func consumePendingOpenTodo() -> PendingOpenTodo? {
        guard let defaults, let data = defaults.data(forKey: pendingOpenTodoKey) else { return nil }
        defaults.removeObject(forKey: pendingOpenTodoKey)
        defaults.synchronize()
        guard let pending = try? JSONDecoder().decode(PendingOpenTodo.self, from: data) else { return nil }
        guard Date().timeIntervalSince1970 - pending.stamp < 120 else { return nil }
        return pending
    }

    static func hasPendingOpenTodo() -> Bool {
        guard let defaults, let data = defaults.data(forKey: pendingOpenTodoKey),
              let pending = try? JSONDecoder().decode(PendingOpenTodo.self, from: data)
        else { return false }
        return Date().timeIntervalSince1970 - pending.stamp < 120
    }

    static func setPendingOpenClass(classId: String) {
        guard let defaults else { return }
        let pending = PendingOpenClass(classId: classId, stamp: Date().timeIntervalSince1970)
        guard let data = try? JSONEncoder().encode(pending) else { return }
        defaults.set(data, forKey: pendingOpenClassKey)
        defaults.synchronize()
    }

    static func consumePendingOpenClass() -> PendingOpenClass? {
        guard let defaults, let data = defaults.data(forKey: pendingOpenClassKey) else { return nil }
        defaults.removeObject(forKey: pendingOpenClassKey)
        defaults.synchronize()
        guard let pending = try? JSONDecoder().decode(PendingOpenClass.self, from: data) else { return nil }
        guard Date().timeIntervalSince1970 - pending.stamp < 120 else { return nil }
        return pending
    }

    static func hasPendingOpenClass() -> Bool {
        guard let defaults, let data = defaults.data(forKey: pendingOpenClassKey),
              let pending = try? JSONDecoder().decode(PendingOpenClass.self, from: data)
        else { return false }
        return Date().timeIntervalSince1970 - pending.stamp < 120
    }

    static func setPendingOpenChat(sessionId: String?) {
        guard let defaults else { return }
        let pending = PendingOpenChat(
            sessionId: emptyToNil(sessionId),
            stamp: Date().timeIntervalSince1970
        )
        guard let data = try? JSONEncoder().encode(pending) else { return }
        defaults.set(data, forKey: pendingOpenChatSessionKey)
        defaults.synchronize()
    }

    static func consumePendingOpenChat() -> PendingOpenChat? {
        guard let defaults, let data = defaults.data(forKey: pendingOpenChatSessionKey) else { return nil }
        defaults.removeObject(forKey: pendingOpenChatSessionKey)
        defaults.synchronize()
        guard let pending = try? JSONDecoder().decode(PendingOpenChat.self, from: data) else { return nil }
        guard Date().timeIntervalSince1970 - pending.stamp < 120 else { return nil }
        return pending
    }

    static func hasPendingOpenChat() -> Bool {
        guard let defaults, let data = defaults.data(forKey: pendingOpenChatSessionKey),
              let pending = try? JSONDecoder().decode(PendingOpenChat.self, from: data)
        else { return false }
        return Date().timeIntervalSince1970 - pending.stamp < 120
    }

    private static func emptyToNil(_ value: String?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        return value
    }
}

struct PendingOpenTodo: Equatable, Codable {
    var todoId: String
    var classId: String?
    var projectId: String?
    var stamp: TimeInterval
}

struct PendingOpenClass: Equatable, Codable {
    var classId: String
    var stamp: TimeInterval
}

struct PendingOpenChat: Equatable, Codable {
    var sessionId: String?
    var stamp: TimeInterval
}
