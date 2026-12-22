/**
 * Authorized (full-access) Google sessions: top-left YL logo → /home/.
 * On home, shift-click goes to /dashboard/ instead.
 * Everyone else keeps the page's default href (main site / #top).
 */
(() => {
  const el = document.querySelector("a.c-tl");
  const onHome =
    location.pathname === "/home" || location.pathname.startsWith("/home/");

  /** One /api/auth/session call per page load, shared by every script on the page. */
  function pageSession() {
    if (!window.__ylSession) {
      window.__ylSession = fetch("/api/auth/session", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      }).then((res) => res.json().catch(() => ({})).then((data) => ({ ok: res.ok, data })));
      window.__ylSession.catch(() => { window.__ylSession = null; });
    }
    return window.__ylSession;
  }

  pageSession()
    .then(({ ok, data }) => {
      // Signed out: drop the copy of the private tree that /home keeps.
      if (ok && data && data.authenticated === false) {
        try {
          if (localStorage.getItem("yl-home-account")) {
            localStorage.removeItem("yl-home-account");
            indexedDB.deleteDatabase("yl-home-trees");
          }
        } catch (err) { /* private mode */ }
      }
      if (el && data && data.authenticated && data.access === "full") {
        el.setAttribute("href", "/home/");
        if (onHome) {
          el.addEventListener("click", (event) => {
            if (
              !event.shiftKey ||
              event.metaKey ||
              event.ctrlKey ||
              event.altKey ||
              event.button !== 0
            ) {
              return;
            }
            event.preventDefault();
            location.assign("/dashboard/");
          });
        }
      }
    })
    .catch(() => {});
})();
