/**
 * Browser-tab icon for the agent chats. Dots go around the logo while a chat
 * runs, and the logo takes the chat accent while one is unread. With neither,
 * the page's own icon links are back as they were. home/chatbot.js loads this
 * and calls YLTabIcon.set with what its chat list shows.
 */
(() => {
  // A second copy would take the first one's icon for the page's own.
  if (window.YLTabIcon) return;
  /** One lap is DOTS.length steps. */
  const STEP_MS = 250;
  // tab-icon-start: server/chat-tab-icon.test.js runs this block on its own.
  /** Clockwise, in the logo's empty margins, so the logo keeps its size. */
  const DOTS = [
    [90, 17], [204, 18], [235, 64], [235, 118], [235, 172], [22, 234], [17, 172], [17, 110],
  ];
  /** The lit dot, then its tail. */
  const FADE = [1, 0.75, 0.5, 0.35];
  const FADE_REST = 0.25;

  /**
   * @param {string} logo favicon.svg or favicon-dark.svg
   * @param {string} accent empty: keep the logo's own color
   * @param {number} step the lit dot. -1: no dots
   */
  function drawIcon(logo, accent, step) {
    const svg = accent ? logo.replace(/#(?:000|fff)\b/g, accent) : logo;
    if (step < 0) return svg;
    const dots = DOTS.map(([x, y], i) => {
      const behind = (step - i + DOTS.length) % DOTS.length;
      return `<circle class="cls-1" cx="${x}" cy="${y}" r="16" fill="#999" opacity="${FADE[behind] ?? FADE_REST}"/>`;
    });
    // The inner svg fits the dots to an icon of any size. An icon without cls-1 gets gray ones.
    return svg.replace("</svg>", `<svg viewBox="0 0 252 252">${dots.join("")}</svg></svg>`);
  }
  // tab-icon-end

  /** The page's own links, one per color scheme. */
  const links = /** @type {HTMLLinkElement[]} */ ([...document.querySelectorAll('link[rel="icon"]')]);
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");
  // Ardia shows a globe between SVG icons, and when two links match. One PNG link does not flicker.
  const live = document.createElement("link");
  live.rel = "icon";
  live.type = "image/png";
  const PNG_PX = 64;
  /** @type {Map<string, Promise<string>>} */
  const logos = new Map();
  /** Drawn icons by logo, accent, and step. */
  /** @type {Map<string, string>} */
  const drawn = new Map();
  let working = false;
  let unread = false;
  let step = 0;
  /** Bumped by every change, so a slow drawing cannot undo a newer one. */
  let turn = 0;
  /** What the clock goes through. */
  /** @type {string[]} */
  let frames = [];
  /** @type {Worker|null} */
  let clock = null;

  /** @param {string} href */
  function loadLogo(href) {
    let logo = logos.get(href);
    if (!logo) {
      logo = fetch(href).then((res) => {
        if (!res.ok) throw new Error(`icon ${res.status}`);
        return res.text();
      });
      logos.set(href, logo);
      logo.catch(() => logos.delete(href));
    }
    return logo;
  }

  /** @param {string} svg @returns {Promise<string>} */
  function toPng(svg) {
    return new Promise((resolve, reject) => {
      const img = new Image(PNG_PX, PNG_PX);
      img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = PNG_PX;
        canvas.getContext("2d")?.drawImage(img, 0, 0, PNG_PX, PNG_PX);
        resolve(canvas.toDataURL("image/png"));
      };
      img.onerror = reject;
      img.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    });
  }

  function show() {
    live.href = frames[step % frames.length];
    if (live.isConnected) return;
    links[0].before(live);
    for (const link of links) link.remove();
  }

  function restore() {
    if (!live.isConnected) return;
    live.before(...links);
    live.remove();
  }

  /** A hidden tab slows the page's own timers to one a minute, but not a worker's. */
  function setClock(on) {
    if (on && !clock) {
      const code = `setInterval(() => postMessage(0), ${STEP_MS})`;
      const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
      clock = new Worker(url);
      URL.revokeObjectURL(url);
      clock.onmessage = () => {
        if (!clock) return;
        step = (step + 1) % DOTS.length;
        show();
      };
    } else if (!on && clock) {
      clock.terminate();
      clock = null;
      step = 0;
    }
  }

  /** Ends the lock below. */
  /** @type {(() => void)|null} */
  let letGo = null;

  /** Chromium freezes a tab after some minutes hidden, but not one that holds a lock. */
  function keepAwake(on) {
    if (on === Boolean(letGo)) return;
    if (!on) {
      letGo?.();
      letGo = null;
      return;
    }
    const held = new Promise((resolve) => {
      letGo = () => resolve(undefined);
    });
    navigator.locks?.request("yl-tab-icon", { mode: "shared" }, () => held).catch(() => {});
  }

  async function sync() {
    const mine = (turn += 1);
    keepAwake(working);
    if (!working) setClock(false);
    if (!working && !unread) {
      restore();
      return;
    }
    const chat = document.getElementById("home-chat");
    const accent =
      unread && chat ? getComputedStyle(chat).getPropertyValue("--chat-orange").trim() : "";
    const own = links.find((link) => window.matchMedia(link.media || "all").matches);
    if (!own) return;
    const steps = !working ? [-1] : still.matches ? [0] : DOTS.map((_, i) => i);
    try {
      const logo = await loadLogo(own.href);
      const next = await Promise.all(
        steps.map(async (at) => {
          const key = `${own.href} ${accent} ${at}`;
          const png = drawn.get(key) || (await toPng(drawIcon(logo, accent, at)));
          drawn.set(key, png);
          return png;
        })
      );
      if (mine !== turn) return;
      frames = next;
      setClock(frames.length > 1);
      show();
    } catch {
      // Offline. The page's own icon stays, and the next change tries again.
    }
  }

  still.addEventListener("change", sync);
  // After theme-orb.js, which sets the page's colors on the same event.
  dark.addEventListener("change", () => window.setTimeout(sync));

  window.YLTabIcon = {
    /** @param {{ working: boolean, unread: boolean }} next */
    set(next) {
      if (next.working === working && next.unread === unread) return;
      working = next.working;
      unread = next.unread;
      sync();
    },
  };
})();
