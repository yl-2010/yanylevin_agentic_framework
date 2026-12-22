/**
 * Browser helper: mint a short Mac JWT via Vercel, then call api.yanylevin.com
 * for home/fitness (data, SSE, agent) so Vercel Fluid is not held open.
 */
(() => {
  // theme-orb.js loads this again on pages that have it. Its state is per page.
  if (window.YanMacApi) return;

  const DEFAULT_API_BASE = "https://api.yanylevin.com";
  const TOKEN_URL = "/api/mac-user-token";

  /** @type {Promise<{ apiBase: string }>|null} */
  let configPromise = null;
  /** @type {{ token: string, expiresAt: number }|null} */
  let tokenCache = null;
  /** @type {Promise<string>|null} */
  let tokenInflight = null;
  /*
   * One page is for one account: the first one its session or a token names.
   * Someone can sign in to another account in another tab. Tokens are then for
   * that person, so none is used here, the page closes, and it loads again as
   * them.
   */
  let account = "";
  let accountChanged = false;
  let hadToken = false;
  /** The account that signed in last in this browser. A new one tells the other open tabs to check. */
  const MARK_KEY = "yl-mac-account";
  /** A mark that was checked and could not be replaced. */
  let staleMark = "";
  const RELOADS_KEY = "yl-account-reloads";
  /** @type {Set<(email: string) => void>} */
  const leaveHandlers = new Set();
  /** @type {Set<() => void>} */
  const openStreams = new Set();
  /** @type {unknown} */
  let sessionSeen = null;

  /** @param {string} token */
  function tokenEmail(token) {
    try {
      const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(atob(part)).email;
    } catch {
      return "";
    }
  }

  function readMark() {
    try {
      return localStorage.getItem(MARK_KEY) || "";
    } catch {
      return "";
    }
  }

  /** @param {unknown} raw */
  function noteAccount(raw) {
    const email = String(raw || "").trim().toLowerCase();
    if (!email || accountChanged) return;
    account ||= email;
    if (email !== account) {
      leaveAccount();
      return;
    }
    try {
      if (readMark() !== account) localStorage.setItem(MARK_KEY, account);
    } catch {
      /* private mode, or full */
    }
    const mark = readMark();
    staleMark = mark === account ? "" : mark;
  }

  /** The page's one session answer counts too. It can be older or newer than the first token. */
  function watchSession() {
    const session = /** @type {any} */ (window).__ylSession;
    if (!session || session === sessionSeen) return;
    sessionSeen = session;
    Promise.resolve(session)
      .then(({ ok, data }) => {
        if (ok && data?.authenticated) noteAccount(data.email);
      })
      .catch(() => {});
  }

  function leaveAccount() {
    if (accountChanged) return;
    accountChanged = true;
    tokenCache = null;
    document.documentElement.style.setProperty("display", "none", "important");
    for (const close of [...openStreams]) close();
    for (const fn of leaveHandlers) {
      try {
        fn(account);
      } catch (err) {
        console.error("[mac-api] account change", err);
      }
    }
    try {
      // The session and the token come from one cookie, so a reload settles it.
      // If something else is wrong, stay closed instead of reloading for good.
      const now = Date.now();
      const times = JSON.parse(sessionStorage.getItem(RELOADS_KEY) || "[]").filter(
        (/** @type {number} */ at) => now - at < 60_000
      );
      if (times.length >= 3) return;
      sessionStorage.setItem(RELOADS_KEY, JSON.stringify([...times, now]));
    } catch {
      /* private mode */
    }
    window.location.reload();
  }

  function accountError() {
    const err = new Error("another account signed in");
    /** @type {any} */ (err).status = 401;
    return err;
  }

  const otherSignedIn = () => {
    const mark = readMark();
    return Boolean(account && mark && mark !== account && mark !== staleMark);
  };

  /** Asks for a token only when another account signed in here since. */
  function checkAccount() {
    if (accountChanged || !otherSignedIn()) return;
    // A token on its way can be from before that sign-in.
    Promise.resolve(tokenInflight)
      .catch(() => {})
      .then(getMacToken)
      .catch(() => {});
  }

  window.addEventListener("storage", (event) => {
    if (event.key === MARK_KEY) checkAccount();
  });
  // Back to a page the browser kept, or to a tab it had put to sleep.
  window.addEventListener("pageshow", checkAccount);
  document.addEventListener("visibilitychange", checkAccount);

  /**
   * False once another account signed in, and for anyone but this page's account.
   * @param {string} email
   */
  function onlyAccount(email) {
    return !accountChanged && (!account || account === email);
  }

  /**
   * Called once, right before the page reloads because another account signed
   * in. Keep what was typed here. The argument is the account that typed it.
   * @param {(email: string) => void} fn
   */
  function onAccountLeave(fn) {
    leaveHandlers.add(fn);
  }

  function isLocalHost() {
    const host = window.location.hostname;
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host.endsWith(".local")
    );
  }

  async function loadConfig() {
    if (configPromise) return configPromise;
    configPromise = (async () => {
      if (isLocalHost()) {
        /** @type {any} */ (window).__yanMacApiBase = "http://127.0.0.1:3004";
        return { apiBase: "http://127.0.0.1:3004" };
      }
      let apiBase = DEFAULT_API_BASE;
      try {
        const res = await fetch("/runtime-config.json");
        if (res.ok) {
          const runtime = await res.json();
          if (runtime?.apiBase) apiBase = String(runtime.apiBase);
        }
      } catch {
        /* keep default */
      }
      const resolved = apiBase.replace(/\/$/, "");
      /** @type {any} */ (window).__yanMacApiBase = resolved;
      return { apiBase: resolved };
    })();
    return configPromise;
  }

  async function getMacToken() {
    if (accountChanged) throw accountError();
    watchSession();
    if (otherSignedIn()) tokenCache = null;
    const now = Date.now();
    if (tokenCache?.token && tokenCache.expiresAt > now + 30_000) {
      return tokenCache.token;
    }
    if (tokenInflight) return tokenInflight;

    tokenInflight = (async () => {
      const res = await fetch(TOKEN_URL, {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.token) {
        const err = new Error(data.error || `mac-user-token ${res.status}`);
        /** @type {any} */ (err).status = res.status;
        // Someone who may not use this site signed in, or someone else did and left.
        const other = res.status === 403 || (res.status === 401 && otherSignedIn());
        if (other && hadToken) leaveAccount();
        throw err;
      }
      noteAccount(tokenEmail(data.token));
      if (accountChanged) throw accountError();
      hadToken = true;
      const ttlMs = (Number(data.expiresIn) || 600) * 1000;
      tokenCache = { token: data.token, expiresAt: now + ttlMs };
      return tokenCache.token;
    })().finally(() => {
      tokenInflight = null;
    });

    return tokenInflight;
  }

  function clearMacToken() {
    tokenCache = null;
  }

  /** Sync peek for beforeunload keepalive (may be null). */
  function peekMacToken() {
    const now = Date.now();
    if (tokenCache?.token && tokenCache.expiresAt > now + 5_000) {
      return tokenCache.token;
    }
    return null;
  }

  /**
   * Fire-and-forget POST for page unload (Authorization + keepalive).
   * @param {string} path
   * @param {unknown} body
   */
  function macKeepalivePost(path, body) {
    const token = peekMacToken();
    if (!token) return;
    const base =
      (isLocalHost() ? "http://127.0.0.1:3004" : null) ||
      DEFAULT_API_BASE;
    // Prefer last resolved apiBase from cache if loadConfig already ran
    const apiBase = /** @type {any} */ (window).__yanMacApiBase || base;
    const url = `${String(apiBase).replace(/\/$/, "")}${
      path.startsWith("/") ? path : `/${path}`
    }`;
    try {
      fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body ?? {}),
        keepalive: true,
      }).catch(() => {});
    } catch {
      /* ignore */
    }
  }

  /**
   * @param {string} path e.g. "/api/home/data"
   * @param {RequestInit & { json?: unknown, timeoutMs?: number }} [opts]
   */
  async function macFetch(path, opts = {}) {
    const [{ apiBase }, token] = await Promise.all([loadConfig(), getMacToken()]);
    const url = `${apiBase}${path.startsWith("/") ? path : `/${path}`}`;

    /** @type {Record<string, string>} */
    const headers = {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      ...(opts.headers && typeof opts.headers === "object" && !(opts.headers instanceof Headers)
        ? /** @type {Record<string, string>} */ (opts.headers)
        : {}),
    };

    /** @type {RequestInit} */
    const init = {
      method: opts.method || "GET",
      headers,
      signal: opts.signal || AbortSignal.timeout(opts.timeoutMs || 120_000),
    };

    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.json);
    } else if (opts.body != null) {
      init.body = opts.body;
    }

    let res = await fetch(url, init);
    if (res.status === 401) {
      clearMacToken();
      const retryToken = await getMacToken();
      headers.Authorization = `Bearer ${retryToken}`;
      res = await fetch(url, { ...init, headers });
    }
    return res;
  }

  /** Server pings every 25s. Longer silence means a half-open stream (sleep, Wi-Fi swap). */
  const SSE_SILENT_MS = 60_000;
  /** Back in view after this much silence: reconnect now instead of waiting for the watchdog. */
  const SSE_VISIBLE_STALE_MS = 35_000;

  /**
   * Fetch-based SSE (EventSource cannot set Authorization).
   * onChange gets the parsed `change` payload ({} if it was not JSON). After a
   * reconnect it also fires once with { source: "reconnect" }, since events
   * sent while the stream was down are gone.
   * @param {string} path e.g. "/api/home/events"
   * @param {{ onEvent?: (name: string, data: string) => void, onChange?: (data: Record<string, unknown>) => void, onError?: (err: unknown) => void }} handlers
   * @returns {{ close: () => void, healthy: () => boolean }}
   */
  function subscribeEvents(path, handlers = {}) {
    let closed = false;
    let retry = 0;
    /** @type {AbortController|null} */
    let ac = null;
    let streaming = false;
    let everConnected = false;
    let lastByteAt = 0;
    /** Set when this side aborted on purpose to reconnect. */
    let kicked = false;
    let retryTimer = 0;
    if (accountChanged) return { close: () => {}, healthy: () => false };

    const reconnectNow = () => {
      if (closed) return;
      if (streaming) {
        kicked = true;
        try {
          ac?.abort();
        } catch {
          /* ignore */
        }
        return;
      }
      if (retryTimer) {
        window.clearTimeout(retryTimer);
        retryTimer = 0;
        connect();
      }
    };

    const watchdog = window.setInterval(() => {
      if (streaming && Date.now() - lastByteAt > SSE_SILENT_MS) reconnectNow();
    }, 10_000);

    const onVisible = () => {
      if (document.visibilityState === "hidden") return;
      if (!streaming || Date.now() - lastByteAt > SSE_VISIBLE_STALE_MS) reconnectNow();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconnectNow);

    const close = () => {
      closed = true;
      openStreams.delete(close);
      window.clearInterval(watchdog);
      window.clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconnectNow);
      try {
        ac?.abort();
      } catch {
        /* ignore */
      }
    };

    openStreams.add(close);

    const connect = async () => {
      if (closed) return;
      retryTimer = 0;
      kicked = false;
      ac = new AbortController();
      try {
        const [{ apiBase }, token] = await Promise.all([loadConfig(), getMacToken()]);
        const url = `${apiBase}${path.startsWith("/") ? path : `/${path}`}`;
        const res = await fetch(url, {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${token}`,
          },
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          if (res.status === 401) clearMacToken();
          throw new Error(`SSE ${res.status}`);
        }
        retry = 0;
        streaming = true;
        lastByteAt = Date.now();
        if (everConnected) {
          try {
            handlers.onChange?.({ source: "reconnect" });
          } catch (err) {
            handlers.onError?.(err);
          }
        }
        everConnected = true;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;
          lastByteAt = Date.now();
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split("\n\n");
          buffer = parts.pop() || "";
          for (const block of parts) {
            let eventName = "message";
            const dataLines = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trim());
              }
            }
            const data = dataLines.join("\n");
            handlers.onEvent?.(eventName, data);
            if (eventName === "change") {
              let payload = {};
              try {
                const parsed = JSON.parse(data || "{}");
                if (parsed && typeof parsed === "object") payload = parsed;
              } catch {
                /* not JSON */
              }
              handlers.onChange?.(payload);
            }
          }
        }
      } catch (err) {
        streaming = false;
        if (closed) return;
        if (/** @type {any} */ (err)?.name === "AbortError" && !kicked) return;
        if (!kicked) handlers.onError?.(err);
      }
      streaming = false;
      if (closed) return;
      if (kicked) {
        kicked = false;
        connect();
        return;
      }
      retry = Math.min(retry + 1, 6);
      retryTimer = window.setTimeout(connect, 1500 * retry);
    };

    connect();
    /** Connected and heard from lately, so events can be trusted to arrive. */
    const healthy = () =>
      !closed && streaming && Date.now() - lastByteAt < SSE_VISIBLE_STALE_MS;
    return { close, healthy };
  }

  watchSession();

  window.YanMacApi = {
    loadConfig,
    getMacToken,
    peekMacToken,
    clearMacToken,
    onlyAccount,
    onAccountLeave,
    macFetch,
    macKeepalivePost,
    subscribeEvents,
  };
})();
