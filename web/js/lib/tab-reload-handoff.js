// comfyui-mcp#1001: plain HTTP has no Web Locks. A duplicated tab can
// inherit sessionStorage, so a live page must NEVER publish a reusable ID
// there. Keep a random ticket private until a trusted, final pagehide. A
// reload can redeem it once, only in the departing navigation entry.
const HANDOFF = "comfyui-mcp.panel.reload.v1";
const TICKETS = "tickets";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function takeTicket(page, storage) {
  try {
    const raw = storage.getItem(HANDOFF);
    if (!raw) return null;
    storage.removeItem(HANDOFF);
    const { key, ticket, departed } = JSON.parse(raw);
    const timing = page.performance;
    const nav = timing.getEntriesByType("navigation")[0];
    if (nav?.type !== "reload" || !(nav.unloadEventStart > 0)) return null;
    if (!key || key !== page.navigation.currentEntry.key) return null;
    // The reload must already have started when the previous document
    // handed off. History traversal and copied, old storage do not qualify.
    if (!(departed >= timing.timeOrigin && departed <= timing.timeOrigin + timing.now())) return null;
    if (!Array.isArray(ticket) || ticket.length !== 2 || !Number.isFinite(ticket[0])) return null;
    return typeof ticket[1] === "string" && ticket[1] ? ticket : null;
  } catch {
    return null;
  }
}

// Serialize even simultaneous consumers of the same copied ticket. Never
// publish a result before commit. A blocked/private store costs continuity
// only: the fresh page ID remains valid for this entire page.
function exchange(page, previous, next, fresh) {
  return new Promise((resolve) => {
    const request = page.indexedDB.open(HANDOFF, 1);
    let done = false;
    const finish = (id) => {
      done = true;
      clearTimeout(timer);
      resolve(id);
    };
    const timer = setTimeout(() => finish(null), 750);
    request.onerror = request.onblocked = () => finish(null);
    request.onupgradeneeded = () => request.result.createObjectStore(TICKETS);
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (done) return;
        let id = fresh;
        const tx = db.transaction(TICKETS, "readwrite");
        tx.onabort = () => finish(null);
        tx.oncomplete = () => finish(id);
        const store = tx.objectStore(TICKETS);
        store.delete(page.IDBKeyRange.upperBound([next[0] - WEEK_MS]));
        if (!previous) {
          store.add(id, next);
          return;
        }
        const read = store.get(previous);
        read.onsuccess = () => {
          const value = read.result;
          if (typeof value === "string" && value && !value.includes(":")) id = value;
          store.delete(previous);
          store.add(id, next);
        };
      } catch {
        finish(null);
      } finally {
        db.close();
      }
    };
  });
}

export async function reloadTabId({ page, storage, randomUUID, fresh }) {
  try {
    if (!page || page.top !== page || !storage || !page.navigation?.currentEntry?.key) return fresh;
    const previous = takeTicket(page, storage);
    const ticket = [Date.now(), randomUUID()];
    const id = await exchange(page, previous, ticket, fresh);
    if (!id) return fresh;
    page.addEventListener("pagehide", (event) => {
      // A page in the back/forward cache can become live again.
      if (!event.isTrusted || event.persisted) return;
      try {
        const key = page.navigation.currentEntry?.key;
        const departed = page.performance.timeOrigin + page.performance.now();
        if (key) storage.setItem(HANDOFF, JSON.stringify({ key, ticket, departed }));
      } catch {
        // No handoff, so the next page will use a new ID.
      }
    });
    return id;
  } catch {
    return fresh;
  }
}
