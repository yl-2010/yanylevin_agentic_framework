import ActivityKit
import Foundation
import UIKit

@MainActor
final class LiveActivityCoordinator {
    static let shared = LiveActivityCoordinator()

    private var syncTask: Task<Void, Never>?
    private var classEndTask: Task<Void, Never>?
    private var agentSyncGeneration = 0
    private var lastSyncAt = Date.distantPast
    private var watchTask: Task<Void, Never>?
    private var lastTreeRefreshAt = Date()
    /// Events arrive in bursts, and each sync asks the server what is running.
    private static let syncGap: TimeInterval = 2
    private static let backgroundTreeGap: TimeInterval = 5 * 60

    private init() {}

    /// Calls that arrive while a sync is waiting share it.
    func scheduleSync() {
        guard syncTask == nil else { return }
        let wait = max(0.25, Self.syncGap - Date().timeIntervalSince(lastSyncAt))
        syncTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(wait))
            syncTask = nil
            await sync()
        }
    }

    /// The screens stop polling in the background, so this keeps what is on the
    /// Lock Screen current. It runs only while an agent activity is showing. The
    /// location heartbeat covers the rest. iOS suspends the app anyway unless
    /// location keeps it running.
    func enteredBackground() {
        lastTreeRefreshAt = Date()
        watchAgentsInBackground()
    }

    func enteredForeground() {
        watchTask?.cancel()
        watchTask = nil
        scheduleSync()
    }

    private func watchAgentsInBackground() {
        guard watchTask == nil else { return }
        let started = Date()
        watchTask = Task { @MainActor in
            while !Task.isCancelled, !Activity<AgentActivityAttributes>.activities.isEmpty {
                let long = Date().timeIntervalSince(started) > 600
                try? await Task.sleep(for: .seconds(long ? 15 : 5))
                guard !Task.isCancelled else { return }
                await syncAgents()
            }
            if !Task.isCancelled { watchTask = nil }
        }
    }

    /// Class assignments and widgets follow the slim tree while the app is away.
    private func refreshTreeInBackground() async {
        guard Date().timeIntervalSince(lastTreeRefreshAt) >= Self.backgroundTreeGap,
              let token = AppGroupStore.token
        else { return }
        lastTreeRefreshAt = Date()
        guard let (data, http) = try? await APIClient.shared.requestRaw(
            "api/home/data",
            bearer: token,
            query: [URLQueryItem(name: "widget", value: "1")],
            timeout: 20
        ), (200..<300).contains(http.statusCode), AppGroupStore.token == token else { return }
        await Task.detached(priority: .utility) { AppGroupStore.cacheEducationData(data) }.value
    }

    func sync() async {
        lastSyncAt = Date()
        let away = UIApplication.shared.applicationState == .background
        defer { if away { watchAgentsInBackground() } }
        if away, AppGroupStore.hasFullAccess { await refreshTreeInBackground() }
        guard AppGroupStore.hasFullAccess else {
            await endClass()
            await endAgents()
            return
        }
        await syncClass()
        await syncAgents()
    }

    private func syncClass() async {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            await endClass()
            return
        }
        let tree = await Task.detached(priority: .utility) {
            AppGroupStore.loadCachedEducationTree()
        }.value
        let sections = EducationScheduleHelper.classSections(
            schedule: tree?.schedule,
            classes: tree?.classes ?? [],
            activeClassIdsByDate: tree?.activeClassIdsByDate
        )
        guard let active = EducationScheduleHelper.activeDayClass(in: sections),
              !active.dayClass.cls.isFreePeriod
        else {
            await endClass()
            armNextHighlight(in: sections)
            return
        }
        let dayClass = active.dayClass
        let (items, overflow) = EducationScheduleHelper.periodAssignments(
            for: dayClass,
            dateKey: active.section.dateKey,
            from: tree
        )
        let startDate = dayClass.startMin.flatMap {
            EducationScheduleHelper.minutesToDate(dateKey: active.section.dateKey, minutes: $0)
        }
        let endDate = dayClass.endMin.flatMap {
            EducationScheduleHelper.minutesToDate(dateKey: active.section.dateKey, minutes: $0)
        }
        let state = ClassActivityAttributes.ContentState(
            classId: dayClass.cls.id,
            className: dayClass.cls.displayName,
            period: dayClass.period,
            start: dayClass.start ?? "",
            end: dayClass.end ?? "",
            startDate: startDate,
            endDate: endDate,
            scoreLabel: dayClass.cls.scoreLabel,
            assignments: items.map {
                ClassActivityAssignment(
                    todoId: $0.todoId,
                    classId: $0.classId,
                    tag: $0.filterTagKey,
                    name: $0.displayName,
                    done: $0.done == true,
                    scoreLabel: $0.scoreLabel
                )
            },
            overflowCount: overflow
        )
        await upsertClass(state: state, staleDate: endDate)
        armClassRefresh(startDate: startDate, endDate: endDate)
    }

    private func upsertClass(state: ClassActivityAttributes.ContentState, staleDate: Date?) async {
        let content = ActivityContent(state: state, staleDate: staleDate)
        let existing = Activity<ClassActivityAttributes>.activities
        if let current = existing.first(where: { $0.attributes.classId == state.classId }) {
            if current.content.state != state || current.content.staleDate != staleDate {
                await current.update(content)
            }
            for extra in existing where extra.id != current.id {
                await extra.end(nil, dismissalPolicy: .immediate)
            }
            return
        }
        for extra in existing {
            await extra.end(nil, dismissalPolicy: .immediate)
        }
        let attrs = ClassActivityAttributes(classId: state.classId)
        do {
            _ = try Activity.request(attributes: attrs, content: content, pushType: nil)
        } catch {
            NSLog("LiveActivity class start: %@", error.localizedDescription)
        }
    }

    private func endClass() async {
        classEndTask?.cancel()
        classEndTask = nil
        for activity in Activity<ClassActivityAttributes>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    private func armNextHighlight(in sections: [DaySection]) {
        guard let section = sections.first(where: { $0.isToday }) else { return }
        var soonest: Date?
        for dayClass in section.classes {
            guard !dayClass.cls.isFreePeriod,
                  let startMin = EducationScheduleHelper.highlightStartMin(
                for: dayClass,
                in: section.classes
            ), startMin > section.nowMinutes,
               let date = EducationScheduleHelper.minutesToDate(
                dateKey: section.dateKey,
                minutes: startMin
               )
            else { continue }
            if soonest == nil || date < soonest! {
                soonest = date
            }
        }
        armClassRefresh(startDate: soonest, endDate: nil)
    }

    /// Wake at class start (lead countdown → elapsed) and at class end (dismiss).
    /// Elapsed time is `Text(timerInterval:)`, so the app does not need a per-minute poke.
    private func armClassRefresh(startDate: Date?, endDate: Date?) {
        let now = Date()
        if let startDate, startDate > now {
            armClassEnd(startDate)
            return
        }
        if let endDate, endDate > now {
            armClassEnd(endDate)
            return
        }
        armClassEnd(nil)
    }

    private func armClassEnd(_ date: Date?) {
        classEndTask?.cancel()
        guard let date else {
            classEndTask = nil
            return
        }
        classEndTask = Task { @MainActor in
            let delay = date.timeIntervalSinceNow + 0.6
            guard delay > 0 else {
                await sync()
                return
            }
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            await sync()
        }
    }

    private func syncAgents() async {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            await endAgents()
            return
        }
        guard let token = AppGroupStore.token, !token.isEmpty else {
            await endAgents()
            return
        }
        agentSyncGeneration += 1
        let gen = agentSyncGeneration
        do {
            let res: RunningAgentsResponse = try await APIClient.shared.request(
                "api/home/agent/running",
                bearer: token
            )
            guard gen == agentSyncGeneration else { return }
            let agents = res.agents ?? []
            if agents.isEmpty {
                await endAgents()
                return
            }
            let previousStarts = Dictionary(
                (Activity<AgentActivityAttributes>.activities.first?.content.state.agents ?? [])
                    .map { ($0.sessionId, $0.startedAt) },
                uniquingKeysWith: { _, last in last }
            )
            let shown = Array(agents.prefix(3)).map { row in
                AgentActivityRow(
                    sessionId: row.sessionId,
                    title: {
                        let t = (row.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        return t.isEmpty ? "Chat" : t
                    }(),
                    workingLabel: {
                        let t = (row.workingLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        return t.isEmpty ? "Working" : t
                    }(),
                    startedAt: previousStarts[row.sessionId] ?? Date()
                )
            }
            let state = AgentActivityAttributes.ContentState(
                agents: shown,
                overflowCount: max(0, agents.count - shown.count)
            )
            await upsertAgents(state: state)
        } catch {
            NSLog("LiveActivity agents: %@", error.localizedDescription)
        }
    }

    private func upsertAgents(state: AgentActivityAttributes.ContentState) async {
        let content = ActivityContent(state: state, staleDate: nil)
        if let current = Activity<AgentActivityAttributes>.activities.first {
            if current.content.state != state { await current.update(content) }
            return
        }
        do {
            _ = try Activity.request(
                attributes: AgentActivityAttributes(kind: AgentActivityAttributes.kindValue),
                content: content,
                pushType: nil
            )
        } catch {
            NSLog("LiveActivity agent start: %@", error.localizedDescription)
        }
    }

    private func endAgents() async {
        for activity in Activity<AgentActivityAttributes>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }
}

private struct RunningAgentsResponse: Decodable {
    let ok: Bool?
    let agents: [RunningAgentRow]?
}

private struct RunningAgentRow: Decodable {
    let sessionId: String
    let title: String?
    let workingLabel: String?
    let status: String?
}
