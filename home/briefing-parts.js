/**
 * A Daily Briefing story as HTML, from the `parts` its writer gave it.
 * Each page that shows one brings its own CSS for the [data-part] elements. server/briefing-text.js says what a part is.
 *
 *   window.briefingParts.html(capsule)   "" when the story is a plain body
 */
(() => {
  const esc = (text) =>
    String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const line = (text) => esc(String(text ?? "").trim()).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const LABEL = { before: "Before", next: "Next" };

  function part(p) {
    if (p?.kind === "figures") {
      const items = (Array.isArray(p.items) ? p.items : []).filter((item) => item?.value);
      if (!items.length) return "";
      return `<dl data-part="figures" data-count="${items.length}">${items
        .map(({ value, label }) => `<div><dt>${esc(value)}</dt><dd>${esc(label)}</dd></div>`)
        .join("")}</dl>`;
    }
    if (!String(p?.text ?? "").trim()) return "";
    if (p.kind === "quote") {
      return `<blockquote data-part="quote"><p>${line(p.text)}</p>${p.by ? `<cite>${esc(p.by)}</cite>` : ""}</blockquote>`;
    }
    if (LABEL[p.kind]) return `<p data-part="${p.kind}"><span data-label>${LABEL[p.kind]}</span> ${line(p.text)}</p>`;
    return p.kind === "lead" || p.kind === "point" ? `<p data-part="${p.kind}">${line(p.text)}</p>` : "";
  }

  window.briefingParts = {
    html: (capsule) => (Array.isArray(capsule?.parts) ? capsule.parts : []).map(part).join(""),
  };
})();
