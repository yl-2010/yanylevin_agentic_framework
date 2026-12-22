import Foundation

enum WidgetEducationLoader {
    static func loadTree() async -> EducationTreeResponse? {
        guard AppGroupStore.hasFullAccess, let token = AppGroupStore.token else {
            return nil
        }
        do {
            // widget=1 is the small tree. The full payload is over the widget
            // memory budget and over the 4MB shared-defaults limit.
            let (data, http) = try await APIClient.shared.requestRaw(
                "api/home/data",
                bearer: token,
                query: [URLQueryItem(name: "widget", value: "1")],
                timeout: 8
            )
            guard (200..<300).contains(http.statusCode) else {
                return AppGroupStore.loadCachedEducationTree()
            }
            let tree = try JSONDecoder().decode(EducationTreeResponse.self, from: data)
            AppGroupStore.cacheEducationData(data, reloadWidgets: false)
            return tree
        } catch {
            return AppGroupStore.loadCachedEducationTree()
        }
    }
}
