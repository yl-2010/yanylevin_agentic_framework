import AVFoundation
import CoreLocation
import Foundation
import Network
import NetworkExtension
import SwiftUI
import UIKit

/// Last GPS fix from Yan's iPhone. Posted to the Mac API so the web Personal Agent
/// can see it too. Only runs for Yan's account, and only on iPhone (`UIUserInterfaceIdiom.phone`).
/// iPad chat maps use MapKit GPS on-device and never post to this ingest, never start
/// the 5-minute timer, and never send a `device` bundle. Size-class `.regular` on
/// iPhone Max is still a phone.
///
/// Always: significant-change (~500m) + visits + a circle around home
/// (`geofence`) + a 5-minute heartbeat (`periodic`).
/// Heartbeats do not start agents; they only write the live fix, device context,
/// and JSONL history. Force-quit stops the 5-minute timer. Significant-change,
/// visits and the geofence stay registered with iOS and can relaunch this process;
/// `restoreFromAppGroup()` restarts monitoring so those posts still land.
/// Every report goes through `LocationOutbox`, which keeps it until the Mac has it.
final class PhoneLocationReporter: NSObject, CLLocationManagerDelegate, @unchecked Sendable {
    static let shared = PhoneLocationReporter()

    /// Heartbeat and Mac ingest are iPhone-only. iPad must never pass this.
    static var postsToMac: Bool { AdaptiveLayout.isPhone }

    private static let heartbeatInterval: TimeInterval = 5 * 60
    private static let foregroundMinInterval: TimeInterval = 25
    private static let movementMeters: CLLocationDistance = 500
    private static let homeRegionID = "home"

    private lazy var manager: CLLocationManager = {
        let m = CLLocationManager()
        m.delegate = self
        m.desiredAccuracy = kCLLocationAccuracyHundredMeters
        m.distanceFilter = 150
        m.pausesLocationUpdatesAutomatically = false
        m.showsBackgroundLocationIndicator = false
        return m
    }()
    private let geocoder = CLGeocoder()
    private let lock = NSLock()
    private var token: String?
    private var enabled = false
    private var sceneActive = true
    private var nextFixIsPeriodic = false
    private var heartbeatTimer: Timer?
    private var askedAlways: Bool {
        get { UserDefaults.standard.bool(forKey: "yl.askedAlwaysLocation") }
        set { UserDefaults.standard.set(newValue, forKey: "yl.askedAlwaysLocation") }
    }
    private var lastFix: AgentPhoneLocation?
    /// Set when `lastFix` was not going to be posted, so its place was not looked up.
    private var lastFixNeedsPlace: CLLocation?
    /// Order the fixes arrived in. An address lookup can finish after a newer fix.
    private var fixCount = 0
    private var lastFixNumber = 0
    private var lastPostAt: Date?
    private var lastPostedCoordinate: CLLocationCoordinate2D?
    private var outbox: LocationOutbox!
    private let pathMonitor = NWPathMonitor()
    private let pathQueue = DispatchQueue(label: "yl.phone-location.path")
    /// Nil until iOS gives the first answer, a moment after launch.
    private var networkKind: String?
    private static let iso8601 = ISO8601DateFormatter()
    private static let iso8601Lock = NSLock()

    private static let yanEmails: Set<String> = [
        "you@example.com",
        "you@icloud.com",
    ]

    private override init() {
        super.init()
        outbox = LocationOutbox { [weak self] fix in
            await self?.send(fix) ?? .failed
        }
        guard Self.postsToMac else { return }
        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let kind: String
            if path.usesInterfaceType(.wifi) {
                kind = "wifi"
            } else if path.usesInterfaceType(.cellular) {
                kind = "cellular"
            } else if path.status == .satisfied {
                kind = "wifi"
            } else {
                kind = "none"
            }
            self.lock.lock()
            let wasOffline = self.networkKind == "none"
            self.networkKind = kind
            self.lock.unlock()
            if wasOffline, kind != "none" { Task { await self.flush() } }
        }
        pathMonitor.start(queue: pathQueue)
    }

    var snapshot: AgentPhoneLocation? {
        lock.lock()
        defer { lock.unlock() }
        return lastFix
    }

    private func nextFixNumber() -> Int {
        lock.lock()
        defer { lock.unlock() }
        fixCount += 1
        return fixCount
    }

    private func setLastFix(_ fix: AgentPhoneLocation, number: Int, needsPlace: CLLocation? = nil) {
        lock.lock()
        defer { lock.unlock() }
        guard number >= lastFixNumber else { return }
        lastFixNumber = number
        lastFix = fix
        lastFixNeedsPlace = needsPlace
    }

    /// Fills in the address the heartbeat looked up, unless a newer fix came in meanwhile.
    private func finishLastFix(_ fix: AgentPhoneLocation, at location: CLLocation) {
        lock.lock()
        defer { lock.unlock() }
        guard lastFixNeedsPlace === location else { return }
        lastFix = fix
        lastFixNeedsPlace = nil
    }

    private var unplacedLocation: CLLocation? {
        lock.lock()
        defer { lock.unlock() }
        return lastFixNeedsPlace
    }

    private func addPlace(to fix: inout AgentPhoneLocation, at location: CLLocation) async {
        guard let marks = try? await geocoder.reverseGeocodeLocation(location), let mark = marks.first else { return }
        fix.placeName = Self.clip(mark.name)
        fix.locality = Self.clip(mark.locality)
        fix.subLocality = Self.clip(mark.subLocality)
        fix.administrativeArea = Self.clip(mark.administrativeArea)
        fix.postalCode = Self.clip(mark.postalCode)
        fix.country = Self.clip(mark.country)
        let areas = (mark.areasOfInterest ?? []).map(Self.clip).filter { !$0.isEmpty }
        if !areas.isEmpty { fix.areasOfInterest = Array(areas.prefix(6)) }
    }

    /// Call from app `init` so a background relaunch (force-quit + ~500m / visit)
    /// restarts monitoring before SwiftUI finishes coming up.
    func restoreFromAppGroup() {
        guard Self.postsToMac else { return }
        guard AppGroupStore.hasFullAccess, let token = AppGroupStore.token else { return }
        sceneActive = UIApplication.shared.applicationState == .active
        attach(email: AppGroupStore.email, token: token, fullAccess: true)
    }

    func attach(email: String?, token: String?, fullAccess: Bool) {
        guard Self.postsToMac else {
            self.token = nil
            enabled = false
            stopBackgroundTracking()
            stopWatchingHome()
            return
        }
        let allowed =
            fullAccess
            && Self.yanEmails.contains((email ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
        self.token = allowed ? token : nil
        let next = allowed && !(token ?? "").isEmpty
        if next {
            enabled = true
            startIfPossible()
            Task { await flush() }
        } else {
            if enabled {
                stopBackgroundTracking()
            }
            enabled = false
            stopWatchingHome()
            Task { await outbox.clear() }
        }
    }

    func handleScenePhase(_ phase: ScenePhase) {
        guard Self.postsToMac else { return }
        sceneActive = phase == .active
        guard enabled else { return }
        if phase == .active {
            refresh()
            Task { await flush() }
        }
    }

    func refresh() {
        guard Self.postsToMac, enabled else { return }
        startIfPossible()
        manager.requestLocation()
    }

    private func startIfPossible() {
        guard Self.postsToMac, enabled else { return }
        switch manager.authorizationStatus {
        case .notDetermined:
            manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse:
            stopHeartbeatTimer()
            manager.allowsBackgroundLocationUpdates = false
            manager.stopUpdatingLocation()
            manager.stopMonitoringSignificantLocationChanges()
            manager.stopMonitoringVisits()
            if !askedAlways {
                askedAlways = true
                manager.requestAlwaysAuthorization()
            }
            manager.requestLocation()
        case .authorizedAlways:
            manager.allowsBackgroundLocationUpdates = true
            manager.pausesLocationUpdatesAutomatically = false
            manager.startMonitoringSignificantLocationChanges()
            manager.startMonitoringVisits()
            manager.startUpdatingLocation()
            startHeartbeatTimer()
            manager.requestLocation()
        default:
            stopBackgroundTracking()
        }
    }

    private func stopBackgroundTracking() {
        stopHeartbeatTimer()
        manager.allowsBackgroundLocationUpdates = false
        manager.stopUpdatingLocation()
        manager.stopMonitoringSignificantLocationChanges()
        manager.stopMonitoringVisits()
    }

    private func startHeartbeatTimer() {
        let start = { [weak self] in
            guard let self, Self.postsToMac, self.heartbeatTimer == nil, self.enabled else { return }
            let timer = Timer(timeInterval: Self.heartbeatInterval, repeats: true) { [weak self] _ in
                self?.heartbeatTick()
            }
            timer.tolerance = 30
            RunLoop.main.add(timer, forMode: .common)
            self.heartbeatTimer = timer
        }
        if Thread.isMainThread {
            start()
        } else {
            DispatchQueue.main.async(execute: start)
        }
    }

    private func stopHeartbeatTimer() {
        let stop = { [weak self] in
            self?.heartbeatTimer?.invalidate()
            self?.heartbeatTimer = nil
            self?.nextFixIsPeriodic = false
        }
        if Thread.isMainThread {
            stop()
        } else {
            DispatchQueue.main.async(execute: stop)
        }
    }

    private func heartbeatTick() {
        guard Self.postsToMac, enabled else { return }
        nextFixIsPeriodic = true
        manager.requestLocation()
        Task {
            await self.postPeriodicHeartbeat()
            // The screens stop polling in the background. This beat keeps the Lock
            // Screen activities and the widgets current while the phone sits still.
            await LiveActivityCoordinator.shared.scheduleSync()
        }
    }

    /// `requestLocation()` is a no-op while `startUpdatingLocation()` is running, so
    /// re-post the last fix every 5 minutes while sitting still. `timestamp` is the
    /// time of the heartbeat, and `fixAt` still says when the GPS measured the fix.
    private func postPeriodicHeartbeat() async {
        guard Self.postsToMac, enabled, token?.isEmpty == false else { return }
        let unplaced = unplacedLocation
        guard var fix = snapshot else { return }
        if let unplaced {
            await addPlace(to: &fix, at: unplaced)
            finishLastFix(fix, at: unplaced)
        }
        fix.source = "periodic"
        fix.visitKind = nil
        fix.timestamp = Self.iso8601String(from: Date())
        fix.idiom = "phone"
        fix.device = await collectDevice()
        if claimPost(fix) { await outbox.add(fix) }
        await flush()
    }

    /// The Mac knows where home is and says so in its answer to a post. iOS keeps
    /// the region itself, across launches and restarts, so the app stores no copy.
    @MainActor
    private func watchHome(_ home: HomeArea) {
        guard enabled, manager.authorizationStatus == .authorizedAlways,
              CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self)
        else { return }
        let center = CLLocationCoordinate2D(latitude: home.latitude, longitude: home.longitude)
        guard CLLocationCoordinate2DIsValid(center), home.radiusMeters >= 50 else { return }
        let region = CLCircularRegion(center: center, radius: home.radiusMeters, identifier: Self.homeRegionID)
        if let old = homeRegion, old.radius == region.radius,
           abs(old.center.latitude - center.latitude) < 0.000_01,
           abs(old.center.longitude - center.longitude) < 0.000_01 { return }
        manager.startMonitoring(for: region)
    }

    /// What iOS allows, so the Mac can tell a wrong setting from a quiet phone.
    private var locationAccess: String {
        switch manager.authorizationStatus {
        case .authorizedAlways: manager.accuracyAuthorization == .fullAccuracy ? "always" : "imprecise"
        case .authorizedWhenInUse: "whenInUse"
        default: "none"
        }
    }

    private var homeRegion: CLCircularRegion? {
        manager.monitoredRegions.first { $0.identifier == Self.homeRegionID } as? CLCircularRegion
    }

    private func stopWatchingHome() {
        if let homeRegion { manager.stopMonitoring(for: homeRegion) }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        DispatchQueue.main.async { self.startIfPossible() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        NSLog("PhoneLocationReporter: %@", error.localizedDescription)
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        Task { await self.handle(location: loc) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didVisit visit: CLVisit) {
        Task { await self.handle(visit: visit) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
        crossedHome(region, kind: "arrival")
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
        crossedHome(region, kind: "departure")
    }

    nonisolated func locationManager(
        _ manager: CLLocationManager, monitoringDidFailFor region: CLRegion?, withError error: Error
    ) {
        NSLog("PhoneLocationReporter geofence: %@", error.localizedDescription)
    }

    private nonisolated func crossedHome(_ region: CLRegion, kind: String) {
        guard region.identifier == Self.homeRegionID, let region = region as? CLCircularRegion else { return }
        let when = Date()
        let center = CLLocation(latitude: region.center.latitude, longitude: region.center.longitude)
        Task { await self.handle(location: center, visitKind: kind, at: when, source: "geofence") }
    }

    private func handle(visit: CLVisit) async {
        let departing = visit.departureDate != .distantFuture
        let when = departing ? visit.departureDate : visit.arrivalDate
        guard when != .distantPast, when != .distantFuture else { return }
        let loc = CLLocation(latitude: visit.coordinate.latitude, longitude: visit.coordinate.longitude)
        await handle(
            location: loc,
            visitKind: departing ? "departure" : "arrival",
            at: when,
            source: "visit"
        )
    }

    private func handle(
        location: CLLocation,
        visitKind: String? = nil,
        at: Date? = nil,
        source: String = "ios"
    ) async {
        guard Self.postsToMac, enabled, token?.isEmpty == false else { return }
        let number = nextFixNumber()
        let tagged: String
        if visitKind != nil {
            tagged = source
        } else if nextFixIsPeriodic {
            nextFixIsPeriodic = false
            tagged = "periodic"
        } else {
            tagged = source
        }
        let when = Self.iso8601String(from: at ?? location.timestamp)
        var fix = AgentPhoneLocation(
            latitude: location.coordinate.latitude,
            longitude: location.coordinate.longitude,
            accuracyMeters: location.horizontalAccuracy > 0 ? location.horizontalAccuracy : nil,
            timestamp: when,
            fixAt: when,
            source: tagged,
            speedMps: location.speed >= 0 ? location.speed : nil,
            courseDegrees: location.course >= 0 ? location.course : nil,
            altitudeMeters: location.verticalAccuracy >= 0 ? location.altitude : nil,
            visitKind: visitKind
        )
        fix.idiom = "phone"
        // A heartbeat must not repeat the place of a departure, where he no longer is,
        // or an arrival that iOS reported after a newer fix. ISO dates sort as text.
        let isNewest = visitKind == nil || (visitKind == "arrival" && (snapshot?.fixAt ?? "") < when)
        if isNewest { setLastFix(fix, number: number, needsPlace: location) }
        // A background fix that moved too little to post only updates the coordinates.
        // Its address and Wi-Fi name are looked up if the 5-minute heartbeat sends it.
        let posts = claimPost(fix)
        guard posts || sceneActive else {
            await LiveActivityCoordinator.shared.scheduleSync()
            return
        }
        // An event can wake the app for a few seconds, so ask for time right away.
        let time = posts ? await BackgroundTime.begin() : nil
        fix.device = await collectDevice()
        // On disk first. The address takes a network call, and iOS may stop the app before it ends.
        // Crossing the edge of home needs no address, and has to be fast.
        let needsAddress = source != "geofence"
        let id = posts ? await outbox.add(fix, needsAddress: needsAddress) : nil
        if needsAddress {
            if posts { flushWithoutAddress() }
            await addPlace(to: &fix, at: location)
            finishLastFix(fix, at: location)
            if let id { await outbox.update(id, fix) }
        }
        if posts { await flush() }
        await time?.end()
        await MainActor.run {
            LiveActivityCoordinator.shared.scheduleSync()
        }
    }

    /// Apple's address lookup can hang for most of a minute. The report goes without it then.
    private func flushWithoutAddress() {
        Task {
            try? await Task.sleep(for: .seconds(LocationOutbox.addressWait + 0.5))
            await flush()
        }
    }

    private func flush() async {
        guard token?.isEmpty == false else { return }
        let time = await BackgroundTime.begin()
        await outbox.flush()
        await time.end()
    }

    private func send(_ fix: AgentPhoneLocation) async -> LocationOutbox.Answer {
        guard enabled, let token, !token.isEmpty else { return .failed }
        do {
            let (data, http) = try await APIClient.shared.requestRaw(
                "api/home/location",
                method: "POST",
                body: fix,
                bearer: token,
                timeout: 20
            )
            switch http.statusCode {
            case 200..<300:
                if let home = (try? APIClient.decoder.decode(LocationAnswer.self, from: data))?.home {
                    await watchHome(home)
                }
                return .taken
            case 400, 403, 413:
                // The same report would get the same answer again.
                NSLog("PhoneLocationReporter post refused: %d", http.statusCode)
                return .refused
            default:
                NSLog("PhoneLocationReporter post: HTTP %d", http.statusCode)
                return .failed
            }
        } catch {
            NSLog("PhoneLocationReporter post: %@", error.localizedDescription)
            return .failed
        }
    }

    /// The timer ticks every 5 minutes, and a post is noted a moment after its tick.
    /// Without the slack the next tick comes too early and is lost.
    static func heartbeatDue(lastPost: Date, now: Date) -> Bool {
        now.timeIntervalSince(lastPost) >= heartbeatInterval - 30
    }

    /// True when this fix is due, and then it counts as posted. The outbox has it from here.
    private func claimPost(_ fix: AgentPhoneLocation) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard shouldPost(fix) else { return false }
        guard fix.visitKind == nil else {
            // An event has the middle of a place. The next real fix follows it at once.
            lastPostAt = nil
            return true
        }
        // iOS first gives the last fix it had, which can be hours old. The fresh one must not wait for it.
        let measured = try? Date(fix.fixAt ?? "", strategy: .iso8601)
        let isOld = fix.source != "periodic" && (measured?.timeIntervalSinceNow ?? 0) < -60
        lastPostAt = isOld ? nil : Date()
        lastPostedCoordinate = CLLocationCoordinate2D(latitude: fix.latitude, longitude: fix.longitude)
        return true
    }

    private func shouldPost(_ fix: AgentPhoneLocation) -> Bool {
        if fix.visitKind != nil { return true }
        if sceneActive {
            if let lastPostAt, Date().timeIntervalSince(lastPostAt) < Self.foregroundMinInterval {
                return false
            }
            return true
        }
        if lastPostAt == nil { return true }
        if let lastPostAt, Self.heartbeatDue(lastPost: lastPostAt, now: Date()) { return true }
        if let lastPostedCoordinate {
            let from = CLLocation(latitude: lastPostedCoordinate.latitude, longitude: lastPostedCoordinate.longitude)
            let to = CLLocation(latitude: fix.latitude, longitude: fix.longitude)
            if from.distance(from: to) >= Self.movementMeters { return true }
        }
        return false
    }

    /// The Mac uses this to tell leaving from a GPS jump, so an event that
    /// launched the app waits up to a second for the first answer from iOS.
    private func currentNetworkKind() async -> String {
        for _ in 0..<10 {
            if let kind = knownNetworkKind { return kind }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return knownNetworkKind ?? "none"
    }

    private var knownNetworkKind: String? {
        lock.lock()
        defer { lock.unlock() }
        return networkKind
    }

    private func collectDevice() async -> AgentPhoneDevice {
        let network = await currentNetworkKind()
        let battery = await MainActor.run { () -> (Int?, Bool?) in
            let device = UIDevice.current
            device.isBatteryMonitoringEnabled = true
            let raw = device.batteryLevel
            let level: Int? = raw >= 0 ? Int((raw * 100).rounded()) : nil
            let charging: Bool?
            switch device.batteryState {
            case .charging, .full: charging = true
            case .unplugged: charging = false
            default: charging = nil
            }
            return (level, charging)
        }
        // Always nil without the Access Wi-Fi Information entitlement, which the
        // free Apple team cannot have.
        var ssid: String?
        if let current = await NEHotspotNetwork.fetchCurrent() {
            let name = current.ssid.trimmingCharacters(in: .whitespacesAndNewlines)
            if !name.isEmpty { ssid = String(name.prefix(64)) }
        }
        return AgentPhoneDevice(
            batteryLevel: battery.0,
            charging: battery.1,
            lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled,
            network: network,
            ssid: ssid,
            audio: Self.currentAudioRoute(),
            locationAccess: locationAccess,
            watchesHome: homeRegion != nil,
            postedAt: Self.iso8601String(from: Date())
        )
    }

    private static func currentAudioRoute() -> String {
        let ports = AVAudioSession.sharedInstance().currentRoute.outputs.map(\.portType)
        if ports.contains(.carAudio) { return "car" }
        if ports.contains(.headphones) || ports.contains(.headsetMic) { return "headphones" }
        if ports.contains(.bluetoothA2DP) || ports.contains(.bluetoothLE) || ports.contains(.bluetoothHFP) {
            return "bluetooth"
        }
        return "speaker"
    }

    private static func iso8601String(from date: Date) -> String {
        iso8601Lock.lock()
        defer { iso8601Lock.unlock() }
        return iso8601.string(from: date)
    }

    private static func clip(_ raw: String?) -> String {
        let s = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { return "" }
        return String(s.prefix(120))
    }
}

/// The circle to watch, from the Mac's answer. An older Mac sends none.
private struct LocationAnswer: Decodable {
    let home: HomeArea?
}

private struct HomeArea: Decodable {
    let latitude: Double
    let longitude: Double
    let radiusMeters: Double
}

/// One stretch of background time. iOS ends the app if an expired one stays open.
@MainActor
private final class BackgroundTime {
    private var id = UIBackgroundTaskIdentifier.invalid

    static func begin() -> BackgroundTime {
        let time = BackgroundTime()
        time.id = UIApplication.shared.beginBackgroundTask(withName: "location-post") {
            MainActor.assumeIsolated { time.end() }
        }
        return time
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

struct AgentPhoneLocation: Codable, Equatable {
    var latitude: Double
    var longitude: Double
    var accuracyMeters: Double?
    var timestamp: String?
    /// When the GPS measured this, or when the event happened.
    var fixAt: String?
    var source: String?
    var speedMps: Double?
    var courseDegrees: Double?
    var altitudeMeters: Double?
    var visitKind: String?
    var placeName: String?
    var locality: String?
    var subLocality: String?
    var administrativeArea: String?
    var postalCode: String?
    var country: String?
    var areasOfInterest: [String]?
    var device: AgentPhoneDevice? = nil
    /// Always `phone` on posts from this reporter. iPad must never send this payload.
    var idiom: String? = nil
}

struct AgentPhoneDevice: Codable, Equatable {
    var batteryLevel: Int?
    var charging: Bool?
    var lowPowerMode: Bool?
    var network: String?
    var ssid: String?
    var audio: String?
    var locationAccess: String?
    var watchesHome: Bool?
    var postedAt: String?
}
