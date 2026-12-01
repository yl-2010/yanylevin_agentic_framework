/**
 * Shared names and the old printout HTML helper.
 *
 * The morning study job does not call Graph and does not open the
 * "AP Study 2026-27" OneNote notebook. Packets, grades, and pace notes
 * live in the Write notebook of the same name. Class syllabi are read
 * from the class notebooks in ap-study.js, not from here.
 */

export const AP_NOTEBOOK_NAME = "AP Study 2026-27";
export const PAGE_W = 816;
export const PAGE_H = 1056;
export const PAGE_LEFT = 48;
export const PAGE_TOP = 96;
export const PAGE_GAP = 48;
export const SIDE_LEFT = PAGE_LEFT + PAGE_W + 48;

/**
 * @param {number} index zero-based page index
 */
export function pageSlot(index) {
  return { left: PAGE_LEFT, top: PAGE_TOP + index * (PAGE_H + PAGE_GAP), width: PAGE_W, height: PAGE_H };
}

/**
 * @param {string} s
 */
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * @param {{ title: string, pageCount: number, pdfName?: string, sideHtml?: string, partPrefix?: string }} opts
 */
export function buildPrintoutPageHtml(opts) {
  const prefix = opts.partPrefix || "page";
  const imgs = [];
  for (let i = 0; i < opts.pageCount; i++) {
    const slot = pageSlot(i);
    imgs.push(
      `<img src="name:${prefix}${i + 1}" alt="${esc(`${prefix} ${i + 1}`)}" width="${slot.width}" height="${slot.height}" style="position:absolute;left:${slot.left}px;top:${slot.top}px" />`
    );
  }
  const below = pageSlot(opts.pageCount).top;
  const pdf = opts.pdfName
    ? `<div style="position:absolute;left:${PAGE_LEFT}px;top:${below}px;width:${PAGE_W}px"><p>PDF copy</p><object data-attachment="${esc(opts.pdfName)}" data="name:pdf" type="application/pdf" /></div>`
    : "";
  const side = opts.sideHtml
    ? `<div style="position:absolute;left:${SIDE_LEFT}px;top:${PAGE_TOP}px;width:440px">${opts.sideHtml}</div>`
    : "";
  return `<!DOCTYPE html><html><head><title>${esc(opts.title)}</title><meta name="created" content="${new Date().toISOString()}" /></head><body data-absolute-enabled="true">${imgs.join("")}${side}${pdf}</body></html>`;
}

/**
 * Month section name, e.g. "Nov 2026".
 * @param {string} dateKey YYYY-MM-DD
 */
export function monthSectionName(dateKey) {
  const [y, m] = dateKey.split("-").map(Number);
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[m - 1]} ${y}`;
}

/**
 * Page GUID from a stored OneNote client or web link. Parsing only.
 * Does not open the notebook.
 * @param {{ clientUrl?: string, webUrl?: string }} row
 */
export function stablePageId(row) {
  const client = String(row?.clientUrl || "").match(/[?&]page-id=([0-9a-f-]{36})/i);
  if (client) return client[1].toLowerCase();
  const web = String(row?.webUrl || "").match(/%7C([0-9a-f-]{36})%2F%29/i);
  return web ? web[1].toLowerCase() : "";
}
