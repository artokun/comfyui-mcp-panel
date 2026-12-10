// ComfyUI-Manager's Content-Type gate, and the request shape that satisfies it.
//
// Manager 3.45 (`_reject_non_json_content_type`) and Manager 4.6
// (`reject_non_json_post`) refuse every state-changing POST whose Content-Type is
// not `application/json`:
//
//   HTTP 400  "Invalid Content-Type for this endpoint. Use application/json."
//
// The gate reads the HEADER only, runs before the handler, and applies with or
// without a body — a cross-origin page can make a browser send a body-less POST
// with no preflight, which is the request it exists to stop. So the body-less
// control routes are gated too: starting and resetting the queue, the two
// queue-update routes, saving a snapshot, and reboot.
//
// The panel attached the header only alongside a JSON body, so those went out
// with none. The reported result, against a remote Manager 4.6: `nodes_install`
// failed with "Manager manager/queue/start: HTTP 400", and every task it had
// already queued sat pending forever behind a start that could never succeed.
//
// Manager's own suite pins the accepted shape — a JSON Content-Type and NO body
// (tests/e2e/test_e2e_csrf.py::test_json_post_without_body_accepted) — so nothing
// is invented to carry the header.

const JSON_CONTENT_TYPE = "application/json";

/**
 * The `headers` / `body` part of a Manager request's fetch init.
 *
 * - GET/HEAD: nothing. The gate is POST-only and a Content-Type on a GET is noise.
 * - Any other method: the JSON Content-Type ALWAYS, plus the serialized body when
 *   there is one.
 *
 * Spread it into the init: `{ method, signal, ...managerRequestInit(method, body) }`.
 */
export function managerRequestInit(method = "GET", body) {
  const m = String(method).toUpperCase();
  if (m === "GET" || m === "HEAD") return {};
  return {
    headers: { "Content-Type": JSON_CONTENT_TYPE },
    ...(body ? { body: JSON.stringify(body) } : {}),
  };
}
