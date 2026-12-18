// ==UserScript==
// @name        AetherDownloader for Pixiv
// @namespace   https://github.com/WimpyWasp/aether-downloader
// @version     1.2.0
// @description Original-quality Pixiv archiving through the local aetherd companion: artworks, users, bookmarks and searches, ugoira ZIP + frames, hover preview.
// @match       https://www.pixiv.net/*
// @connect     127.0.0.1
// @grant       GM_xmlhttpRequest
// @grant       GM_getValue
// @grant       GM_setValue
// @grant       GM_addValueChangeListener
// @grant       GM_removeValueChangeListener
// @grant       GM_registerMenuCommand
// @grant       GM_info
// @grant       window.onurlchange
// @run-at      document-idle
// @noframes
// @sandbox     DOM
// @updateURL   https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-pixiv.meta.js
// @downloadURL https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-pixiv.user.js
// @supportURL  https://github.com/WimpyWasp/aether-downloader/issues
// ==/UserScript==

(function() {
  "use strict";
  class GmRequestError extends Error {
    kind;
    constructor(kind, message) {
      super(message);
      this.name = "GmRequestError";
      this.kind = kind;
    }
  }
  function parseHeaders(raw) {
    const out = {};
    for (const line of raw.split(/\r?\n/)) {
      const i = line.indexOf(":");
      if (i <= 0) continue;
      out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    return out;
  }
  function gmRequest(req) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let handle;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onSignal);
        fn();
      };
      const fail = (kind, msg) => finish(() => reject(new GmRequestError(kind, msg)));
      const abortHandle = () => {
        try {
          handle?.abort();
        } catch {
        }
      };
      const onSignal = () => {
        fail("abort", "aborted");
        abortHandle();
      };
      const timer = setTimeout(() => {
        fail("timeout", `deadline ${req.timeoutMs} ms exceeded`);
        abortHandle();
      }, req.timeoutMs);
      if (req.signal?.aborted) {
        onSignal();
        return;
      }
      req.signal?.addEventListener("abort", onSignal, { once: true });
      try {
        handle = GM_xmlhttpRequest({
          method: req.method,
          url: req.url,
          headers: req.headers ?? {},
          ...req.body !== void 0 ? { data: req.body } : {},
          anonymous: true,
          redirect: "error",
          timeout: req.timeoutMs,
          onload: (r) => finish(
            () => resolve({
              status: r.status,
              headers: parseHeaders(r.responseHeaders ?? ""),
              text: typeof r.responseText === "string" ? r.responseText : "",
              finalUrl: r.finalUrl ?? req.url
            })
          ),
          onerror: () => fail("network", "network error"),
          onabort: () => fail("abort", "aborted"),
          ontimeout: () => fail("timeout", "timeout")
        });
      } catch (err) {
        fail("network", err instanceof Error ? err.message : String(err));
      }
    });
  }
  function getValue(key, fallback) {
    return GM_getValue(key, fallback);
  }
  function setValue(key, value) {
    GM_setValue(key, value);
  }
  function addValueChangeListener(key, cb) {
    return GM_addValueChangeListener(
      key,
      (name, oldValue, newValue, remote) => cb(name, oldValue, newValue, remote)
    );
  }
  function removeValueChangeListener(id) {
    GM_removeValueChangeListener(id);
  }
  function registerMenuCommand(caption, fn) {
    GM_registerMenuCommand(caption, () => fn());
  }
  function getScriptInfo() {
    const info = typeof GM_info === "object" && GM_info ? GM_info : void 0;
    return {
      version: info?.script?.version ?? "0.0.0",
      handler: info?.scriptHandler ?? "unknown",
      handlerVersion: info?.version ?? ""
    };
  }
  function onUrlChange(cb) {
    const w = window;
    if (w.onurlchange !== null) return null;
    const handler = (e) => cb(e.url ?? location.href);
    window.addEventListener("urlchange", handler);
    return () => window.removeEventListener("urlchange", handler);
  }
  const ACTIVITY_KEY = "activity";
  const DETAIL_MAX = 300;
  function sanitizeDetail(s, max = DETAIL_MAX) {
    let out = s.replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g, (raw) => {
      let trail = "";
      while (raw && ".,;:)]}".includes(raw[raw.length - 1])) {
        trail = raw[raw.length - 1] + trail;
        raw = raw.slice(0, -1);
      }
      try {
        const u = new URL(raw);
        return `${u.protocol}//${u.host}${u.pathname}${trail}`;
      } catch {
        return `${raw.split("://")[0]}://<invalid>${trail}`;
      }
    });
    out = out.replace(/([a-zA-Z]:[\\/]+(?:users|documents and settings)[\\/]+)[^\\/\s"']+/gi, "$1<user>");
    out = out.replace(/(\/(?:home|Users)\/)[^/\s"']+/g, "$1<user>");
    return out.length > max ? `${out.slice(0, max - 1)}…` : out;
  }
  function load() {
    const v = getValue(ACTIVITY_KEY, null);
    return Array.isArray(v) ? v : [];
  }
  let seq = 0;
  class ActivityLog {
    constructor(site, now = Date.now) {
      this.site = site;
      this.now = now;
    }
    /** Newest last. */
    list() {
      return load();
    }
    get(id) {
      return load().find((e) => e.id === id);
    }
    add(e) {
      const t = this.now();
      const id = `${t.toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const entry = { id, t, site: this.site, ...clean(e) };
      const all = load();
      all.push(entry);
      setValue(ACTIVITY_KEY, all.slice(-200));
      return id;
    }
    /** Read-modify-write of the current stored list (other tabs may have written). */
    update(id, patch) {
      const all = load();
      const i = all.findIndex((e) => e.id === id);
      if (i < 0) return;
      all[i] = { ...all[i], ...clean(patch), u: this.now() };
      setValue(ACTIVITY_KEY, all);
    }
    clear() {
      setValue(ACTIVITY_KEY, []);
    }
    /** Plain-text export for Copy (newest first). */
    text() {
      return load().slice().reverse().map(formatEntry).join("\n");
    }
  }
  function formatEntry(e) {
    const when = new Date(e.t).toISOString().replace("T", " ").slice(0, 19);
    const parts = [when, e.site, `#${e.workId}`, e.action, e.outcome];
    if (e.jobId) parts.push(`job ${e.jobId.slice(0, 8)}`);
    if (e.code) parts.push(e.code);
    let line = parts.join(" · ");
    if (e.detail) line += ` — ${e.detail}`;
    return line;
  }
  function clean(e) {
    const out = { ...e };
    if (out.detail !== void 0) out.detail = sanitizeDetail(String(out.detail));
    if (out.code !== void 0) out.code = sanitizeDetail(String(out.code), 64);
    if (out.workId !== void 0) out.workId = String(out.workId).slice(0, 32);
    return out;
  }
  class CollectionControl {
    controller = new AbortController();
    signal = this.controller.signal;
    paused = null;
    release;
    pause() {
      this.paused ??= new Promise((resolve) => this.release = resolve);
    }
    resume() {
      this.paused = null;
      this.release?.();
      this.release = void 0;
    }
    cancel() {
      this.controller.abort();
      this.resume();
    }
    checkpoint = async () => {
      while (this.paused) await this.paused;
      this.signal.throwIfAborted();
    };
  }
  const DAEMON_API_VERSION = 1;
  const MIN_DAEMON = "1.1.0";
  const MAX_WORKS_PER_CHUNK = 25;
  const MAX_BATCH_BYTES = 200 * 1024;
  const utf8 = new TextEncoder();
  const bytes = (value) => utf8.encode(JSON.stringify(value)).length;
  function packWorks(works, envelope) {
    let size = bytes({ works: [], ...envelope });
    const batch = [];
    for (const work of works) {
      size += bytes(work) + (batch.length ? 1 : 0);
      if (size > MAX_BATCH_BYTES) {
        if (!batch.length) throw new RangeError(`Work ${work.workId} exceeds the 200 KiB request limit.`);
        break;
      }
      batch.push(work);
      if (batch.length === MAX_WORKS_PER_CHUNK) break;
    }
    return batch;
  }
  const STATE_LABEL = {
    unpaired: "Not paired",
    sleeping: "Asleep",
    waking: "Waking…",
    starting: "Starting…",
    ready: "Ready",
    auth_error: "Token rejected — re-pair",
    version_mismatch: "Version mismatch — update",
    unreachable: "Not installed or failed to start"
  };
  class DaemonError extends Error {
    constructor(kind, message, status = 0, body = null) {
      super(message);
      this.kind = kind;
      this.status = status;
      this.body = body;
      this.name = "DaemonError";
    }
    get code() {
      return this.body?.error ?? "";
    }
    /** The daemon went away: offer "Wake & Retry" (never wake from a timer). */
    get needsWake() {
      return this.kind === "asleep" || this.kind === "draining";
    }
  }
  function hashKey(s) {
    let h2 = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h2 ^= s.charCodeAt(i);
      h2 = Math.imul(h2, 16777619);
    }
    return (h2 >>> 0).toString(36);
  }
  const PING_TIMEOUT_MS = 1500;
  const API_TIMEOUT_MS = 1e4;
  const IDLE_HEADER = "x-aether-idle-remaining";
  const LEGACY_IDLE_MS = 15 * 6e4;
  const IDLE_MARGIN_MS = 6e4;
  function isPassivePath(method, path) {
    return method === "GET" && (path === "/v1/jobs" || path.startsWith("/v1/jobs?"));
  }
  class DaemonClient {
    constructor(site, config, transport = gmRequest, now = () => Date.now()) {
      this.site = site;
      this.config = config;
      this.transport = transport;
      this.now = now;
      this.stateValue = config().token ? "sleeping" : "unpaired";
      this.lastPairing = this.pairingKey();
    }
    stateValue;
    listeners = /* @__PURE__ */ new Set();
    pairingListeners = /* @__PURE__ */ new Set();
    pingListeners = /* @__PURE__ */ new Set();
    incarnation = null;
    version = null;
    /**
     * The current token was proven (by /v1/ping) to be a site token for THIS
     * script's site. Until then no API success may promote the state to ready.
     */
    verified = false;
    /** Probe sequence numbers: every ping takes the next one. */
    probeSeq = 0;
    /**
     * Sequence of the newest applied ping result (a pairing change moves it
     * past every probe already sent). A result older than this is not applied.
     */
    lastAppliedSeq = 0;
    activeProbes = 0;
    /** Bumped on pairing change; active probes are counted per pairing. */
    probeEpoch = 0;
    /**
     * Epoch ms after which the daemon may have idle-exited (Infinity: idle
     * shutdown is off; null: unknown). From the daemon's idle header, or for
     * an older daemon without it, LEGACY_IDLE_MS after the last idle-resetting
     * success (or a job poll that saw active jobs, which keep it awake).
     */
    idleDeadlineValue = null;
    /** The current daemon sends the idle header. */
    idleHeaderSeen = false;
    lastPairing;
    pairingKey() {
      const { port, token } = this.config();
      return `${port}
${token}`;
    }
    get state() {
      return this.stateValue;
    }
    get paired() {
      return this.config().token !== "";
    }
    get identityVerified() {
      return this.verified;
    }
    get pairing() {
      const paired = this.paired;
      return {
        paired,
        id: paired ? hashKey(this.pairingKey()) : "",
        identityVerified: this.verified,
        version: this.version,
        incarnation: this.incarnation
      };
    }
    /** Token/port, verification, version or incarnation changed (state may not). */
    onPairing(cb) {
      this.pairingListeners.add(cb);
      return () => this.pairingListeners.delete(cb);
    }
    /** Every accepted ping result, even when the state did not change. */
    onPing(cb) {
      this.pingListeners.add(cb);
      return () => this.pingListeners.delete(cb);
    }
    emitPairing() {
      for (const cb of [...this.pairingListeners]) cb();
    }
    setState(s) {
      if (s === this.stateValue) return;
      this.stateValue = s;
      for (const cb of [...this.listeners]) cb(s);
    }
    onState(cb) {
      this.listeners.add(cb);
      return () => this.listeners.delete(cb);
    }
    get idleDeadline() {
      return this.idleDeadlineValue;
    }
    /**
     * Record the daemon's remaining idle time (ms, or 'off'). Exposed for the
     * response paths below and for tests.
     */
    noteIdleRemaining(v) {
      this.idleHeaderSeen = true;
      this.idleDeadlineValue = v === "off" ? Infinity : this.now() + Math.max(0, v);
    }
    /** Read the idle header; older daemons fall back to activity timing. */
    noteIdle(res, active) {
      const h2 = res.headers[IDLE_HEADER];
      if (h2 === "off") return this.noteIdleRemaining("off");
      if (h2 !== void 0 && /^\d+$/.test(h2)) return this.noteIdleRemaining(Number(h2));
      if (this.idleHeaderSeen) return;
      if (active && res.status >= 200 && res.status < 300) this.idleDeadlineValue = this.now() + LEGACY_IDLE_MS;
    }
    /**
     * The state says ready, but the daemon may have idle-exited since: a click
     * should wake it in the gesture first (a false positive costs one launch
     * of the wake handler, which exits at once when the daemon is up).
     */
    idleStale() {
      if (this.stateValue !== "ready") return false;
      const d = this.idleDeadlineValue;
      if (d === null) return true;
      return this.now() >= d - IDLE_MARGIN_MS;
    }
    /** Call after the token changes (no-op when token and port are unchanged). */
    pairingChanged() {
      const key = this.pairingKey();
      if (key === this.lastPairing) return;
      this.lastPairing = key;
      this.idleDeadlineValue = null;
      this.idleHeaderSeen = false;
      this.verified = false;
      this.version = null;
      this.incarnation = null;
      this.lastAppliedSeq = ++this.probeSeq;
      this.probeEpoch++;
      this.activeProbes = 0;
      if (!this.paired) this.setState("unpaired");
      else if (this.stateValue === "unpaired" || this.stateValue === "auth_error" || this.stateValue === "ready") this.setState("sleeping");
      this.emitPairing();
    }
    url(path) {
      return `http://127.0.0.1:${this.config().port}${path}`;
    }
    /**
     * Authenticated readiness probe. Network error and timeout both mean
     * "asleep"; 401 means re-pair; 503 means starting (or draining → asleep).
     * Unpaired scripts never send it.
     */
    async ping(opts = {}) {
      const { token } = this.config();
      if (!token) {
        this.setState("unpaired");
        return "unpaired";
      }
      const pairing = this.pairingKey();
      const seq2 = ++this.probeSeq;
      const superseded = () => seq2 < this.lastAppliedSeq;
      const yieldToActive = () => !!opts.passive && this.activeProbes > 0;
      const epoch = this.probeEpoch;
      const done = () => {
        if (!opts.passive && epoch === this.probeEpoch) this.activeProbes--;
      };
      if (!opts.passive) this.activeProbes++;
      let res;
      try {
        res = await this.transport({
          method: "GET",
          url: this.url(opts.passive ? "/v1/ping?passive=1" : "/v1/ping"),
          headers: { "X-Aether-Token": token, Accept: "application/json" },
          timeoutMs: opts.timeoutMs ?? PING_TIMEOUT_MS
        });
      } catch (err) {
        done();
        if (pairing !== this.pairingKey() || err instanceof GmRequestError && err.kind === "abort") return this.stateValue;
        if (superseded()) return this.stateValue;
        if (yieldToActive()) return "sleeping";
        if (opts.passive && this.stateValue === "waking") return "sleeping";
        this.lastAppliedSeq = seq2;
        this.setState("sleeping");
        this.firePing("sleeping");
        return "sleeping";
      }
      done();
      if (pairing !== this.pairingKey()) return this.stateValue;
      const { state: next, identity } = this.classifyPing(res);
      if (identity) {
        if (identity.incarnation !== this.incarnation) this.idleHeaderSeen = false;
        this.noteIdle(res, !opts.passive);
      }
      if (superseded()) return this.stateValue;
      if (yieldToActive()) return next;
      if (opts.passive && this.stateValue === "waking" && next === "sleeping") return next;
      this.lastAppliedSeq = seq2;
      if (identity) this.setVerified(true, identity.version, identity.incarnation);
      else this.setVerified(false);
      this.setState(next);
      this.firePing(next);
      return next;
    }
    firePing(s) {
      for (const cb of [...this.pingListeners]) cb(s);
    }
    setVerified(v, version = this.version, incarnation = this.incarnation) {
      if (v === this.verified && version === this.version && incarnation === this.incarnation) return;
      this.verified = v;
      this.version = version;
      this.incarnation = incarnation;
      this.emitPairing();
    }
    /** Pure: maps a ping response to a state and, when verified, its identity. */
    classifyPing(res) {
      const no = (state) => ({ state, identity: null });
      if (res.status === 401) return no("auth_error");
      if (res.status === 503) return no(res.headers["x-aether-state"] === "draining" ? "sleeping" : "starting");
      if (res.status !== 200) return no("unreachable");
      let body;
      try {
        body = JSON.parse(res.text);
      } catch {
        return no("unreachable");
      }
      if (body.api !== DAEMON_API_VERSION) return no("version_mismatch");
      if (typeof body.site !== "string" || body.site === "" || body.site !== this.site) return no("auth_error");
      return { state: body.ready ? "ready" : "starting", identity: { version: body.version ?? null, incarnation: body.incarnation ?? null } };
    }
    /** One authenticated JSON call. Maps transport failures onto the state machine. */
    async call(method, path, body, timeoutMs = API_TIMEOUT_MS) {
      const { token } = this.config();
      if (!token) {
        this.setState("unpaired");
        throw new DaemonError("unpaired", "daemon not paired");
      }
      if (this.stateValue === "auth_error") throw new DaemonError("auth", "token rejected", 401);
      const pairing = this.pairingKey();
      if (!this.verified) {
        const state = await this.ping();
        if (pairing !== this.pairingKey() || state === "auth_error") throw new DaemonError("auth", "token rejected");
        if (state === "version_mismatch") throw new DaemonError("version", "API version mismatch");
        if (state === "starting") throw new DaemonError("starting", "daemon starting");
        if (state !== "ready" || !this.verified) throw new DaemonError("asleep", "daemon asleep");
      }
      const headers = { "X-Aether-Token": token, Accept: "application/json" };
      let data;
      if (body !== void 0) {
        headers["Content-Type"] = "application/json";
        data = JSON.stringify(body);
      }
      let res;
      try {
        res = await this.transport({
          method,
          url: this.url(path),
          headers,
          ...data !== void 0 ? { body: data } : {},
          timeoutMs
        });
      } catch (err) {
        if (pairing !== this.pairingKey()) throw new DaemonError("auth", "pairing changed");
        if (err instanceof GmRequestError && err.kind === "abort") throw err;
        this.setState("sleeping");
        throw new DaemonError("asleep", "daemon asleep");
      }
      if (pairing !== this.pairingKey()) throw new DaemonError("auth", "pairing changed");
      if (res.status !== 401) this.noteIdle(res, !isPassivePath(method, path));
      if (res.status === 401) {
        this.setVerified(false);
        this.setState("auth_error");
        throw new DaemonError("auth", "token rejected", 401);
      }
      if (res.status === 503) {
        if (res.headers["x-aether-state"] === "draining") {
          this.setState("sleeping");
          throw new DaemonError("draining", "daemon shutting down", 503);
        }
        this.setState("starting");
        throw new DaemonError("starting", "daemon starting", 503);
      }
      let parsed = null;
      if (res.text) {
        try {
          parsed = JSON.parse(res.text);
        } catch {
          parsed = null;
        }
      }
      if (res.status < 200 || res.status >= 300) {
        const eb = parsed && typeof parsed === "object" ? parsed : null;
        throw new DaemonError("http", `${method} ${path}: ${res.status} ${eb?.error ?? ""}`.trim(), res.status, eb);
      }
      if (this.stateValue !== "ready" && this.verified) this.setState("ready");
      return parsed;
    }
    /**
     * Passive archive lookup. Sends only when ready with a verified identity;
     * never wakes, never toasts and never sets the state itself. On a network
     * error, 401 or 5xx it sends exactly one passive ping and lets that ping
     * set the state (e.g. "sleeping" after an idle exit).
     */
    async peek(ids) {
      const { token } = this.config();
      if (!token || this.stateValue !== "ready" || !this.verified) return { ok: false, kind: "not_ready" };
      const pairing = this.pairingKey();
      let res;
      try {
        res = await this.transport({
          method: "POST",
          url: this.url("/v1/works/lookup"),
          headers: { "X-Aether-Token": token, Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ ids }),
          timeoutMs: API_TIMEOUT_MS
        });
      } catch {
        if (pairing !== this.pairingKey()) return { ok: false, kind: "stale" };
        await this.ping({ passive: true });
        return { ok: false, kind: "transient" };
      }
      if (pairing !== this.pairingKey()) return { ok: false, kind: "stale" };
      if (res.status === 401) {
        await this.ping({ passive: true });
        return { ok: false, kind: "auth" };
      }
      this.noteIdle(res, false);
      if (res.status === 404) return { ok: false, kind: "unsupported" };
      if (res.status === 422) return { ok: false, kind: "invalid" };
      if (res.status >= 500) {
        await this.ping({ passive: true });
        return { ok: false, kind: "transient" };
      }
      if (res.status !== 200) return { ok: false, kind: "transient" };
      try {
        const body = JSON.parse(res.text);
        if (!body || typeof body.works !== "object" || body.works === null) return { ok: false, kind: "transient" };
        return { ok: true, works: body.works };
      } catch {
        return { ok: false, kind: "transient" };
      }
    }
    // ─── Endpoints ──────────────────────────────────────────────────
    capabilities() {
      return this.call("GET", "/v1/capabilities");
    }
    async plan({ works, options }) {
      return this.call("POST", "/v1/plan", { works: packWorks(works, { options }), options });
    }
    createJob(id, req) {
      return this.call("PUT", `/v1/jobs/${encodeURIComponent(id)}`, req);
    }
    putChunk(id, seq2, req) {
      return this.call("PUT", `/v1/jobs/${encodeURIComponent(id)}/chunks/${seq2}`, req);
    }
    action(id, req) {
      return this.call("POST", `/v1/jobs/${encodeURIComponent(id)}/actions`, req);
    }
    async listJobs(since) {
      const r = await this.call("GET", `/v1/jobs?since=${since}`, void 0, 5e3);
      if (!this.idleHeaderSeen && r?.jobs?.some((j) => !j.canceled && (j.status === "collecting" || j.status === "running"))) {
        this.idleDeadlineValue = this.now() + LEGACY_IDLE_MS;
      }
      return r;
    }
    getJob(id, summary = false) {
      return this.call("GET", `/v1/jobs/${encodeURIComponent(id)}${summary ? "?summary=1" : ""}`);
    }
    getTemplates() {
      return this.call("GET", "/v1/settings/templates");
    }
    putTemplate(folder) {
      return this.call("PUT", "/v1/settings/templates", { folder });
    }
    resetTemplate() {
      return this.call("PUT", "/v1/settings/templates", { folder: "", reset: true });
    }
  }
  const POLL_INTERVAL_MS = 1e3;
  function isActiveJob(j) {
    return !j.canceled && (j.status === "collecting" || j.status === "running");
  }
  class JobPoller {
    constructor(client, opts) {
      this.client = client;
      this.opts = opts;
      this.interval = opts.intervalMs ?? POLL_INTERVAL_MS;
    }
    since = 0;
    incarnation = null;
    /** The since=0 round continues over `more` pages. */
    replayMore = false;
    jobs = /* @__PURE__ */ new Map();
    timer = null;
    inFlight = false;
    /** A refresh was requested while a round was in flight: run one more. */
    queued = false;
    running = false;
    interval;
    onVisibility = () => {
      if (!this.running) return;
      if (document.hidden) this.clearTimer();
      else void this.tick();
    };
    /**
     * Start (or nudge) polling: call after creating a job or any action. A nudge
     * during an in-flight round queues exactly one follow-up round, so a stale
     * response (e.g. "nothing active") can never stop polling for a new job.
     */
    start() {
      if (!this.running) {
        this.running = true;
        document.addEventListener("visibilitychange", this.onVisibility);
      }
      if (this.inFlight) {
        this.queued = true;
        return;
      }
      this.clearTimer();
      if (!document.hidden) void this.tick();
    }
    /** Alias of start(): request a fresh round now (queued if one is in flight). */
    refresh() {
      this.start();
    }
    nudge() {
      this.start();
    }
    stop() {
      this.running = false;
      this.queued = false;
      this.clearTimer();
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    get active() {
      return this.running;
    }
    get currentSince() {
      return this.since;
    }
    snapshot() {
      return [...this.jobs.values()];
    }
    job(id) {
      return this.jobs.get(id);
    }
    clearTimer() {
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = null;
    }
    schedule(delay = this.interval) {
      this.clearTimer();
      if (!this.running || document.hidden) return;
      this.timer = setTimeout(() => void this.tick(), delay);
    }
    /** One poll round. Exposed for tests; normally driven by start(). */
    async tick() {
      if (!this.running) return;
      if (this.inFlight) {
        this.queued = true;
        return;
      }
      this.inFlight = true;
      let again = false;
      try {
        const replay = this.since === 0 || this.replayMore;
        const res = await this.client.listJobs(this.since);
        if (this.incarnation !== null && res.incarnation !== this.incarnation) {
          this.incarnation = res.incarnation;
          this.since = 0;
          this.replayMore = false;
          again = true;
        } else {
          this.incarnation = res.incarnation;
          for (const j of res.jobs) this.jobs.set(j.id, j);
          this.since = Math.max(this.since, res.rev);
          if (res.more) again = true;
          this.replayMore = replay && !!res.more;
          if (res.jobs.length) this.opts.onJobs(res.jobs, { replay });
        }
      } catch (err) {
        this.inFlight = false;
        if (err instanceof DaemonError && (err.needsWake || err.kind === "auth")) {
          this.stop();
          if (err.needsWake) this.opts.onAsleep?.(err);
          return;
        }
        this.schedule(this.interval * 3);
        return;
      }
      this.inFlight = false;
      const queued = this.queued;
      this.queued = false;
      const anyActive = [...this.jobs.values()].some(isActiveJob) || (this.opts.keepAlive?.() ?? false);
      if (again || queued) this.schedule(0);
      else if (anyActive) this.schedule();
      else this.stop();
    }
  }
  const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;
  function parseSemver(v) {
    const m = v ? SEMVER.exec(v) : null;
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }
  function isKnownOlder(v, min) {
    const a = parseSemver(v);
    const b = parseSemver(min);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
    return false;
  }
  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(abortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  function abortError() {
    const e = new Error("aborted");
    e.name = "AbortError";
    return e;
  }
  function isAbortError(e) {
    return e instanceof Error && e.name === "AbortError";
  }
  function uuid() {
    return crypto.randomUUID().toLowerCase();
  }
  function isEditableTarget(t) {
    if (!(t instanceof Element)) return false;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
    const el = t;
    return el.isContentEditable || el.closest('[contenteditable=""],[contenteditable="true"]') !== null;
  }
  function isPlainShortcut(e) {
    if (e.isComposing || e.repeat) return false;
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    return !isEditableTarget(e.composedPath()[0] ?? e.target);
  }
  function waitFor(find, signal, timeoutMs = 1e4) {
    const first = find();
    if (first) return Promise.resolve(first);
    return new Promise((resolve) => {
      const done = (v) => {
        obs.disconnect();
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      };
      const onAbort = () => done(null);
      const obs = new MutationObserver(() => {
        const v = find();
        if (v) done(v);
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
      const timer = setTimeout(() => done(null), timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  const ACTIVE_JOB_KEY = "activeJob";
  function gmJobStore(key = ACTIVE_JOB_KEY) {
    return {
      load: () => getValue(key, null),
      save: (job) => setValue(key, job),
      clear: () => setValue(key, null)
    };
  }
  function clearMatchingJob(store, id) {
    if (store.load()?.id === id) store.clear();
  }
  class CollectingJobExistsError extends Error {
    constructor(jobId) {
      super(`another collection is still open (${jobId})`);
      this.jobId = jobId;
      this.name = "CollectingJobExistsError";
    }
  }
  class JobSubmitter {
    constructor(client, store = null, newId = uuid, checkpoint) {
      this.client = client;
      this.store = store;
      this.newId = newId;
      this.checkpoint = checkpoint;
    }
    pending = [];
    cursor = void 0;
    inflight = null;
    job = null;
    created = false;
    persist = false;
    recovered = false;
    get id() {
      return this.job?.id ?? null;
    }
    get nextSeq() {
      return this.job?.nextSeq ?? 0;
    }
    /** Allocate once, including when the first create response is lost. */
    async begin(opts) {
      if (this.job) {
        await this.ensureCreated();
        return this.job.id;
      }
      const job = {
        id: this.newId(),
        site: this.client.site,
        kind: opts.kind,
        source: structuredClone(opts.source ?? null),
        options: { ...opts.options },
        nextSeq: 0,
        cursor: null,
        sealed: false,
        createdAt: Date.now()
      };
      this.job = job;
      this.persist = !!opts.persist;
      await this.ensureCreated();
      return job.id;
    }
    /** Re-attach to a persisted (crashed/reloaded) collection. */
    resume(job) {
      this.job = { ...job };
      this.recovered = true;
      this.created = true;
    }
    /** Idempotent: replays the same PUT (same id and body) until it succeeds. */
    async ensureCreated() {
      if (this.created) return;
      const job = this.require();
      const options = job.options ?? {};
      try {
        const result = await this.client.createJob(job.id, {
          site: job.site,
          kind: job.kind,
          ...job.source !== null ? { source: job.source } : {},
          options
        });
        if (result.job.sealed || result.job.canceled) throw new Error("This job is already closed.");
        this.created = true;
        if (this.persist) this.store?.save(job);
      } catch (err) {
        if (err instanceof DaemonError && err.status === 409 && err.code === "collecting_job_exists") {
          this.job = null;
          throw new CollectingJobExistsError(String(err.body?.["jobId"] ?? ""));
        }
        throw err;
      }
    }
    require() {
      if (!this.job) throw new Error("no job");
      return this.job;
    }
    /** Works queued locally but not yet acknowledged by the daemon. */
    get buffered() {
      return this.pending.length;
    }
    /**
     * Queue works (with the collector cursor reached after them) and send every
     * full chunk. If a send fails the works stay buffered: call drain() to retry
     * the same seq with the same bytes — never add() the same works again.
     */
    async add(works, cursor) {
      this.pending.push(...works);
      if (cursor !== void 0) this.cursor = cursor;
      return this.drain();
    }
    /** A full batch can hit either limit. Retry the exact in-flight body first. */
    async drain() {
      const receipts = [];
      while (this.pending.length) {
        const body = this.inflight?.body ?? this.batch();
        if (!this.inflight && body.works.length < MAX_WORKS_PER_CHUNK && body.works.length === this.pending.length) break;
        receipts.push(await this.sendChunk(body));
      }
      return receipts;
    }
    batch() {
      const envelope = this.cursor === void 0 ? {} : { cursor: this.cursor };
      return { works: packWorks(this.pending, envelope), ...envelope };
    }
    async flush() {
      const receipts = await this.drain();
      return this.pending.length ? this.sendChunk(this.batch()) : receipts.at(-1) ?? null;
    }
    async sendChunk(batch) {
      const job = this.require();
      this.inflight ??= { seq: job.nextSeq, body: structuredClone(batch) };
      const { seq: seq2, body } = this.inflight;
      await this.checkpoint?.();
      const receipt = await this.client.putChunk(job.id, seq2, body);
      this.inflight = null;
      this.pending.splice(0, body.works.length);
      job.nextSeq = seq2 + 1;
      if (body.cursor !== void 0) job.cursor = body.cursor;
      if (this.store?.load()?.id === job.id) this.store.save(job);
      return receipt;
    }
    /**
     * Cancel an empty local job. For recovery, even an empty seal must check
     * for unexpected receipts from another tab.
     */
    async seal() {
      await this.flush();
      await this.checkpoint?.();
      const job = this.require();
      if (!this.recovered && job.nextSeq === 0) {
        return this.act("cancel");
      }
      const finalSeq = job.nextSeq - 1;
      const res = await this.client.action(job.id, { opId: `seal-${finalSeq}-${job.id.slice(0, 8)}`, action: "seal", finalSeq });
      job.sealed = true;
      this.finish();
      return res;
    }
    finish() {
      const job = this.require();
      if (this.store) clearMatchingJob(this.store, job.id);
    }
    /** pause / resume / cancel / retry_missing with a fresh op id. */
    async act(action) {
      const job = this.require();
      const result = await this.client.action(job.id, { opId: uuid(), action });
      if (action === "cancel") this.finish();
      return result;
    }
  }
  function jobAction(client, jobId, action) {
    return client.action(jobId, { opId: uuid(), action });
  }
  const WAKE_URL = "aether://wake";
  const WAKE_BUDGET_MS = 1e4;
  const WAKE_POLL_MS = 150;
  function triggerWakeSync(root) {
    let a = root.querySelector("a[data-aether-wake]");
    if (!a) {
      a = document.createElement("a");
      a.href = WAKE_URL;
      a.dataset["aetherWake"] = "";
      a.setAttribute("aria-hidden", "true");
      a.tabIndex = -1;
      a.hidden = true;
      root.appendChild(a);
    }
    a.click();
  }
  async function waitUntilReady(client, opts = {}) {
    const budget = opts.budgetMs ?? WAKE_BUDGET_MS;
    const interval = opts.intervalMs ?? WAKE_POLL_MS;
    const now = opts.now ?? Date.now;
    const wait = opts.wait ?? ((ms) => sleep(ms));
    const deadline = now() + budget;
    for (; ; ) {
      const left = deadline - now();
      if (left <= 0) break;
      const s = await client.ping({ timeoutMs: Math.min(1500, Math.max(200, left)) });
      if (s === "ready") {
        client.setState("ready");
        return s;
      }
      if (s === "auth_error" || s === "version_mismatch" || s === "unpaired") return s;
      client.setState(s === "starting" ? "starting" : "waking");
      opts.onProgress?.(client.state);
      if (deadline - now() <= 0) break;
      await wait(interval);
    }
    client.setState("unreachable");
    return "unreachable";
  }
  const wakes = /* @__PURE__ */ new WeakMap();
  function sharedWait(client, opts) {
    let p = wakes.get(client);
    if (!p) {
      p = waitUntilReady(client, opts).finally(() => wakes.delete(client));
      wakes.set(client, p);
    }
    return p;
  }
  function runWithDaemon(client, root, opts, task) {
    const s = client.state;
    if (s === "unpaired" || s === "auth_error") {
      opts.onOutcome?.(s);
      opts.onNeedsPairing();
      return Promise.resolve(void 0);
    }
    let ready;
    const stale = s === "ready" && client.idleStale();
    if ((s === "sleeping" || s === "unreachable" || stale) && !wakes.has(client)) {
      triggerWakeSync(root);
      client.setState("waking");
      ready = sharedWait(client, opts);
    } else if (s === "waking" || s === "starting" || s === "sleeping" || s === "unreachable" || stale) {
      ready = sharedWait(client, opts);
    } else if (s === "version_mismatch") {
      ready = Promise.resolve("version_mismatch");
    } else {
      ready = Promise.resolve("ready");
    }
    return ready.then((o) => {
      opts.onOutcome?.(o);
      if (o === "auth_error" || o === "unpaired") opts.onNeedsPairing();
      return o === "ready" ? task() : void 0;
    });
  }
  class RateLimitedError extends Error {
    constructor(until) {
      super("rate limited (HTTP 429)");
      this.until = until;
      this.name = "RateLimitedError";
    }
  }
  async function siteFetch(url, limiter, signal, accept = "text/html") {
    await limiter.acquire(signal);
    const res = await fetch(url, {
      credentials: "include",
      headers: { Accept: accept },
      ...signal ? { signal } : {}
    });
    if (res.status === 429) throw new RateLimitedError(limiter.noteTooManyRequests(res.headers.get("Retry-After")));
    return { status: res.status, url: res.url || url, redirected: res.redirected, text: await res.text(), headers: res.headers };
  }
  const SETTINGS_SCHEMA_VERSION = 1;
  const SETTINGS_KEY = "settings";
  const DEFAULT_DAEMON_PORT = 17841;
  const BASE_DEFAULTS = {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    daemonPort: DEFAULT_DAEMON_PORT,
    daemonToken: "",
    maxPages: 1,
    previewEnabled: true,
    previewDelay: 400,
    previewMaxHeight: 85,
    previewMaxWidth: 50,
    badgesEnabled: true
  };
  function int(v, def, min, max) {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number.parseInt(v, 10) : Number.NaN;
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  }
  function normalizeSettings(raw, defaults) {
    const r = raw && typeof raw === "object" ? raw : {};
    const token = typeof r["daemonToken"] === "string" ? r["daemonToken"].trim() : defaults.daemonToken;
    return {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      daemonPort: int(r["daemonPort"], defaults.daemonPort, 1024, 65535),
      daemonToken: /^[\x21-\x7e]{0,256}$/.test(token) ? token : "",
      maxPages: int(r["maxPages"], defaults.maxPages, 1, 50),
      previewEnabled: typeof r["previewEnabled"] === "boolean" ? r["previewEnabled"] : defaults.previewEnabled,
      previewDelay: int(r["previewDelay"], defaults.previewDelay, 0, 3e3),
      previewMaxHeight: int(r["previewMaxHeight"], defaults.previewMaxHeight, 20, 100),
      previewMaxWidth: int(r["previewMaxWidth"], defaults.previewMaxWidth, 20, 100),
      badgesEnabled: typeof r["badgesEnabled"] === "boolean" ? r["badgesEnabled"] : defaults.badgesEnabled
    };
  }
  class SettingsStore {
    constructor(defaults = BASE_DEFAULTS) {
      this.defaults = defaults;
      this.current = normalizeSettings(getValue(SETTINGS_KEY, null), defaults);
    }
    current;
    listeners = /* @__PURE__ */ new Set();
    listenerId = null;
    get() {
      return this.current;
    }
    update(patch) {
      this.current = normalizeSettings({ ...this.current, ...patch }, this.defaults);
      setValue(SETTINGS_KEY, this.current);
      this.emit(false);
      return this.current;
    }
    /** Subscribe to local and cross-tab changes. The GM listener lives only while someone listens. */
    subscribe(cb) {
      this.listeners.add(cb);
      if (this.listenerId === null) {
        this.listenerId = addValueChangeListener(SETTINGS_KEY, (_k, _old, next, remote) => {
          if (!remote) return;
          this.current = normalizeSettings(next, this.defaults);
          this.emit(true);
        });
      }
      return () => {
        this.listeners.delete(cb);
        if (this.listeners.size === 0 && this.listenerId !== null) {
          removeValueChangeListener(this.listenerId);
          this.listenerId = null;
        }
      };
    }
    emit(remote) {
      for (const cb of [...this.listeners]) {
        try {
          cb(this.current, remote);
        } catch (err) {
          console.error("[Aether] settings listener", err);
        }
      }
    }
  }
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === void 0 || v === false) continue;
      if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className = String(v);
      else if (v === true) el.setAttribute(k, "");
      else el.setAttribute(k, String(v));
    }
    for (const c of children) {
      if (c === null || c === void 0 || c === false) continue;
      el.append(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return el;
  }
  function isUserActivation(e, opts = {}) {
    return e.isTrusted || opts.allowUntrustedEvents === true;
  }
  const LATEST_RELEASE_URL = "https://github.com/WimpyWasp/aether-downloader/releases/latest";
  class Dock {
    constructor(root, client, onStatusClick, opts = {}) {
      this.client = client;
      this.opts = opts;
      this.statusLabel = h("span", { class: "dock-label" });
      this.status = h(
        "button",
        { type: "button", class: "dock-status", title: "aetherd: pair / wake" },
        h("i", { class: "dock-dot", "aria-hidden": "true" }),
        this.statusLabel
      );
      this.status.addEventListener("click", () => onStatusClick());
      this.action = h("button", { type: "button", class: "dock-action", hidden: true });
      this.action.addEventListener("click", (e) => {
        if (!isUserActivation(e, this.opts)) return;
        if (!this.onAction) {
          this.onMiss?.();
          return;
        }
        this.onAction(e);
      });
      this.hudSlot = h("div", { class: "dock-hud" });
      this.outdated = h("a", {
        class: "dock-outdated",
        href: LATEST_RELEASE_URL,
        target: "_blank",
        rel: "noopener noreferrer",
        title: `aetherd is older than ${MIN_DAEMON}: download the latest release`
      }, "Daemon outdated");
      this.pill = h("div", { class: "dock-pill" }, this.status, this.action);
      this.el = h("div", { class: "dock" }, this.hudSlot, this.pill);
      root.layer.append(this.el);
      this.unsubs = [client.onState(() => this.paint()), client.onPairing(() => this.paint())];
      this.paint();
    }
    el;
    /** The HUD mounts here, above the pill. */
    hudSlot;
    status;
    statusLabel;
    action;
    pill;
    outdated;
    owner = null;
    onAction = null;
    unsubs;
    /** A real click reached the action while no route owned it (SPA navigation). */
    onMiss = null;
    paint() {
      const s = this.client.state;
      this.status.dataset["state"] = s;
      this.statusLabel.textContent = STATE_LABEL[s];
      this.status.setAttribute("aria-label", `aetherd: ${STATE_LABEL[s]}`);
      const old = isKnownOlder(this.client.version, MIN_DAEMON);
      if (old && this.outdated.parentNode !== this.pill) this.pill.append(this.outdated);
      else if (!old && this.outdated.parentNode === this.pill) this.outdated.remove();
    }
    /** True while the "Daemon outdated" link is shown. */
    get outdatedShown() {
      return this.outdated.parentNode === this.pill;
    }
    get actionLabel() {
      return this.owner ? this.action.textContent : null;
    }
    setAction(a) {
      const token = {};
      this.owner = token;
      this.onAction = a.onClick;
      const label = (l, t = l) => {
        if (this.owner !== token) return;
        this.action.textContent = `⬇ ${l}`;
        this.action.title = t;
        this.action.setAttribute("aria-label", t);
      };
      label(a.label, a.title);
      this.action.hidden = false;
      return {
        setLabel: label,
        dispose: () => {
          if (this.owner !== token) return;
          this.owner = null;
          this.onAction = null;
          this.action.hidden = true;
          this.action.textContent = "";
        }
      };
    }
    destroy() {
      for (const u of this.unsubs) u();
      this.el.remove();
    }
  }
  function isTerminal(job) {
    if (job.canceled || job.status === "canceled") return true;
    if (job.status !== "done") return false;
    return true;
  }
  class Hud {
    constructor(root, handlers, onVisibilityChange = () => {
    }, opts = {}, parent = root.layer) {
      this.root = root;
      this.handlers = handlers;
      this.onVisibilityChange = onVisibilityChange;
      this.opts = opts;
      this.el = h("section", { class: "hud", role: "region", "aria-label": "Aether progress", hidden: true });
      parent.append(this.el);
    }
    el;
    model = null;
    guard = false;
    onBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = "";
      return "";
    };
    get visible() {
      return !this.el.hidden;
    }
    get current() {
      return this.model;
    }
    render(model) {
      const prevPhase = this.model?.phase;
      this.model = model;
      const { job } = model;
      const c = job?.counts;
      const discovered = Math.max(model.discovered, job?.discovered ?? 0);
      const accepted = c?.accepted ?? 0;
      const saved = c?.saved ?? 0;
      const skipped = c?.skipped ?? 0;
      const needs = c?.needsBrowser ?? 0;
      const failed = (c?.failed ?? 0) + (c?.unknown ?? 0);
      const done = saved + skipped + needs + failed + (c?.canceled ?? 0);
      const pct = accepted > 0 ? Math.min(100, Math.round(done / accepted * 100)) : 0;
      const sealed = job?.sealed === true || model.phase === "sealed";
      const terminal = job ? isTerminal(job) : false;
      const counter = (n, label) => h("div", {}, h("b", {}, String(n)), h("span", {}, label));
      const title = h("div", { class: "hud-title" }, h("span", {}, model.title), h("span", {}, job?.paused ? "Paused" : terminal ? "Done" : model.phase === "asleep" ? "Asleep" : ""));
      const counters = h("div", { class: "hud-counters" }, counter(discovered, "discovered"), counter(accepted, "accepted"), counter(saved, "saved"), counter(skipped, "skipped"), counter(needs, "need browser"));
      const bar = h("div", { class: "hud-bar" }, h("i", { style: `width:${pct}%` }));
      const notes = [];
      if (model.phase === "asleep") notes.push(h("div", { class: "hud-note warn" }, "Daemon asleep — accepted work is safe; wake it to continue."));
      if (model.pending) notes.push(h("div", { class: "hud-note warn" }, `${model.pending} download${model.pending === 1 ? "" : "s"} waiting for the daemon (dropped after 10 min or on re-pair).`));
      else if (sealed) {
        notes.push(h("div", { class: "hud-note ok" }, "You can close this tab."));
        if (needs > 0) notes.push(h("div", { class: "hud-note warn" }, `${needs} file${needs === 1 ? "" : "s"} need the browser to repair.`));
      } else if (model.phase === "collecting" || model.phase === "submitting") {
        notes.push(h("div", { class: "hud-note" }, "Collecting — keep this tab open until it is sealed."));
      }
      if (failed > 0) notes.push(h("div", { class: "hud-note warn" }, `${failed} failed`));
      if (model.stopReason) notes.push(h("div", { class: "hud-note" }, `Stopped: ${model.stopReason.replace(/_/g, " ")}`));
      if (model.note) notes.push(h("div", { class: "hud-note" }, model.note));
      const btn = (label, fn, cls = "") => h("button", {
        type: "button",
        class: cls,
        // Pause / Cancel / Wake & Retry act on the daemon: real clicks only.
        onclick: ((e) => {
          if (isUserActivation(e, this.opts)) fn(e);
        })
      }, label);
      const actions = h("div", { class: "hud-actions" });
      if (model.phase === "asleep") actions.append(btn("Daemon asleep — Wake & Retry", this.handlers.wakeRetry, "btn-primary"));
      else if (job && !terminal) {
        actions.append(job.paused ? btn("Resume", this.handlers.resume) : btn("Pause", this.handlers.pause));
        actions.append(btn("Cancel", this.handlers.cancel, "btn-danger"));
      }
      if (job && model.phase !== "asleep") {
        if ((c?.failed ?? 0) + (c?.canceled ?? 0) > 0 && (terminal || job.paused)) actions.append(btn("Retry missing", this.handlers.retryMissing));
        if (needs > 0) actions.append(btn("Repair", this.handlers.repair));
      }
      if (terminal || model.phase === "stopped" || model.phase === "asleep") actions.append(btn("Close", () => this.handlers.dismiss()));
      this.el.replaceChildren(title, counters, bar, ...notes, actions);
      const wasHidden = this.el.hidden;
      this.el.hidden = false;
      if (wasHidden) this.onVisibilityChange(true);
      this.setUnloadGuard((model.phase === "collecting" || model.phase === "submitting") && !sealed);
      if (sealed && prevPhase !== "sealed" && model.phase === "sealed") this.root.announce("Collection sealed. You can close this tab.");
    }
    hide() {
      this.model = null;
      this.setUnloadGuard(false);
      if (!this.el.hidden) {
        this.el.hidden = true;
        this.onVisibilityChange(false);
      }
    }
    /** beforeunload prompt — ONLY while a collection is still unsealed. */
    setUnloadGuard(active) {
      if (active === this.guard) return;
      this.guard = active;
      if (active) window.addEventListener("beforeunload", this.onBeforeUnload);
      else window.removeEventListener("beforeunload", this.onBeforeUnload);
    }
    get unloadGuarded() {
      return this.guard;
    }
    destroy() {
      this.hide();
      this.el.remove();
    }
  }
  const FOCUSABLE = 'button:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';
  function openModal(root, opts) {
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const titleId = `aether-modal-${Math.random().toString(36).slice(2)}`;
    const modal = h(
      "div",
      { class: "modal", role: "dialog", "aria-modal": "true", "aria-labelledby": titleId },
      h("h2", { id: titleId }, opts.title),
      ...opts.body,
      h("div", { class: "modal-actions" }, ...opts.actions ?? [])
    );
    const backdrop = h("div", { class: "backdrop" }, modal);
    let resolveClosed;
    const closed = new Promise((r) => resolveClosed = r);
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      backdrop.remove();
      root.popModal();
      opts.onClose?.();
      restore?.focus?.();
      resolveClosed();
    };
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) close();
    });
    modal.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      } else if (e.key === "Tab") {
        const items = [...modal.querySelectorAll(FOCUSABLE)];
        const first = items[0];
        const last = items[items.length - 1];
        if (!first || !last) return;
        const active = root.shadow.activeElement;
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    });
    root.pushModal();
    root.layer.append(backdrop);
    (modal.querySelector("input,select") ?? modal.querySelector(FOCUSABLE))?.focus();
    return { el: modal, close, closed };
  }
  const button = (label, onClick, cls = "") => h("button", { type: "button", class: cls, onclick: onClick }, label);
  const gatedButton = (label, onClick, opts, cls = "") => button(label, (e) => {
    if (isUserActivation(e, opts)) onClick(e);
  }, cls);
  const NOT_PAIRED_LABEL = "Not paired";
  const UNVERIFIED_LABEL = "Saved (unverified)";
  const VERIFIED_LABEL = "Verified";
  const REJECTED_LABEL = "Rejected";
  function pairedStatus(client, hasToken, toggles = []) {
    const el = h("span", { class: "paired-status" });
    const version = h("span", { class: "daemon-version" });
    const paint = () => {
      const paired = hasToken();
      const label = !paired ? NOT_PAIRED_LABEL : client.state === "auth_error" ? REJECTED_LABEL : client.identityVerified ? VERIFIED_LABEL : UNVERIFIED_LABEL;
      el.dataset["paired"] = String(paired);
      el.textContent = label;
      version.textContent = client.version ?? "—";
      for (const b of toggles) b.disabled = !paired;
    };
    paint();
    const offState = client.onState(paint);
    const offPairing = client.onPairing(paint);
    return { el, version, paint, dispose: () => {
      offState();
      offPairing();
    } };
  }
  function statePill(client) {
    const el = h("span", { class: "state-pill" });
    const paint = () => {
      el.dataset["state"] = client.state;
      el.textContent = STATE_LABEL[client.state];
    };
    paint();
    return { el, dispose: client.onState(paint) };
  }
  function openPairingCard(root, opts) {
    const pill = statePill(opts.client);
    const clearBtn = gatedButton("Clear Token", () => {
      opts.onClearToken();
      status.paint();
    }, opts, "btn-danger");
    const wakeBtn = gatedButton("Wake", (e) => opts.onWake(e), opts);
    const status = pairedStatus(opts.client, opts.hasToken, [clearBtn, wakeBtn]);
    const m = openModal(root, {
      title: "Pair with aetherd",
      body: [
        h("p", {}, "Daemon: ", pill.el, " · version ", status.version),
        h("p", {}, "Token: ", status.el),
        h("p", {}, 'Create a site token on this PC, then click "Set Token…" and paste it into the browser dialog:'),
        h("pre", {}, `& "$env:LOCALAPPDATA\\Aether\\aetherd.exe" token create --site ${opts.site}`),
        h("p", { class: "hint" }, 'Set a token before clicking "Wake". When asleep, "Wake" launches aetherdw.exe via aether:// (registered by aetherd.exe install).'),
        opts.about ? h("p", { class: "hint" }, opts.about) : null
      ].filter((n) => n !== null),
      actions: [
        clearBtn,
        wakeBtn,
        gatedButton("Set Token…", (e) => {
          opts.onSetToken(e);
          status.paint();
        }, opts, "btn-primary"),
        button("Close", () => m.close())
      ],
      onClose: () => {
        pill.dispose();
        status.dispose();
      }
    });
    return m;
  }
  function activitySection(log) {
    const pre = h("pre", { class: "activity-log", tabindex: "0", "aria-label": "Activity log" });
    const status = h("p", { class: "hint" });
    const paint = () => {
      pre.textContent = log.text() || "No downloads yet.";
    };
    paint();
    const copy = button("Copy", () => {
      const text = log.text();
      const done = (ok) => {
        status.textContent = ok ? "Copied." : "Copy failed: select the text above and copy it.";
      };
      try {
        void navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
      } catch {
        done(false);
      }
    });
    const clear = button("Clear", () => {
      log.clear();
      paint();
      status.textContent = "Cleared.";
    }, "btn-danger");
    return [
      h("h2", {}, "Activity log"),
      h("p", { class: "hint" }, "Your recent download clicks and what happened to them. It holds no token, titles, tags or page addresses."),
      pre,
      h("div", { class: "hud-actions" }, copy, clear),
      status
    ];
  }
  function openSettingsModal(root, opts) {
    const s = opts.store.get();
    const num = (key, label, min, max) => {
      const input = h("input", { type: "number", min, max, value: s[key] });
      return [h("div", { class: "field" }, h("label", {}, label), input), () => [key, Number(input.value)]];
    };
    const fields = [
      num("maxPages", "Batch: listing pages to walk", 1, 50),
      num("previewDelay", "Preview delay (ms)", 0, 3e3),
      num("previewMaxHeight", "Preview max height (% of viewport)", 20, 100),
      num("previewMaxWidth", "Preview max width (% of viewport)", 20, 100),
      num("daemonPort", "Daemon port (127.0.0.1)", 1024, 65535)
    ];
    const previewToggle = h("input", { type: "checkbox", checked: s.previewEnabled, id: "aether-preview-enabled" });
    const badgesToggle = opts.badges ? h("input", { type: "checkbox", checked: s.badgesEnabled, id: "aether-badges-enabled" }) : null;
    const pill = statePill(opts.client);
    const clearBtn = gatedButton("Clear Token", () => {
      opts.onClearToken();
      paired.paint();
    }, opts, "btn-danger");
    const paired = pairedStatus(opts.client, opts.hasToken, [clearBtn]);
    const tplInput = h("input", { type: "text", spellcheck: "false", placeholder: "loading…", disabled: true, "aria-label": "Folder template" });
    const tokens = h("p", { class: "hint" });
    const preview = h("pre", {}, "—");
    const tplStatus = h("p", { class: "hint" });
    let debounce = null;
    let seq2 = 0;
    const runPreview = () => {
      const work = opts.sampleWork();
      if (!work || opts.client.state !== "ready") return;
      const mine = ++seq2;
      opts.client.plan({ works: [work], options: { template: tplInput.value } }).then((p) => {
        if (mine !== seq2) return;
        preview.textContent = (p.items ?? []).map((i) => `${i.path}  [${i.status}]`).join("\n") || "—";
        tplStatus.textContent = "";
      }).catch((err) => {
        if (mine !== seq2) return;
        preview.textContent = "—";
        tplStatus.textContent = err instanceof DaemonError && err.body ? `${err.code}: ${String(err.body["detail"] ?? "")}` : "Preview unavailable";
        tplStatus.classList.add("error-text");
      });
    };
    const loadTemplate = () => opts.client.getTemplates().then((t) => {
      tplInput.disabled = false;
      tplInput.value = t.template.folder;
      tplInput.placeholder = t.default;
      tokens.textContent = `Tokens: ${t.tokens.map((k) => `{${k}}`).join(" ")} · default ${t.default}`;
      runPreview();
    });
    tplInput.addEventListener("input", () => {
      tplStatus.classList.remove("error-text");
      if (debounce !== null) clearTimeout(debounce);
      debounce = setTimeout(runPreview, 350);
    });
    const connectBtn = gatedButton("Connect / Wake", () => {
      if (!opts.client.paired) {
        opts.openPairing();
        return;
      }
      void opts.withDaemon(loadTemplate);
    }, opts);
    if (opts.client.state === "ready") void loadTemplate().catch(() => void 0);
    const saveTemplate = (reset) => {
      void opts.withDaemon(async () => {
        const t = reset ? await opts.client.resetTemplate() : await opts.client.putTemplate(tplInput.value.trim());
        tplInput.value = t.template.folder;
        tplStatus.classList.remove("error-text");
        tplStatus.textContent = t.template.isDefault ? "Using the default template." : "Template saved on the daemon.";
        runPreview();
      }).catch((err) => {
        tplStatus.classList.add("error-text");
        tplStatus.textContent = err instanceof DaemonError && err.body ? `${err.code}: ${String(err.body["detail"] ?? "")}` : "Save failed";
      });
    };
    const unsub = opts.store.subscribe((next, remote) => {
      if (!remote) return;
      previewToggle.checked = next.previewEnabled;
      if (badgesToggle) badgesToggle.checked = next.badgesEnabled;
    });
    const m = openModal(root, {
      title: "AetherDownloader settings",
      body: [
        h("div", { class: "field row" }, previewToggle, h("label", { for: "aether-preview-enabled" }, "Hover preview")),
        ...badgesToggle ? [h("div", { class: "field row" }, badgesToggle, h("label", { for: "aether-badges-enabled" }, "Mark archived works on thumbnails"))] : [],
        ...fields.map(([el]) => el),
        h("h2", {}, "Folder template (daemon)"),
        h("p", {}, "Daemon: ", pill.el, " ", connectBtn),
        h(
          "p",
          {},
          "Token: ",
          paired.el,
          " ",
          gatedButton("Set Token…", (e) => {
            opts.onSetToken(e);
            paired.paint();
          }, opts),
          " ",
          clearBtn
        ),
        h("div", { class: "field" }, tplInput),
        tokens,
        h("p", { class: "hint" }, "Live path preview:"),
        preview,
        tplStatus,
        h("div", { class: "hud-actions" }, gatedButton("Save template", () => saveTemplate(false), opts), gatedButton("Reset to default", () => saveTemplate(true), opts)),
        ...opts.activity ? activitySection(opts.activity) : []
      ],
      actions: [
        button("Pairing…", () => opts.openPairing()),
        button("Cancel", () => m.close()),
        gatedButton("Save", () => {
          const patch = { previewEnabled: previewToggle.checked };
          if (badgesToggle) patch.badgesEnabled = badgesToggle.checked;
          for (const [, read] of fields) {
            const [k, v] = read();
            patch[k] = v;
          }
          opts.store.update(patch);
          m.close();
        }, opts, "btn-primary")
      ],
      onClose: () => {
        unsub();
        pill.dispose();
        paired.dispose();
        if (debounce !== null) clearTimeout(debounce);
      }
    });
    return m;
  }
  function openBatchReview(root, opts) {
    return new Promise((resolve) => {
      let answer = false;
      const body = opts.lines.map((l) => h("p", {}, l));
      if (opts.warning) body.push(h("p", { class: "hint error-text" }, opts.warning));
      if (opts.plan) {
        const items = opts.plan.items ?? [];
        body.push(
          h("p", { class: "hint" }, `Sample plan (${opts.plan.template}): ${opts.plan.new} new · ${opts.plan.skip} already saved · ${opts.plan.elsewhere} saved elsewhere`),
          h("pre", {}, items.slice(0, 12).map((i) => `${i.path}  [${i.status}]`).join("\n") || "—")
        );
      }
      const m = openModal(root, {
        title: opts.title,
        body,
        actions: [
          button("Cancel", () => m.close()),
          gatedButton(opts.confirmLabel ?? "Start", () => {
            answer = true;
            m.close();
          }, opts, "btn-primary")
        ],
        onClose: () => resolve(answer)
      });
    });
  }
  const css = "/* AetherDownloader userscript UI. Lives ONLY inside the closed ShadowRoot\n   (imported with ?inline into a <style> there), so nothing leaks into the\n   host page. Palette, surfaces, shadows and keyframes ported from the MV3\n   Tailwind theme (src/styles/input.css) without Tailwind/Preflight. */\n\n:host {\n  all: initial;\n  position: fixed;\n  top: 0;\n  left: 0;\n  width: 0;\n  height: 0;\n  z-index: 2147483647;\n}\n\n/* Design tokens live inside the shadow tree. Page CSS can override :host\n   (e.g. swap --font for a unicode-range probe font), but not these. */\n.layer,\n.sr-only {\n  --aether-50: oklch(0.97 0.01 280);\n  --aether-100: oklch(0.93 0.03 280);\n  --aether-200: oklch(0.86 0.06 280);\n  --aether-300: oklch(0.76 0.1 280);\n  --aether-400: oklch(0.65 0.16 280);\n  --aether-500: oklch(0.55 0.2 280);\n  --aether-600: oklch(0.47 0.22 280);\n  --aether-700: oklch(0.4 0.2 280);\n  --aether-800: oklch(0.33 0.16 280);\n  --aether-900: oklch(0.27 0.12 280);\n  --surface-glass: oklch(0.15 0.02 280 / 0.78);\n  --surface-glass-hover: oklch(0.2 0.03 280 / 0.85);\n  --surface-overlay: oklch(0.1 0.01 280 / 0.9);\n  --accent-green: oklch(0.72 0.19 155);\n  --accent-amber: oklch(0.8 0.16 80);\n  --accent-red: oklch(0.65 0.22 25);\n  --shadow-glass: 0 8px 32px oklch(0 0 0 / 0.3);\n  --shadow-fab: 0 4px 20px oklch(0.55 0.2 280 / 0.4);\n  --radius: 12px;\n  --font: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;\n}\n\n*,\n*::before,\n*::after {\n  box-sizing: border-box;\n}\n\n.layer {\n  position: fixed;\n  inset: 0;\n  pointer-events: none;\n  font: 13px/1.4 var(--font);\n  color: var(--aether-50);\n}\n\n.sr-only {\n  position: absolute;\n  width: 1px;\n  height: 1px;\n  overflow: hidden;\n  clip: rect(0 0 0 0);\n  white-space: nowrap;\n}\n\n/* ─── Buttons ─────────────────────────────────────────────── */\n\nbutton,\n.btn {\n  pointer-events: auto;\n  font: inherit;\n  color: var(--aether-50);\n  background: var(--surface-glass);\n  border: 1px solid oklch(1 0 0 / 0.12);\n  border-radius: 8px;\n  padding: 5px 10px;\n  cursor: pointer;\n  transition: background 0.15s ease, transform 0.15s ease, opacity 0.15s ease;\n}\nbutton:hover {\n  background: var(--surface-glass-hover);\n}\nbutton:focus-visible,\ninput:focus-visible,\nselect:focus-visible {\n  outline: 2px solid var(--aether-300);\n  outline-offset: 2px;\n}\nbutton:disabled {\n  opacity: 0.5;\n  cursor: default;\n}\n.btn-primary {\n  background: linear-gradient(135deg, var(--aether-600), var(--aether-700));\n  border-color: transparent;\n}\n.btn-primary:hover {\n  background: linear-gradient(135deg, var(--aether-500), var(--aether-600));\n}\n.btn-danger {\n  color: var(--accent-red);\n}\n\n/* ─── Floating thumbnail button ───────────────────────────── */\n\n.thumb-btn {\n  position: fixed;\n  width: 30px;\n  height: 30px;\n  padding: 0;\n  border: none;\n  border-radius: 8px;\n  font-size: 15px;\n  line-height: 30px;\n  text-align: center;\n  background: linear-gradient(135deg, var(--aether-600), var(--aether-700));\n  box-shadow: 0 2px 8px oklch(0 0 0 / 0.45);\n  animation: scale-in 0.15s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.thumb-btn[hidden] {\n  display: none;\n}\n\n/* ─── Archived badges (first layer child: below everything) ─ */\n\n.badges {\n  position: fixed;\n  inset: 0;\n  pointer-events: none;\n  overflow: hidden;\n}\n.badges.scrolling {\n  visibility: hidden;\n}\n.badge {\n  position: absolute;\n  left: 0;\n  top: 0;\n  height: 18px;\n  min-width: 18px;\n  padding: 0 5px;\n  border-radius: 9px;\n  font: 600 11px/18px var(--font);\n  text-align: center;\n  color: oklch(0.15 0.02 280);\n  pointer-events: none;\n  box-shadow: 0 1px 4px oklch(0 0 0 / 0.45);\n}\n.badge[hidden] {\n  display: none;\n}\n.badge.ok {\n  background: var(--accent-green);\n}\n.badge.partial {\n  background: var(--accent-amber);\n}\n\n/* ─── Dock: HUD above one [status | action] pill ──────────── */\n\n.dock {\n  position: fixed;\n  left: 50%;\n  bottom: 16px;\n  transform: translateX(-50%);\n  display: flex;\n  flex-direction: column;\n  align-items: center;\n  gap: 8px;\n  max-width: calc(100vw - 16px);\n  pointer-events: none;\n}\n.dock-hud {\n  display: flex;\n  flex-direction: column;\n  align-items: center;\n}\n.dock-pill {\n  display: flex;\n  align-items: stretch;\n  pointer-events: auto;\n  border-radius: 999px;\n  background: var(--surface-overlay);\n  border: 1px solid oklch(1 0 0 / 0.12);\n  box-shadow: var(--shadow-fab);\n  animation: slide-up 0.3s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.dock-pill > button {\n  border: none;\n  border-radius: 0;\n  background: transparent;\n  padding: 8px 14px;\n  white-space: nowrap;\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n.dock-pill > button:first-child {\n  border-radius: 999px 0 0 999px;\n}\n.dock-pill > button:last-child {\n  border-radius: 0 999px 999px 0;\n}\n.dock-pill > .dock-status:has(+ .dock-action[hidden]) {\n  border-radius: 999px;\n}\n.dock-pill > .dock-status {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  width: 168px;\n  font-size: 12px;\n  color: var(--aether-100);\n}\n.dock-label {\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n.dock-dot {\n  flex: none;\n  width: 8px;\n  height: 8px;\n  border-radius: 50%;\n  background: var(--aether-300);\n}\n.dock-status[data-state='ready'] .dock-dot {\n  background: var(--accent-green);\n}\n.dock-status[data-state='waking'] .dock-dot,\n.dock-status[data-state='starting'] .dock-dot {\n  background: var(--accent-amber);\n}\n.dock-status[data-state='auth_error'] .dock-dot,\n.dock-status[data-state='version_mismatch'] .dock-dot,\n.dock-status[data-state='unreachable'] .dock-dot {\n  background: var(--accent-red);\n}\n.dock-status[data-state='unpaired'] .dock-dot,\n.dock-status[data-state='sleeping'] .dock-dot {\n  background: var(--aether-400);\n}\n/* Known daemon older than MIN_DAEMON: link to the latest release. */\n.dock-pill > .dock-outdated {\n  pointer-events: auto;\n  display: flex;\n  align-items: center;\n  padding: 8px 14px;\n  white-space: nowrap;\n  font-size: 12px;\n  font-weight: 600;\n  color: var(--accent-amber);\n  text-decoration: none;\n  border-left: 1px solid oklch(1 0 0 / 0.12);\n  border-radius: 0 999px 999px 0;\n}\n.dock-pill > .dock-outdated:hover {\n  background: var(--surface-glass-hover);\n  text-decoration: underline;\n}\n.dock-pill > .dock-outdated:focus-visible {\n  outline: 2px solid var(--aether-300);\n  outline-offset: 2px;\n}\n.dock-pill:has(> .dock-outdated) > .dock-status {\n  border-radius: 999px 0 0 999px;\n}\n/* Fixed geometry: a label change never moves or resizes the action. */\n.dock-pill > .dock-action {\n  width: 248px;\n  font-weight: 600;\n  text-align: left;\n  border-left: 1px solid oklch(1 0 0 / 0.12);\n  background: linear-gradient(135deg, var(--aether-500), var(--aether-700));\n}\n.dock-pill > .dock-action:hover {\n  background: linear-gradient(135deg, var(--aether-400), var(--aether-600));\n}\n.dock-pill > .dock-action[hidden] {\n  display: none;\n}\n@media (max-width: 600px) {\n  .dock-pill > button {\n    padding: 6px 10px;\n  }\n  .dock-pill > .dock-status {\n    width: 112px;\n  }\n  .dock-pill > .dock-action {\n    width: 168px;\n  }\n  .dock .hud {\n    width: min(320px, calc(100vw - 16px));\n  }\n}\n\n/* ─── HUD (in-flow inside the dock) ───────────────────────── */\n\n.hud {\n  width: 320px;\n  padding: 12px 14px;\n  pointer-events: auto;\n  border-radius: var(--radius);\n  background: var(--surface-overlay);\n  border: 1px solid oklch(1 0 0 / 0.1);\n  box-shadow: var(--shadow-glass);\n  backdrop-filter: blur(12px);\n  animation: slide-up 0.3s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.hud-title {\n  display: flex;\n  justify-content: space-between;\n  gap: 8px;\n  font-weight: 600;\n  margin-bottom: 6px;\n}\n.hud-counters {\n  display: grid;\n  grid-template-columns: repeat(5, 1fr);\n  gap: 4px;\n  text-align: center;\n  margin: 6px 0;\n}\n.hud-counters b {\n  display: block;\n  font-size: 16px;\n}\n.hud-counters span {\n  font-size: 11px;\n  color: var(--aether-200);\n}\n.hud-bar {\n  height: 4px;\n  border-radius: 2px;\n  background: oklch(1 0 0 / 0.1);\n  overflow: hidden;\n}\n.hud-bar > i {\n  display: block;\n  height: 100%;\n  width: 0;\n  background: linear-gradient(90deg, var(--aether-400), var(--accent-green));\n  transition: width 0.3s ease;\n}\n.hud-note {\n  margin-top: 6px;\n  font-size: 12px;\n  color: var(--aether-200);\n}\n.hud-note.ok {\n  color: var(--accent-green);\n}\n.hud-note.warn {\n  color: var(--accent-amber);\n}\n.hud-actions {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 6px;\n  margin-top: 8px;\n}\n.hud-actions button {\n  font-size: 12px;\n  padding: 3px 8px;\n}\n\n/* ─── Toasts (top-right; never overlaps the dock) ─────────── */\n\n.toasts {\n  position: fixed;\n  top: 16px;\n  right: 16px;\n  display: flex;\n  flex-direction: column;\n  gap: 8px;\n  max-width: 360px;\n}\n.toast {\n  pointer-events: auto;\n  display: flex;\n  align-items: center;\n  gap: 10px;\n  padding: 10px 14px;\n  border-radius: var(--radius);\n  background: var(--surface-overlay);\n  border-left: 3px solid var(--aether-400);\n  box-shadow: var(--shadow-glass);\n  animation: toast-in 0.4s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.toast.success {\n  border-left-color: var(--accent-green);\n}\n.toast.error {\n  border-left-color: var(--accent-red);\n}\n.toast.warn {\n  border-left-color: var(--accent-amber);\n}\n.toast.leaving {\n  animation: toast-out 0.3s ease-in forwards;\n}\n.toast {\n  flex-wrap: wrap;\n}\n.toast-msg {\n  flex: 1 1 auto;\n  min-width: 0;\n  overflow-wrap: anywhere;\n}\n.toast button.toast-close {\n  padding: 0 6px;\n  background: transparent;\n  border: none;\n  font-size: 16px;\n  line-height: 1;\n  color: var(--aether-200);\n}\n.toast button.toast-details-btn {\n  font-size: 12px;\n  padding: 2px 8px;\n}\n.toast-details {\n  flex-basis: 100%;\n  margin: 4px 0 0;\n  max-height: 160px;\n  overflow: auto;\n  font-size: 11px;\n  white-space: pre-wrap;\n  overflow-wrap: anywhere;\n}\n\n/* ─── Activity log (settings) ─────────────────────────────── */\n\n.activity-log {\n  max-height: 220px;\n  overflow: auto;\n  font-size: 11px;\n  white-space: pre-wrap;\n  overflow-wrap: anywhere;\n}\n\n/* ─── Modal ───────────────────────────────────────────────── */\n\n.backdrop {\n  position: fixed;\n  inset: 0;\n  pointer-events: auto;\n  display: flex;\n  align-items: center;\n  justify-content: center;\n  background: oklch(0 0 0 / 0.55);\n  animation: fade-in 0.2s ease-out;\n}\n.modal {\n  width: min(520px, calc(100vw - 32px));\n  max-height: calc(100vh - 64px);\n  overflow: auto;\n  padding: 18px 20px;\n  border-radius: 16px;\n  background: var(--surface-overlay);\n  border: 1px solid oklch(1 0 0 / 0.12);\n  box-shadow: var(--shadow-glass);\n  animation: scale-in 0.2s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.modal h2 {\n  margin: 0 0 12px;\n  font-size: 16px;\n}\n.modal p {\n  margin: 6px 0;\n}\n.modal code,\n.modal pre {\n  font: 12px/1.45 ui-monospace, SFMono-Regular, Consolas, monospace;\n  background: oklch(0 0 0 / 0.35);\n  border-radius: 6px;\n  padding: 2px 6px;\n}\n.modal pre {\n  padding: 8px 10px;\n  white-space: pre-wrap;\n  word-break: break-all;\n  max-height: 180px;\n  overflow: auto;\n}\n.field {\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n  margin: 10px 0;\n}\n.field.row {\n  flex-direction: row;\n  align-items: center;\n  gap: 8px;\n}\n.field label {\n  font-size: 12px;\n  color: var(--aether-200);\n}\ninput,\nselect {\n  pointer-events: auto;\n  font: inherit;\n  color: var(--aether-50);\n  background: oklch(0 0 0 / 0.35);\n  border: 1px solid oklch(1 0 0 / 0.15);\n  border-radius: 8px;\n  padding: 6px 8px;\n}\ninput[type='checkbox'] {\n  width: 16px;\n  height: 16px;\n}\n.hint {\n  font-size: 12px;\n  color: var(--aether-300);\n}\n.error-text {\n  color: var(--accent-red);\n}\n.state-pill {\n  display: inline-block;\n  padding: 1px 8px;\n  border-radius: 999px;\n  font-size: 12px;\n  background: var(--aether-800);\n}\n.state-pill[data-state='ready'] {\n  background: oklch(0.45 0.12 155);\n}\n.state-pill[data-state='auth_error'],\n.state-pill[data-state='unreachable'],\n.state-pill[data-state='version_mismatch'] {\n  background: oklch(0.45 0.15 25);\n}\n.modal-actions {\n  display: flex;\n  justify-content: flex-end;\n  gap: 8px;\n  margin-top: 16px;\n}\n\n/* ─── Hover preview ───────────────────────────────────────── */\n\n.preview {\n  position: fixed;\n  overflow: hidden;\n  border-radius: 16px;\n  background: var(--surface-overlay);\n  border: 1px solid oklch(1 0 0 / 0.1);\n  box-shadow: var(--shadow-glass);\n  animation: fade-in 0.2s ease-out;\n}\n.preview[hidden] {\n  display: none;\n}\n.preview img {\n  display: block;\n  object-fit: contain;\n}\n.preview-bar {\n  position: absolute;\n  left: 0;\n  right: 0;\n  bottom: 0;\n  padding: 3px 10px;\n  font-size: 12px;\n  text-align: center;\n  background: oklch(0 0 0 / 0.6);\n}\n\n/* ─── Keyframes ───────────────────────────────────────────── */\n\n@keyframes fade-in {\n  from {\n    opacity: 0;\n  }\n  to {\n    opacity: 1;\n  }\n}\n@keyframes slide-up {\n  from {\n    opacity: 0;\n    transform: translateY(12px);\n  }\n  to {\n    opacity: 1;\n    transform: translateY(0);\n  }\n}\n@keyframes scale-in {\n  from {\n    opacity: 0;\n    transform: scale(0.9);\n  }\n  to {\n    opacity: 1;\n    transform: scale(1);\n  }\n}\n@keyframes toast-in {\n  from {\n    opacity: 0;\n    transform: translateX(100%);\n  }\n  to {\n    opacity: 1;\n    transform: translateX(0);\n  }\n}\n@keyframes toast-out {\n  from {\n    opacity: 1;\n    transform: translateX(0);\n  }\n  to {\n    opacity: 0;\n    transform: translateX(100%);\n  }\n}\n\n@media (prefers-reduced-motion: reduce) {\n  * {\n    animation: none !important;\n    transition: none !important;\n  }\n}\n";
  const KEY_EVENTS = ["keydown", "keyup", "keypress"];
  function createUiRoot() {
    const host = document.createElement("div");
    host.setAttribute("data-aether-root", "");
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = css;
    const layer = h("div", { class: "layer" });
    const live = h("div", { class: "sr-only", "aria-live": "polite", role: "status" });
    layer.append(live);
    shadow.append(style, layer);
    document.documentElement.append(host);
    let modals = 0;
    const focusInside = () => shadow.activeElement !== null;
    const isEngaged = () => focusInside() || modals > 0;
    const atHost = (e) => {
      if (isEngaged()) e.stopPropagation();
    };
    const atWindow = (e) => {
      if (modals > 0 && !e.composedPath().includes(host)) e.stopImmediatePropagation();
    };
    for (const t of KEY_EVENTS) {
      host.addEventListener(t, atHost);
      window.addEventListener(t, atWindow, true);
    }
    return {
      host,
      shadow,
      layer,
      announce(message) {
        live.textContent = "";
        setTimeout(() => live.textContent = message, 30);
      },
      isEngaged,
      pushModal: () => void modals++,
      popModal: () => void (modals = Math.max(0, modals - 1)),
      owns: (node) => node === host || node instanceof Node && shadow.contains(node),
      destroy() {
        for (const t of KEY_EVENTS) {
          host.removeEventListener(t, atHost);
          window.removeEventListener(t, atWindow, true);
        }
        host.remove();
      }
    };
  }
  const MAX_TOASTS = 4;
  class Toaster {
    constructor(root) {
      this.root = root;
      this.stack = h("div", { class: "toasts" });
      root.layer.append(this.stack);
    }
    stack;
    show(message, kind = "info", opts = {}) {
      const el = h("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, h("span", { class: "toast-msg" }, message));
      let closed = false;
      let timer = null;
      const close = () => {
        if (closed) return;
        closed = true;
        if (timer !== null) clearTimeout(timer);
        el.classList.add("leaving");
        setTimeout(() => el.remove(), 300);
      };
      const sticky = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        el.dataset["sticky"] = "";
      };
      const btn = (label, cls, fn, keepOpen = false, aria) => h("button", {
        type: "button",
        class: cls,
        ...aria ? { "aria-label": aria, title: aria } : {},
        onclick: ((e) => {
          if (closed || !isUserActivation(e)) return;
          if (!keepOpen) close();
          fn(e);
        })
      }, label);
      if (opts.action) {
        const { label, onClick, keepOpen } = opts.action;
        el.append(btn(label, "btn-primary", onClick, keepOpen));
      }
      if (opts.details) {
        const read = opts.details;
        let pre = null;
        el.append(btn("Details", "toast-details-btn", () => {
          sticky();
          if (pre) {
            pre.remove();
            pre = null;
            return;
          }
          pre = h("pre", { class: "toast-details" }, read());
          el.append(pre);
        }, true));
      }
      const timeout = opts.timeoutMs ?? (opts.action ? 15e3 : kind === "error" ? 6e3 : 3500);
      if (timeout <= 0) el.dataset["sticky"] = "";
      if (timeout <= 0 || kind === "error" || opts.details) el.append(btn("×", "toast-close", () => void 0, false, "Dismiss"));
      this.stack.append(el);
      this.evict();
      if (timeout > 0) timer = setTimeout(close, timeout);
      if (kind === "error") this.root.announce(message);
      return close;
    }
    /** Keep at most MAX_TOASTS live toasts: the oldest non-sticky goes first. */
    evict() {
      const live = () => [...this.stack.children].filter((c) => c instanceof HTMLElement && !c.classList.contains("leaving"));
      let items = live();
      while (items.length > MAX_TOASTS) {
        const victim = items.find((c) => !("sticky" in c.dataset)) ?? items[0];
        victim.remove();
        items = live();
      }
    }
  }
  const RECOVERY_IDLE_MS = 2 * 6e4;
  const PENDING_TTL_MS = 10 * 6e4;
  const PENDING_MAX = 20;
  function describeError(err) {
    if (err instanceof DaemonError) {
      const raw = err.body?.["detail"];
      const detail = raw === void 0 || raw === null ? "" : sanitizeDetail(typeof raw === "string" ? raw : JSON.stringify(raw));
      const code = err.code || err.kind;
      return { code, detail, message: `aetherd: ${code}${detail ? ` — ${detail}` : ""}` };
    }
    if (err instanceof RateLimitedError) {
      return { code: "rate_limited", detail: `until ${new Date(err.until).toLocaleTimeString()}`, message: `Rate limited by the site — paused until ${new Date(err.until).toLocaleTimeString()}.` };
    }
    if (err instanceof CollectingJobExistsError) return { code: "collecting_job_exists", detail: "", message: err.message };
    const msg = sanitizeDetail(err instanceof Error ? err.message : String(err));
    return { code: err instanceof Error && err.name !== "Error" ? err.name : "error", detail: msg, message: msg };
  }
  class AetherApp {
    constructor(opts) {
      this.opts = opts;
      this.root = createUiRoot();
      this.toast = new Toaster(this.root);
      this.settings = new SettingsStore(opts.defaults);
      this.store = opts.jobStore ?? gmJobStore();
      this.activity = new ActivityLog(opts.site);
      const s = () => this.settings.get();
      this.client = new DaemonClient(opts.site, () => ({ port: s().daemonPort, token: s().daemonToken }));
      this.settings.subscribe(() => this.client.pairingChanged());
      this.client.onPairing(() => this.dropPending((p) => p.pairing !== this.client.pairing.id, "pairing_changed", "the daemon pairing changed"));
      this.client.onState((st) => {
        if (st === "ready") this.flushPending();
      });
      this.poller = new JobPoller(this.client, {
        onJobs: (jobs, meta) => {
          for (const job of jobs) {
            if (!job.canceled || !this.collections.has(job.id)) continue;
            this.cancelCollection(job.id);
          }
          this.observeSingles(jobs);
          this.paint();
          opts.onJobs?.(jobs, meta);
        },
        onAsleep: () => {
          if (!this.retry) this.asleep(() => Promise.resolve(this.poller.start()));
        },
        keepAlive: () => this.collections.size > 0
      });
      this.dock = new Dock(this.root, this.client, () => this.openPairing());
      this.dock.onMiss = () => this.clickMissed("", "page");
      this.hud = new Hud(this.root, {
        pause: (e) => this.jobAct(e, "pause"),
        resume: (e) => this.jobAct(e, "resume"),
        cancel: (e) => this.jobAct(e, "cancel"),
        retryMissing: (e) => this.jobAct(e, "retry_missing"),
        repair: () => {
          const job = this.focusedJob();
          if (job && opts.onRepair) void this.withDaemon(() => opts.onRepair(job)).catch((err) => this.handleError(err));
        },
        wakeRetry: () => {
          const task = this.retry;
          this.retry = null;
          if (this.focus) this.focus.phase = this.collections.size > 0 ? "submitting" : "stopped";
          void this.withDaemon(task ?? (() => this.client.ping())).then(() => this.flushPending()).catch((err) => this.handleError(err, task ?? void 0));
        },
        dismiss: () => {
          this.dropPending(() => true, "dismissed", "the progress panel was closed");
          this.focus = null;
          this.hud.hide();
        }
      }, void 0, {}, this.dock.hudSlot);
    }
    root;
    toast;
    settings;
    client;
    poller;
    hud;
    dock;
    focus = null;
    /** Jobs created or adopted by this tab (auto-repair scope). */
    mine = /* @__PURE__ */ new Set();
    retry = null;
    collections = /* @__PURE__ */ new Map();
    pairing = null;
    store;
    info = getScriptInfo();
    activity;
    /** Single-work clicks waiting for the daemon (Wake & Retry or next ready). */
    pending = [];
    pendingTimer = null;
    singles = /* @__PURE__ */ new Map();
    /**
     * Show the page's download action in the dock. Dispose is ownership-checked:
     * a slow teardown of an older route never clears a newer route's action.
     */
    setAction(a) {
      return this.dock.setAction(a);
    }
    /**
     * Passive status refresh (does not reset the daemon's idle timer). Skipped
     * for a known daemon older than MIN_DAEMON, which would treat it as an
     * active ping, and while a wake is polling.
     */
    refreshStatus() {
      if (!this.client.paired || this.client.state === "waking") return;
      if (isKnownOlder(this.client.version, MIN_DAEMON)) return;
      void this.client.ping({ passive: true });
    }
    onVisibility = () => {
      if (!document.hidden) this.refreshStatus();
    };
    /** Page-load wiring: menu commands, authenticated ping (paired only), stale collection check. */
    start() {
      registerMenuCommand("Settings", () => this.openSettings());
      registerMenuCommand("Pair / wake daemon", () => this.openPairing());
      document.addEventListener("visibilitychange", this.onVisibility);
      if (!this.client.paired) return;
      void this.client.ping({ passive: true }).then(async (state) => {
        if (state !== "ready") return;
        const record = this.store.load();
        if (!record || record.sealed || record.site !== this.opts.site) return;
        const job = await this.staleJob(record);
        if (!job) return;
        this.toast.show("An earlier collection was left unsealed.", "warn", {
          action: { label: "Seal it", onClick: () => void this.withDaemon(() => this.sealStale(record, job.rev)).catch((e) => this.handleError(e)) }
        });
      }).catch((err) => this.handleError(err));
    }
    /** GM storage is shared across tabs. Check again when the user acts. */
    async staleJob(record) {
      const { job } = await this.client.getJob(record.id, true);
      if (job.id !== record.id || job.site !== this.opts.site || job.kind !== "collection" || this.store.load()?.id !== job.id) return null;
      if (job.sealed || job.canceled || job.status === "done" || job.status === "canceled") {
        clearMatchingJob(this.store, job.id);
        return null;
      }
      if (job.status !== "collecting" || job.paused || this.collections.has(job.id)) return null;
      if (!Number.isFinite(job.updatedAt) || Date.now() - job.updatedAt < RECOVERY_IDLE_MS) return null;
      if (!Number.isSafeInteger(job.nextSeq) || job.nextSeq < record.nextSeq) return null;
      return job;
    }
    async sealStale(record, rev) {
      const job = await this.staleJob(record);
      if (!job || job.rev !== rev) return;
      const sub = new JobSubmitter(this.client, this.store);
      sub.resume({ ...record, nextSeq: job.nextSeq });
      await sub.seal();
      this.track(job.id, "Earlier collection", "sealed");
    }
    /**
     * Gesture-bound daemon gate. MUST be called synchronously from a trusted
     * click/keydown handler (no await before it).
     */
    withDaemon(task, hooks = {}) {
      const st = this.client.state;
      const cold = this.client.paired && (st === "sleeping" || st === "unreachable" || st === "waking" || st === "starting" || st === "ready" && this.client.idleStale());
      let dismiss = null;
      let shown = null;
      let done = false;
      const progress = (s) => {
        if (done) return;
        const msg = s === "starting" ? "aetherd is starting…" : "Waking aetherd…";
        if (msg === shown) return;
        dismiss?.();
        shown = msg;
        dismiss = this.toast.show(msg, "info", { timeoutMs: 0 });
      };
      if (cold) progress(st === "starting" ? "starting" : "waking");
      return runWithDaemon(this.client, this.root.shadow, {
        onNeedsPairing: () => this.openPairing(),
        onProgress: progress,
        onOutcome: (o) => {
          done = true;
          dismiss?.();
          if (o === "unreachable") this.toast.show("aetherd is not installed or failed to start.", "error");
          if (o === "version_mismatch") this.toast.show("aetherd API version mismatch — update the daemon or this script.", "error");
          hooks.onOutcome?.(o);
        }
      }, task);
    }
    setToken = () => {
      const token = window.prompt(`Paste the aetherd site token for ${this.opts.site}`)?.trim();
      if (!token) return;
      this.settings.update({ daemonToken: token });
      this.client.pairingChanged();
      void this.client.ping({ passive: true });
    };
    clearToken = () => {
      this.settings.update({ daemonToken: "" });
    };
    openPairing() {
      if (this.pairing) return;
      this.pairing = openPairingCard(this.root, {
        site: this.opts.site,
        client: this.client,
        about: `Script ${this.info.version} · ${this.info.handler} ${this.info.handlerVersion}`.trim(),
        hasToken: () => this.client.paired,
        onSetToken: this.setToken,
        onClearToken: this.clearToken,
        onWake: () => void this.withDaemon(async () => this.toast.show("aetherd is ready.", "success"))
      });
      void this.pairing.closed.then(() => this.pairing = null);
      this.refreshStatus();
    }
    openSettings() {
      openSettingsModal(this.root, {
        site: this.opts.site,
        store: this.settings,
        hasToken: () => this.client.paired,
        onSetToken: this.setToken,
        onClearToken: this.clearToken,
        client: this.client,
        sampleWork: this.opts.sampleWork ?? (() => null),
        badges: this.opts.badges === true,
        activity: this.activity,
        withDaemon: (task) => this.withDaemon(task),
        openPairing: () => this.openPairing()
      });
    }
    review(opts) {
      return openBatchReview(this.root, opts);
    }
    /** Dry-run plan for the review dialog; null when it cannot be computed. */
    async planSample(works) {
      if (!works.length) return null;
      try {
        return await this.client.plan({ works, options: {} });
      } catch (err) {
        if (err instanceof RangeError || err instanceof DaemonError && err.needsWake) throw err;
        return null;
      }
    }
    // ─── HUD focus ───────────────────────────────────────────────────
    focusedJob() {
      const id = this.focus?.jobId;
      return id ? this.poller.job(id) ?? null : null;
    }
    paint() {
      if (!this.focus) return;
      const { jobId: _id, ...rest } = this.focus;
      this.hud.render({ ...rest, job: this.focusedJob(), pending: this.pending.length });
    }
    /** True for jobs this tab created or adopted. */
    owns(jobId) {
      return this.mine.has(jobId);
    }
    track(jobId, title, phase = "sealed") {
      this.mine.add(jobId);
      this.opts.onJobTracked?.(jobId);
      this.focus = { jobId, title, phase, discovered: 0 };
      this.paint();
      this.poller.start();
    }
    asleep(task) {
      this.retry = task;
      if (!this.focus) this.focus = { jobId: null, title: "aetherd", phase: "asleep", discovered: 0 };
      else this.focus.phase = "asleep";
      this.paint();
    }
    cancelCollection(id) {
      this.collections.get(id)?.cancel();
      this.collections.delete(id);
      clearMatchingJob(this.store, id);
      if (this.focus?.jobId === id) this.focus.phase = "stopped";
    }
    jobAct(_e, action) {
      const id = this.focus?.jobId;
      if (!id) return;
      const control = this.collections.get(id);
      if (action === "cancel") {
        this.cancelCollection(id);
        this.paint();
      }
      const task = async () => {
        try {
          await jobAction(this.client, id, action);
          if (action === "resume") control?.resume();
          this.poller.start();
        } catch (err) {
          if (action === "pause" && !(err instanceof DaemonError && err.needsWake)) control?.resume();
          throw err;
        }
      };
      if (action === "pause") control?.pause();
      void this.withDaemon(task).catch((err) => this.handleError(err, task));
    }
    /** Uniform error surface. Asleep/draining → Wake & Retry (never a timer wake). */
    handleError(err, retry, activityId) {
      const details = activityId ? { details: () => {
        const e = this.activity.get(activityId);
        return e ? formatEntry(e) : "No activity entry.";
      } } : {};
      if (isAbortError(err)) return;
      if (err instanceof DaemonError) {
        if (err.needsWake) {
          this.asleep(retry ?? (() => this.client.ping()));
          return;
        }
        if (err.kind === "auth" || err.kind === "unpaired") {
          this.toast.show("aetherd rejected the token — pair again.", "error");
          this.openPairing();
          return;
        }
        if (err.kind === "starting") {
          this.toast.show("aetherd is still starting — try again in a moment.", "warn", details);
          return;
        }
        this.toast.show(describeError(err).message, "error", details);
        return;
      }
      if (err instanceof CollectingJobExistsError) {
        this.toast.show("Another collection is still open for this site. Seal or cancel it first.", "warn");
        if (err.jobId) {
          this.focus = { jobId: err.jobId, title: "Open collection", phase: "stopped", discovered: 0 };
          this.paint();
          this.poller.start();
        }
        return;
      }
      if (err instanceof RateLimitedError) {
        this.toast.show(describeError(err).message, "warn", details);
        return;
      }
      console.error("[Aether]", err);
      this.toast.show(describeError(err).message, "error", details);
    }
    /** A real click that could not be matched to its work: say so, log it. */
    clickMissed(workId, where) {
      this.activity.add({ workId: workId || "?", action: "download", outcome: "missed", code: where === "page" ? "page_changed" : "target_changed" });
      this.toast.show(where === "page" ? "Page changed — try again." : "Click missed — thumbnail changed, try again.", "warn");
    }
    // ─── Flows ───────────────────────────────────────────────────────
    /**
     * One work → one sealed `single` job. Call synchronously from the gesture.
     * Each click writes one activity entry, updated as it progresses. When the
     * daemon is asleep (or goes away mid-submit) the click waits in a pending
     * queue tied to the current pairing and runs once the daemon is ready.
     */
    submitSingle(title, resolve, o = {}) {
      const key = o.workId || title;
      const act = this.activity.add({ workId: o.workId || "?", action: "download", outcome: "started" });
      const until = o.cooldownUntil?.() ?? 0;
      const wait = until - Date.now();
      if (wait > 0) {
        const secs = Math.ceil(wait / 1e3);
        this.toast.show(`${o.siteLabel ?? "Site"} rate limit — this download starts in about ${secs} s.`, "warn");
        this.activity.update(act, { code: "site_cooldown", detail: `starts after the site cooldown (${secs} s)` });
      }
      let work = null;
      const pairing = this.client.pairing.id;
      const checkPairing = () => {
        if (pairing !== this.client.pairing.id) throw new Error("Daemon pairing changed.");
      };
      const sub = new JobSubmitter(this.client, null, void 0, async () => checkPairing());
      const task = async () => {
        checkPairing();
        work ??= await resolve();
        checkPairing();
        if (!o.workId) this.activity.update(act, { workId: work.workId });
        if (!sub.id) {
          await sub.begin({ kind: "single", source: o.source ?? { workId: work.workId } });
        } else await sub.ensureCreated();
        if (sub.nextSeq === 0 && sub.buffered === 0) await sub.add([work]);
        await sub.seal();
        this.root.announce(`Queued ${title}`);
        this.activity.update(act, { outcome: "queued", jobId: sub.id, detail: "" });
        this.singles.set(sub.id, { act, title, last: null });
        this.track(sub.id, title, "sealed");
      };
      const item = { key, title, act, pairing, at: Date.now(), task };
      void this.withDaemon(task, {
        onOutcome: (outcome) => {
          if (outcome === "unreachable") this.pend(item);
          else if (outcome !== "ready") this.activity.update(act, { outcome: "failed", code: outcome === "version_mismatch" ? "version_mismatch" : "not_paired" });
        }
      }).catch((err) => this.singleFailed(item, err));
    }
    singleFailed(item, err) {
      if (item.pairing !== this.client.pairing.id) {
        this.discardAfterPairingChange(item);
        return;
      }
      if (isAbortError(err)) {
        this.activity.update(item.act, { outcome: "canceled", code: "aborted" });
        return;
      }
      if (err instanceof DaemonError && err.needsWake) {
        this.pend(item);
        return;
      }
      const d = describeError(err);
      this.activity.update(item.act, { outcome: "failed", code: d.code, detail: d.detail });
      this.handleError(err, void 0, item.act);
    }
    discardAfterPairingChange(item) {
      this.activity.update(item.act, { outcome: "discarded", code: "pairing_changed" });
      this.toast.show("Download discarded: the daemon pairing changed.", "warn");
    }
    /** Hold a single click until the daemon is ready (deduped by work, capped). */
    pend(item) {
      if (item.pairing !== this.client.pairing.id) {
        this.discardAfterPairingChange(item);
        return;
      }
      const known = this.pending.find((p) => p.key === item.key);
      if (known && known !== item) {
        this.activity.update(item.act, { outcome: "discarded", code: "duplicate", detail: "the same work is already waiting" });
      } else {
        if (!known) {
          if (this.pending.length >= PENDING_MAX) {
            this.activity.update(item.act, { outcome: "discarded", code: "queue_full" });
            this.toast.show(`Too many downloads waiting for aetherd (max ${PENDING_MAX}) — ${item.title} was dropped.`, "warn");
            return;
          }
          this.pending.push(item);
        }
        this.activity.update(item.act, { outcome: "waiting", code: "daemon_asleep" });
      }
      this.schedulePendingExpiry();
      if (!this.focus) this.focus = { jobId: null, title: "aetherd", phase: "asleep", discovered: 0 };
      else this.focus.phase = "asleep";
      this.paint();
    }
    /** Run every waiting click of the current pairing (daemon is ready). */
    flushPending() {
      if (!this.pending.length || this.client.state !== "ready") return;
      this.dropPending((p) => p.pairing !== this.client.pairing.id, "pairing_changed", "the daemon pairing changed");
      const now = Date.now();
      this.dropPending((p) => now - p.at >= PENDING_TTL_MS, "expired", "they waited more than 10 minutes");
      const run = this.pending;
      this.pending = [];
      this.schedulePendingExpiry();
      if (this.focus?.phase === "asleep" && !this.retry) this.focus.phase = "stopped";
      this.paint();
      for (const item of run) {
        this.activity.update(item.act, { outcome: "started", code: "" });
        item.task().catch((err) => this.singleFailed(item, err));
      }
    }
    /** Visibly drop waiting clicks that match. */
    dropPending(match, code, why) {
      const gone = this.pending.filter(match);
      if (!gone.length) return;
      this.pending = this.pending.filter((p) => !match(p));
      for (const p of gone) this.activity.update(p.act, { outcome: "discarded", code });
      const n = gone.length;
      this.toast.show(`${n} waiting download${n === 1 ? "" : "s"} discarded: ${why}.`, "warn", { details: () => gone.map((p) => p.title).join("\n") });
      this.schedulePendingExpiry();
      this.paint();
    }
    schedulePendingExpiry() {
      if (this.pendingTimer !== null) clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
      if (!this.pending.length) return;
      const oldest = Math.min(...this.pending.map((p) => p.at));
      this.pendingTimer = setTimeout(() => {
        this.pendingTimer = null;
        const now = Date.now();
        this.dropPending((p) => now - p.at >= PENDING_TTL_MS, "expired", "they waited more than 10 minutes");
        this.schedulePendingExpiry();
      }, Math.max(0, oldest + PENDING_TTL_MS - Date.now()));
    }
    /** Waiting single clicks (tests, HUD). */
    get pendingCount() {
      return this.pending.length;
    }
    /**
     * Final result of this tab's single jobs, from the polled job counts (a
     * retry or repair reopens the job; its next end updates the entry).
     */
    observeSingles(jobs) {
      for (const j of jobs) {
        const w = this.singles.get(j.id);
        if (!w || !isTerminal(j)) continue;
        const c = j.counts;
        const failed = c.failed + c.unknown;
        let outcome;
        if (j.canceled || j.status === "canceled") outcome = "canceled";
        else if (c.needsBrowser > 0) outcome = "needs_browser";
        else if (failed > 0) outcome = "failed";
        else if (c.saved === 0 && c.skipped > 0) outcome = "skipped";
        else outcome = "saved";
        if (outcome === w.last) continue;
        w.last = outcome;
        const parts = [`${c.saved} saved`, `${c.skipped} skipped`];
        if (failed) parts.push(`${failed} failed`);
        if (c.needsBrowser) parts.push(`${c.needsBrowser} need browser`);
        this.activity.update(w.act, { outcome, code: outcome === "failed" ? "output_failed" : "", detail: parts.join(", ") });
        const details = { details: () => formatEntry(this.activity.get(w.act) ?? { t: 0, site: this.opts.site, workId: "?", action: "download", outcome }) };
        if (outcome === "skipped") this.toast.show(`${w.title}: already archived.`, "info");
        else if (outcome === "failed") this.toast.show(`${w.title}: download failed.`, "error", details);
        if (outcome === "saved" || outcome === "skipped" || outcome === "canceled") this.singles.delete(j.id);
      }
    }
    /** Stream a confirmed review. Keep the iterator and submission across wakes. */
    async runCollection(spec, initial) {
      const control = new CollectionControl();
      const sub = new JobSubmitter(this.client, this.store, void 0, control.checkpoint);
      const it = spec.pages(control)[Symbol.asyncIterator]();
      const options = spec.plan ? { template: spec.plan.template, skipScope: spec.plan.skipScope } : {};
      const progress = { jobId: null, title: spec.title, phase: "collecting", discovered: spec.discovered ?? initial.length };
      this.focus = progress;
      this.paint();
      let queuedInitial = false;
      let finished = false;
      const step = async () => {
        await control.checkpoint();
        if (!sub.id) await sub.begin({ kind: "collection", source: spec.source, options, persist: true });
        else await sub.ensureCreated();
        if (!progress.jobId) {
          const id = sub.id;
          progress.jobId = id;
          this.collections.set(id, control);
          this.mine.add(id);
          this.opts.onJobTracked?.(id);
          this.poller.start();
        }
        if (!queuedInitial) {
          queuedInitial = true;
          await sub.add(initial);
        } else await sub.drain();
        while (!finished) {
          await control.checkpoint();
          let n;
          try {
            n = await it.next();
          } catch (err) {
            control.signal.throwIfAborted();
            progress.stopReason = isAbortError(err) ? "aborted" : err instanceof RateLimitedError ? "rate_limited" : "collector_error";
            finished = true;
            break;
          }
          await control.checkpoint();
          if (n.done) {
            finished = true;
            break;
          }
          if (spec.discovered === void 0) progress.discovered += n.value.works.length;
          progress.phase = "collecting";
          this.paint();
          await sub.add(n.value.works, n.value.cursor);
        }
        const result = spec.result?.();
        progress.stopReason ??= result?.stopReason;
        progress.note = result?.note;
        progress.phase = "submitting";
        this.paint();
        await sub.seal();
        control.signal.throwIfAborted();
        this.collections.delete(progress.jobId);
        progress.phase = "sealed";
        this.paint();
        this.poller.start();
      };
      const run = async () => {
        try {
          await step();
        } catch (err) {
          if (control.signal.aborted) return;
          if (err instanceof DaemonError && err.needsWake) {
            this.focus = progress;
            this.handleError(err, run);
            return;
          }
          if (progress.jobId) this.collections.delete(progress.jobId);
          progress.phase = "stopped";
          this.paint();
          this.handleError(err);
        }
      };
      await run();
    }
  }
  class LRU {
    constructor(capacity) {
      this.capacity = capacity;
    }
    map = /* @__PURE__ */ new Map();
    get size() {
      return this.map.size;
    }
    get(key) {
      const v = this.map.get(key);
      if (v === void 0) return void 0;
      this.map.delete(key);
      this.map.set(key, v);
      return v;
    }
    /** Read without touching recency. */
    peek(key) {
      return this.map.get(key);
    }
    has(key) {
      return this.map.has(key);
    }
    set(key, value) {
      this.map.delete(key);
      this.map.set(key, value);
      while (this.map.size > this.capacity) {
        const oldest = this.map.keys().next();
        if (oldest.done) break;
        this.map.delete(oldest.value);
      }
    }
    delete(key) {
      this.map.delete(key);
    }
    clear() {
      this.map.clear();
    }
  }
  const LOOKUP_CACHE_KEY = "archiveCache";
  const LOOKUP_DEBOUNCE_MS = 150;
  const LOOKUP_MAX_BATCH = 200;
  const LOOKUP_THROTTLE_MS = 5e3;
  const LOOKUP_BACKOFF_MIN_MS = 5e3;
  const LOOKUP_BACKOFF_MAX_MS = 6e4;
  const MEMORY_MAX = 5e3;
  const PERSIST_MAX = 2e4;
  const PERSIST_DELAY_MS = 5e3;
  class WorkLookup {
    constructor(opts) {
      this.opts = opts;
      const { client } = opts;
      this.pairingId = client.pairing.id;
      this.load();
      this.cleanups.push(
        client.onPairing(() => this.pairingChanged()),
        client.onState((s) => {
          if (s === "ready") this.markStale(false);
        }),
        client.onPing((s) => {
          if (s !== "ready" || this.destroyed) return;
          if (!this.sending) {
            this.clearRetry();
            this.backoff = 0;
          }
          if (this.refreshOnReady) {
            this.refreshOnReady = false;
            this.markStale(false);
          } else {
            this.want(this.visibleIds());
            this.schedule(0);
          }
        })
      );
      const onVisible = () => {
        if (!document.hidden) this.refreshOnReady = true;
      };
      const onHide = () => this.flushPersist();
      document.addEventListener("visibilitychange", onVisible);
      window.addEventListener("pagehide", onHide);
      this.cleanups.push(() => {
        document.removeEventListener("visibilitychange", onVisible);
        window.removeEventListener("pagehide", onHide);
      });
    }
    mem = new LRU(MEMORY_MAX);
    /** Positive results of the current pairing, insertion order = recency. */
    persisted = /* @__PURE__ */ new Map();
    dirty = /* @__PURE__ */ new Map();
    pairingId;
    gen = 0;
    pending = /* @__PURE__ */ new Set();
    inFlight = /* @__PURE__ */ new Set();
    sending = false;
    /** Bumped on every pairing change: an older flight's completion is ignored. */
    epoch = 0;
    flushTimer = null;
    persistTimer = null;
    throttleTimer = null;
    lastStale = -Infinity;
    retryTimer = null;
    backoff = 0;
    /** 404 or a daemon older than MIN_DAEMON: off until pairing/version/incarnation changes. */
    offKey = null;
    /** 401: off until the pairing changes. */
    authOff = null;
    refreshOnReady = false;
    sources = /* @__PURE__ */ new Set();
    listeners = /* @__PURE__ */ new Set();
    /** Jobs seen by this tab; status null = submitted here, not polled yet. */
    jobs = /* @__PURE__ */ new Map();
    cleanups = [];
    destroyed = false;
    destroy() {
      this.destroyed = true;
      for (const c of this.cleanups.splice(0)) c();
      for (const t of [this.flushTimer, this.persistTimer, this.throttleTimer, this.retryTimer]) if (t !== null) clearTimeout(t);
      this.flushPersist();
    }
    /** Cached status: WorkStatus, null (not archived) or undefined (unknown). */
    status(id) {
      if (!this.opts.enabled()) return void 0;
      const e = this.mem.peek(id);
      if (e) return e.status;
      return this.persisted.get(id);
    }
    onUpdate(cb) {
      this.listeners.add(cb);
      return () => this.listeners.delete(cb);
    }
    /** Ids currently on screen; re-queried whenever the cache goes stale. */
    addSource(fn) {
      this.sources.add(fn);
      return () => this.sources.delete(fn);
    }
    /**
     * Request ids that are not freshly cached (debounced, batched). Nothing is
     * queued while lookups are blocked: ready, retry and pairing changes
     * re-request the visible ids.
     */
    want(ids) {
      if (!this.opts.enabled() || this.blocked()) return;
      let added = false;
      for (const id of ids) {
        const e = this.mem.get(id);
        if (e && e.gen === this.gen) continue;
        if (this.inFlight.has(id) || this.pending.has(id)) continue;
        this.pending.add(id);
        added = true;
      }
      if (added) this.schedule(LOOKUP_DEBOUNCE_MS);
    }
    /** Re-query everything on screen (badges on, or a setting changed). */
    refresh() {
      this.markStale(false);
      this.schedule(0);
    }
    /** Clears all rendered state (badges off). */
    notifyAll() {
      this.emit([...this.visibleIds()]);
    }
    /**
     * Poll hook. A saved count that grows, or a job that reaches done/canceled,
     * makes the cache stale. A job first seen already finished with saved
     * pages counts too, except in a since=0 replay (page load or daemon
     * restart), which only seeds the tracking.
     */
    observeJobs(jobs, replay = false) {
      let stale = false;
      const finished = (j) => j.status === "done" || j.status === "canceled";
      for (const j of jobs) {
        const prev = this.jobs.get(j.id);
        this.jobs.set(j.id, { saved: j.counts.saved, status: j.status });
        if (!prev) {
          if (!replay && finished(j) && j.counts.saved > 0) stale = true;
          continue;
        }
        if (j.counts.saved > prev.saved) stale = true;
        if (finished(j) && prev.status !== j.status) stale = true;
      }
      if (stale) this.markStale(true);
    }
    /** This tab submitted a job: its later transitions count even in a replay. */
    trackJob(id) {
      if (!this.jobs.has(id)) this.jobs.set(id, { saved: 0, status: null });
    }
    // ─── internals ────────────────────────────────────────────────────
    *visibleIds() {
      for (const src of this.sources) yield* src();
    }
    emit(ids) {
      if (!ids.length) return;
      for (const cb of [...this.listeners]) cb(ids);
    }
    /**
     * Stale-while-revalidate: rendered badges stay until the new response
     * arrives; the generation only decides which responses are accepted.
     * Throttled calls run on the trailing edge so final updates are not lost.
     */
    markStale(throttled) {
      const run = () => {
        this.throttleTimer = null;
        this.lastStale = Date.now();
        this.gen++;
        this.want(this.visibleIds());
      };
      if (!throttled) {
        if (this.throttleTimer !== null) clearTimeout(this.throttleTimer);
        run();
        return;
      }
      if (this.throttleTimer !== null) return;
      const wait = this.lastStale + LOOKUP_THROTTLE_MS - Date.now();
      if (wait <= 0) run();
      else this.throttleTimer = setTimeout(run, wait);
    }
    pairingChanged() {
      const id = this.opts.client.pairing.id;
      if (id !== this.pairingId) {
        this.flushPersist();
        this.pairingId = id;
        this.mem.clear();
        this.pending.clear();
        this.inFlight.clear();
        this.sending = false;
        this.epoch++;
        this.jobs.clear();
        this.authOff = null;
        this.offKey = null;
        this.clearRetry();
        this.backoff = 0;
        this.load();
        this.gen++;
        this.notifyAll();
      }
      this.want(this.visibleIds());
    }
    stateKey() {
      const p = this.opts.client.pairing;
      return `${p.id}
${p.version ?? ""}
${p.incarnation ?? ""}`;
    }
    blocked() {
      const { client } = this.opts;
      if (client.state !== "ready" || !client.identityVerified) return true;
      const p = client.pairing;
      if (this.authOff === p.id) return true;
      if (isKnownOlder(p.version, MIN_DAEMON)) return true;
      if (this.offKey === this.stateKey()) return true;
      return this.retryTimer !== null;
    }
    schedule(delay) {
      if (!this.pending.size) return;
      if (this.flushTimer !== null) clearTimeout(this.flushTimer);
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, delay);
    }
    /** Requeue the batch and retry after a growing delay (5 s → 60 s). */
    retryLater(requeue) {
      requeue();
      this.backoff = Math.min(LOOKUP_BACKOFF_MAX_MS, this.backoff ? this.backoff * 2 : LOOKUP_BACKOFF_MIN_MS);
      this.clearRetry();
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.want(this.visibleIds());
        this.schedule(0);
      }, this.backoff);
    }
    clearRetry() {
      if (this.retryTimer !== null) clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    async flush() {
      if (this.sending || !this.pending.size || !this.opts.enabled() || this.blocked()) return;
      const visible = new Set(this.visibleIds());
      for (const id of this.pending) if (!visible.has(id)) this.pending.delete(id);
      if (!this.pending.size) return;
      const batch = [...this.pending].slice(0, LOOKUP_MAX_BATCH);
      for (const id of batch) {
        this.pending.delete(id);
        this.inFlight.add(id);
      }
      const gen = this.gen;
      const pairing = this.pairingId;
      const epoch = this.epoch;
      const key = this.stateKey();
      this.sending = true;
      let r;
      try {
        r = await this.opts.client.peek(batch);
      } catch {
        r = { ok: false, kind: "transient" };
      }
      if (this.destroyed) return;
      if (epoch !== this.epoch) {
        this.want(this.visibleIds());
        this.schedule(0);
        return;
      }
      this.sending = false;
      for (const id of batch) this.inFlight.delete(id);
      const requeue = () => {
        const visible2 = new Set(this.visibleIds());
        for (const id of batch) if (visible2.has(id)) this.pending.add(id);
      };
      if (r.ok) {
        this.backoff = 0;
        if (gen !== this.gen) requeue();
        else this.accept(batch, r.works);
      } else {
        switch (r.kind) {
          case "not_ready":
          case "stale":
            requeue();
            break;
          case "auth":
            if (this.opts.client.state === "auth_error") this.authOff = pairing;
            else this.retryLater(requeue);
            break;
          case "invalid":
            console.warn("[Aether] lookup rejected a batch (422)", batch.length);
            this.retryLater(requeue);
            break;
          case "transient":
            this.retryLater(requeue);
            break;
          case "unsupported":
            this.offKey = key;
            break;
        }
      }
      this.schedule(0);
    }
    accept(batch, works) {
      const changed = [];
      for (const id of batch) {
        const raw = Object.hasOwn(works, id) ? works[id] : void 0;
        const status = raw && Number.isFinite(raw.saved) && Number.isFinite(raw.total) ? { saved: raw.saved, total: raw.total, ...raw.incomplete ? { incomplete: true } : {} } : null;
        const before = this.status(id);
        this.mem.set(id, { gen: this.gen, status });
        if (!same(before, status)) changed.push(id);
        const stored = this.persisted.get(id);
        if (status) {
          this.persisted.delete(id);
          this.persisted.set(id, status);
          while (this.persisted.size > PERSIST_MAX) {
            const oldest = this.persisted.keys().next();
            if (oldest.done) break;
            this.persisted.delete(oldest.value);
          }
          if (!stored || !same(stored, status)) this.dirty.set(id, status);
        } else if (stored) {
          this.persisted.delete(id);
          this.dirty.set(id, null);
        }
      }
      if (this.dirty.size) this.schedulePersist();
      this.emit(changed);
    }
    // ─── GM persistence (script-private; never page-visible storage) ──
    load() {
      this.persisted = /* @__PURE__ */ new Map();
      if (!this.pairingId) return;
      const raw = getValue(LOOKUP_CACHE_KEY, null);
      if (!raw || raw.v !== 1 || raw.pairing !== this.pairingId || !Array.isArray(raw.works)) return;
      for (const w of raw.works) {
        if (!Array.isArray(w) || typeof w[0] !== "string") continue;
        this.persisted.set(w[0], { saved: Number(w[1]) || 0, total: Number(w[2]) || 0, ...w[3] ? { incomplete: true } : {} });
      }
    }
    schedulePersist() {
      if (this.persistTimer !== null) return;
      this.persistTimer = setTimeout(() => {
        this.persistTimer = null;
        this.flushPersist();
      }, PERSIST_DELAY_MS);
    }
    /** Merge this tab's changes into the stored cache (other tabs write too). */
    flushPersist() {
      if (this.persistTimer !== null) clearTimeout(this.persistTimer);
      this.persistTimer = null;
      if (!this.dirty.size || !this.pairingId) {
        this.dirty.clear();
        return;
      }
      const raw = getValue(LOOKUP_CACHE_KEY, null);
      const merged = /* @__PURE__ */ new Map();
      if (raw && raw.v === 1 && raw.pairing === this.pairingId && Array.isArray(raw.works)) {
        for (const w of raw.works) if (Array.isArray(w) && typeof w[0] === "string") merged.set(w[0], w);
      }
      for (const [id, s] of this.dirty) {
        merged.delete(id);
        if (s) merged.set(id, [id, s.saved, s.total, s.incomplete ? 1 : 0]);
      }
      this.dirty.clear();
      const works = [...merged.values()].slice(-PERSIST_MAX);
      setValue(LOOKUP_CACHE_KEY, { v: 1, pairing: this.pairingId, works });
    }
  }
  function same(a, b) {
    if (!a || !b) return (a ?? null) === b;
    return a.saved === b.saved && a.total === b.total && !!a.incomplete === !!b.incomplete;
  }
  function isComplete(s) {
    return s.total > 0 && s.saved >= s.total && !s.incomplete;
  }
  const LOCALE_PREFIX = /^\/(?:en|ja|ko|zh|zh-tw)(?=\/|$)/i;
  function stripLocale(pathname) {
    const p = pathname.replace(LOCALE_PREFIX, "");
    return p === "" ? "/" : p;
  }
  class Router {
    constructor(routes, opts = {}) {
      this.routes = routes;
      this.opts = opts;
      this.loc = opts.location ?? (() => location.href);
    }
    generation = 0;
    href = null;
    controller = null;
    teardown = null;
    currentName = null;
    cleanups = [];
    debounce = null;
    loc;
    get current() {
      return this.currentName;
    }
    get gen() {
      return this.generation;
    }
    start() {
      const check = () => this.check();
      const unsub = this.opts.subscribe?.(check) ?? null;
      if (unsub) this.cleanups.push(unsub);
      window.addEventListener("popstate", check);
      window.addEventListener("pageshow", check);
      this.cleanups.push(() => {
        window.removeEventListener("popstate", check);
        window.removeEventListener("pageshow", check);
      });
      if (!unsub) {
        const mo = new MutationObserver(() => {
          if (this.debounce !== null) clearTimeout(this.debounce);
          this.debounce = setTimeout(check, this.opts.debounceMs ?? 150);
        });
        mo.observe(document.documentElement, { childList: true, subtree: true });
        this.cleanups.push(() => mo.disconnect());
      }
      this.check();
    }
    stop() {
      this.unmount();
      for (const c of this.cleanups.splice(0)) c();
      if (this.debounce !== null) clearTimeout(this.debounce);
      this.href = null;
    }
    /** Re-evaluate the location; remounts only when href changed. */
    check() {
      const href = this.loc();
      if (href === this.href) return;
      this.href = href;
      this.unmount();
      const url = new URL(href);
      const path = stripLocale(url.pathname);
      for (const r of this.routes) {
        const params = r.match(path, url);
        if (params === null) continue;
        this.mountRoute(r, url, path, params);
        return;
      }
    }
    unmount() {
      this.generation++;
      this.controller?.abort();
      this.controller = null;
      const t = this.teardown;
      this.teardown = null;
      this.currentName = null;
      if (t) {
        try {
          t();
        } catch (err) {
          console.error("[Aether] route teardown", err);
        }
      }
    }
    mountRoute(r, url, path, params) {
      const gen = this.generation;
      const controller = new AbortController();
      this.controller = controller;
      this.currentName = r.name;
      const ctx = {
        url,
        path,
        params,
        signal: controller.signal,
        generation: gen,
        isCurrent: () => this.generation === gen
      };
      const adopt = (t) => {
        if (!t) return;
        if (this.generation === gen) this.teardown = t;
        else t();
      };
      try {
        const res = r.mount(ctx);
        if (res instanceof Promise) res.then(adopt, (err) => console.error("[Aether] route mount", err));
        else adopt(res);
      } catch (err) {
        console.error("[Aether] route mount", err);
      }
    }
  }
  class RafScheduler {
    reads = [];
    writes = [];
    frame = null;
    /** The frame was requested with the setTimeout fallback (no rAF). */
    viaTimeout = false;
    /** Queue a read (layout measurement) and an optional write for the next frame. */
    schedule(read, write) {
      this.reads.push(read);
      if (write) this.writes.push(write);
      if (this.frame !== null) return;
      if (typeof requestAnimationFrame === "function") {
        this.viaTimeout = false;
        this.frame = requestAnimationFrame(() => this.run());
      } else {
        this.viaTimeout = true;
        this.frame = setTimeout(() => this.run(), 16);
      }
    }
    run() {
      this.frame = null;
      const reads = this.reads;
      const writes = this.writes;
      this.reads = [];
      this.writes = [];
      for (const r of reads) r();
      for (const w of writes) w();
    }
    cancel() {
      if (this.frame !== null) {
        if (this.viaTimeout) clearTimeout(this.frame);
        else if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.frame);
      }
      this.frame = null;
      this.reads = [];
      this.writes = [];
    }
  }
  const INSET$1 = 6;
  const BADGE_H = 18;
  const BADGE_CHAR_W = 7;
  const BADGE_PAD_W = 10;
  const SCROLL_IDLE_MS = 150;
  const HIT_TEST_MS = 120;
  const HIT_TEST_MAX_WAIT_MS = 500;
  function badgeLabel(s) {
    return isComplete(s) ? "✓" : `${s.saved}/${s.total}${s.incomplete ? "!" : ""}`;
  }
  function badgeWidth(label) {
    return Math.max(BADGE_H, BADGE_PAD_W + BADGE_CHAR_W * [...label].length);
  }
  class BadgeOverlay {
    constructor(opts) {
      this.opts = opts;
      this.container = h("div", { class: "badges", "aria-hidden": "true" });
      opts.root.layer.prepend(this.container);
    }
    container;
    /** Thumbnails near the viewport (IntersectionObserver), with or without an id yet. */
    intersecting = /* @__PURE__ */ new Set();
    /** Intersecting thumbnails that resolve to a work id → that id. */
    near = /* @__PURE__ */ new Map();
    observed = /* @__PURE__ */ new Set();
    badges = /* @__PURE__ */ new Map();
    /** Not yet hit-tested or covered by a page element. */
    occluded = /* @__PURE__ */ new Set();
    free = [];
    clip = /* @__PURE__ */ new WeakMap();
    removalBatches = 0;
    raf = new RafScheduler();
    io = null;
    mo = null;
    ro = null;
    mutations = [];
    mutationsQueued = false;
    scrollTimer = null;
    hitTimer = null;
    /** When the pending (debounced) hit test was first requested. */
    hitSince = null;
    layoutQueued = false;
    attached = false;
    cleanups = [];
    attach() {
      if (this.attached) return;
      this.attached = true;
      const { lookup } = this.opts;
      this.cleanups.push(
        lookup.onUpdate(() => this.layout()),
        lookup.addSource(() => this.near.values())
      );
      if (typeof ResizeObserver === "function") this.ro = new ResizeObserver(() => this.layout());
      if (typeof IntersectionObserver === "function") {
        this.io = new IntersectionObserver((entries) => {
          for (const e of entries) {
            if (e.isIntersecting) this.enter(e.target);
            else this.exit(e.target);
          }
          this.opts.lookup.want(this.near.values());
          this.layout();
        }, { rootMargin: "200px" });
      }
      this.mo = new MutationObserver((records) => {
        this.mutations.push(...records);
        if (this.mutationsQueued) return;
        this.mutationsQueued = true;
        this.raf.schedule(() => this.applyMutations());
      });
      this.mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["href"] });
      for (const el of document.querySelectorAll(this.opts.selector)) this.observe(el);
      const onScroll = () => {
        this.container.classList.add("scrolling");
        if (this.scrollTimer !== null) clearTimeout(this.scrollTimer);
        this.scrollTimer = setTimeout(() => {
          this.scrollTimer = null;
          this.container.classList.remove("scrolling");
          this.layout();
        }, SCROLL_IDLE_MS);
      };
      const onResize = () => this.layout();
      const onLoad = (e) => {
        if (e.target instanceof HTMLImageElement) this.layout();
      };
      const onInput = () => this.scheduleHitTest();
      window.addEventListener("scroll", onScroll, { capture: true, passive: true });
      window.addEventListener("resize", onResize, { passive: true });
      document.addEventListener("load", onLoad, true);
      document.addEventListener("pointerup", onInput, { capture: true, passive: true });
      document.addEventListener("keyup", onInput, { capture: true, passive: true });
      this.cleanups.push(() => {
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("resize", onResize);
        document.removeEventListener("load", onLoad, true);
        document.removeEventListener("pointerup", onInput, true);
        document.removeEventListener("keyup", onInput, true);
      });
      if (!this.io) {
        this.opts.lookup.want(this.near.values());
        this.layout();
      }
    }
    detach() {
      if (!this.attached) return;
      this.attached = false;
      for (const c of this.cleanups.splice(0)) c();
      this.io?.disconnect();
      this.ro?.disconnect();
      this.mo?.disconnect();
      this.io = this.ro = this.mo = null;
      this.raf.cancel();
      for (const t of [this.scrollTimer, this.hitTimer]) if (t !== null) clearTimeout(t);
      this.scrollTimer = this.hitTimer = null;
      this.hitSince = null;
      this.layoutQueued = false;
      this.mutationsQueued = false;
      this.mutations = [];
      this.container.classList.remove("scrolling");
      this.observed.clear();
      this.intersecting.clear();
      this.near.clear();
      this.clear();
    }
    /** Remove every badge (badges turned off); the next layout redraws. */
    clear() {
      for (const el of [...this.badges.keys()]) this.release(el);
      this.occluded.clear();
    }
    /** Re-place badges on the next frame. */
    layout() {
      if (this.layoutQueued) return;
      this.layoutQueued = true;
      let placed = [];
      this.raf.schedule(() => {
        this.layoutQueued = false;
        placed = this.measure();
      }, () => {
        this.paint(placed);
        this.scheduleHitTest();
      });
    }
    /** Returns true when a newly observed element got an id (no-IO fallback). */
    observe(el) {
      if (this.observed.has(el) || this.opts.exclude?.(el)) return false;
      this.observed.add(el);
      if (this.io) {
        this.io.observe(el);
        return false;
      }
      return this.enter(el);
    }
    enter(el) {
      if (!this.observed.has(el)) return false;
      this.intersecting.add(el);
      this.ro?.observe(el);
      return this.refreshId(el);
    }
    exit(el) {
      this.intersecting.delete(el);
      this.near.delete(el);
      this.ro?.unobserve(el);
      this.release(el);
    }
    forget(el) {
      this.observed.delete(el);
      this.exit(el);
      this.io?.unobserve(el);
    }
    /**
     * Re-read the work id of an intersecting thumbnail. An element that no
     * longer matches the selector or has no id (a recycled anchor) loses its
     * badge. Returns whether the id changed.
     */
    refreshId(el) {
      if (!this.intersecting.has(el)) return false;
      const before = this.near.get(el);
      const id = el.matches(this.opts.selector) ? this.opts.getWorkId(el) : null;
      if (id) this.near.set(el, id);
      else {
        this.near.delete(el);
        this.release(el);
      }
      return (id ?? void 0) !== before;
    }
    applyMutations() {
      this.mutationsQueued = false;
      const records = this.mutations;
      this.mutations = [];
      const { selector } = this.opts;
      let bodyLevel = false;
      const removedRoots = [];
      const touched = /* @__PURE__ */ new Set();
      for (const m of records) {
        if (m.type === "attributes") {
          if (m.target instanceof Element) {
            const t = this.observed.has(m.target) ? m.target : m.target.closest(selector);
            if (t) touched.add(t);
          }
          continue;
        }
        if (m.target === document.body) bodyLevel = true;
        const host = m.target instanceof Element ? m.target.closest(selector) : null;
        if (host) touched.add(host);
        for (const n of m.removedNodes) if (n instanceof Element) removedRoots.push(n);
        for (const n of m.addedNodes) {
          if (!(n instanceof Element)) continue;
          if (n.matches(selector)) touched.add(n);
          for (const el of n.querySelectorAll(selector)) touched.add(el);
        }
      }
      let relayout = false;
      if (removedRoots.length) {
        const full = ++this.removalBatches % 32 === 0;
        for (const el of this.observed) {
          if (el.isConnected || !full && !removedRoots.some((r) => r === el || r.contains(el))) continue;
          if (this.badges.has(el) || this.near.has(el)) relayout = true;
          this.forget(el);
        }
      }
      for (const el of touched) {
        if (!el.isConnected) continue;
        this.clip.delete(el);
        if (this.observe(el)) relayout = true;
        else if (this.refreshId(el)) relayout = true;
        else if (this.intersecting.has(el)) relayout = true;
      }
      if (relayout) {
        this.opts.lookup.want(this.near.values());
        this.layout();
      }
      if (bodyLevel) this.scheduleHitTest();
    }
    /** Nearest scrolling ancestor (cached): badges are clipped to its box. */
    scrollParent(el) {
      if (this.clip.has(el)) return this.clip.get(el) ?? null;
      let found = null;
      for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (/(auto|scroll|hidden|clip)/.test(`${cs.overflowX} ${cs.overflowY}`)) {
          found = p;
          break;
        }
      }
      this.clip.set(el, found);
      return found;
    }
    measure() {
      const out = [];
      if (!this.opts.enabled()) return out;
      const fresh = [];
      const min = this.opts.minSize ?? 48;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      for (const el of [...this.near.keys()]) {
        if (!el.isConnected || this.opts.exclude?.(el)) continue;
        const id = el.matches(this.opts.selector) ? this.opts.getWorkId(el) : null;
        if (!id) {
          this.near.delete(el);
          continue;
        }
        if (id !== this.near.get(el)) {
          this.near.set(el, id);
          fresh.push(id);
        }
        const status = this.opts.lookup.status(id);
        if (!status) continue;
        const r = el.getBoundingClientRect();
        if (r.width < min || r.height < min) continue;
        const x = r.left + INSET$1;
        const y = r.bottom - INSET$1 - BADGE_H;
        let left = 0;
        let top = 0;
        let right = vw;
        let bottom = vh;
        const sp = this.scrollParent(el);
        if (sp) {
          const c = sp.getBoundingClientRect();
          left = Math.max(left, c.left);
          top = Math.max(top, c.top);
          right = Math.min(right, c.right);
          bottom = Math.min(bottom, c.bottom);
        }
        const w = badgeWidth(badgeLabel(status));
        if (x < left || y < top || x + w > right || y + BADGE_H > bottom) continue;
        out.push({ el, id, x, y, status });
      }
      if (fresh.length) this.opts.lookup.want(fresh);
      return out;
    }
    paint(placed) {
      const keep = /* @__PURE__ */ new Set();
      for (const p of placed) {
        keep.add(p.el);
        let b = this.badges.get(p.el);
        if (!b) {
          b = this.free.pop() ?? h("div", { class: "badge" });
          this.badges.set(p.el, b);
          this.occluded.add(p.el);
          this.container.append(b);
        }
        const cls = isComplete(p.status) ? "badge ok" : "badge partial";
        const label = badgeLabel(p.status);
        const transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px)`;
        const hidden = this.occluded.has(p.el);
        if (b.className !== cls) b.className = cls;
        if (b.textContent !== label) b.textContent = label;
        if (b.style.transform !== transform) b.style.transform = transform;
        if (b.hidden !== hidden) b.hidden = hidden;
      }
      for (const el of [...this.badges.keys()]) if (!keep.has(el)) this.release(el);
    }
    release(el) {
      const b = this.badges.get(el);
      if (!b) return;
      this.badges.delete(el);
      this.occluded.delete(el);
      b.remove();
      if (this.free.length < 64) this.free.push(b);
    }
    /** Debounced, but never postponed more than HIT_TEST_MAX_WAIT_MS. */
    scheduleHitTest() {
      const now = Date.now();
      if (this.hitSince === null) this.hitSince = now;
      const wait = Math.max(0, Math.min(HIT_TEST_MS, this.hitSince + HIT_TEST_MAX_WAIT_MS - now));
      if (this.hitTimer !== null) clearTimeout(this.hitTimer);
      this.hitTimer = setTimeout(() => {
        this.hitTimer = null;
        this.hitSince = null;
        let results = null;
        this.raf.schedule(() => {
          results = this.hitTest();
        }, () => {
          if (results) this.applyHits(results);
        });
      }, wait);
    }
    /** Read phase: which badges sit under a page element (sticky header, popover). */
    hitTest() {
      if (this.container.classList.contains("scrolling")) return null;
      const host = this.opts.root.host;
      const results = [];
      for (const [el, b] of this.badges) {
        const r = el.getBoundingClientRect();
        const x = r.left + INSET$1 + BADGE_H / 2;
        const y = r.bottom - INSET$1 - BADGE_H / 2;
        const hits = document.elementsFromPoint?.(x, y) ?? [];
        const top = hits.find((n) => n !== host && !host.contains(n));
        results.push([b, el, !!top && top !== el && !el.contains(top)]);
      }
      return results;
    }
    /** Write phase: hide covered badges. */
    applyHits(results) {
      for (const [b, el, covered] of results) {
        if (this.badges.get(el) !== b) continue;
        if (covered) this.occluded.add(el);
        else this.occluded.delete(el);
        if (b.hidden !== covered) b.hidden = covered;
      }
    }
  }
  const BTN = 30;
  const INSET = 6;
  class HoverButton {
    constructor(opts) {
      this.opts = opts;
      const label = opts.label ?? "Download with Aether (D)";
      this.button = h("button", { type: "button", class: "thumb-btn", title: label, "aria-label": label, hidden: true }, "⬇");
      this.button.addEventListener("pointerdown", (e) => {
        if (!isUserActivation(e, this.opts) || e.button > 0) return;
        this.press = this.target && this.workId ? { target: this.target, workId: this.workId, canceled: false } : null;
        try {
          this.button.setPointerCapture(e.pointerId);
        } catch {
        }
      });
      this.button.addEventListener("pointercancel", () => {
        if (this.press) this.press.canceled = true;
      });
      this.button.addEventListener("pointerup", (e) => {
        if (this.press && !this.inside(e)) this.press.canceled = true;
      });
      this.button.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") this.press = null;
      });
      this.button.addEventListener("click", (e) => {
        const press = this.press;
        this.press = null;
        if (press) {
          if (press.canceled) return;
          this.activate(press.target, press.workId, e);
          return;
        }
        if (this.target && this.workId) this.activate(this.target, this.workId, e);
      });
      this.button.addEventListener("pointerenter", () => this.cancelHide());
      this.button.addEventListener("pointerleave", (e) => {
        const to = e.relatedTarget;
        if (to instanceof Node && this.target?.contains(to)) return;
        this.scheduleHide();
      });
      this.button.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          const back = this.returnFocus;
          this.returnFocus = null;
          this.hide();
          back?.focus();
        }
      });
      opts.root.layer.append(this.button);
    }
    button;
    target = null;
    workId = null;
    /**
     * The press in progress on the button: set on pointerdown (with pointer
     * capture, so moving over other thumbnails cannot retarget it), marked
     * canceled on pointercancel or a release outside the button, consumed by
     * the click that follows.
     */
    press = null;
    hideTimer = null;
    scrollHidden = false;
    returnFocus = null;
    pinned = /* @__PURE__ */ new Map();
    attached = false;
    get current() {
      return this.target;
    }
    get visible() {
      return !this.button.hidden;
    }
    attach() {
      if (this.attached) return;
      this.attached = true;
      document.addEventListener("pointerdown", this.onDocDown, true);
      document.addEventListener("pointerover", this.onOver, true);
      document.addEventListener("pointerout", this.onOut, true);
      document.addEventListener("pointermove", this.onMove, { capture: true, passive: true });
      window.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
      document.addEventListener("keydown", this.onKey);
    }
    detach() {
      if (!this.attached) return;
      this.attached = false;
      this.press = null;
      document.removeEventListener("pointerdown", this.onDocDown, true);
      document.removeEventListener("pointerover", this.onOver, true);
      document.removeEventListener("pointerout", this.onOut, true);
      document.removeEventListener("pointermove", this.onMove, true);
      window.removeEventListener("scroll", this.onScroll, true);
      document.removeEventListener("keydown", this.onKey);
      this.hide();
    }
    /** Register an extra target (e.g. the main artwork image). */
    pin(el, workId) {
      this.pinned.set(el, workId);
      return () => {
        this.pinned.delete(el);
        if (this.target === el) this.hide();
      };
    }
    resolve(node) {
      if (!(node instanceof Element)) return null;
      for (const [el2, id] of this.pinned) if (el2.contains(node)) return { el: el2, workId: id };
      const el = node.closest(this.opts.selector);
      if (!el) return null;
      const workId = this.opts.getWorkId(el);
      return workId ? { el, workId } : null;
    }
    /** The work id `el` resolves to right now (pinned targets keep their id). */
    currentWorkId(el) {
      const pinned = this.pinned.get(el);
      if (pinned !== void 0) return pinned;
      return el.matches(this.opts.selector) ? this.opts.getWorkId(el) : null;
    }
    /**
     * The single activation gate: real user input only, and the thumbnail must
     * still be in the document and still resolve to the work it showed when
     * hovered (SPA grids recycle nodes under the pointer).
     */
    activate(target, workId, e) {
      if (!isUserActivation(e, this.opts)) return false;
      if (!target.isConnected || this.currentWorkId(target) !== workId) {
        this.hide();
        this.opts.onMiss?.(workId);
        return false;
      }
      this.opts.onActivate(target, workId, e);
      return true;
    }
    /** Is the pointer event inside the button? Unknown geometry counts as inside. */
    inside(e) {
      const r = this.button.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return true;
      return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    }
    /** A press that started anywhere else ends any stale press of ours. */
    onDocDown = (e) => {
      if (!this.opts.root.owns(e.target)) this.press = null;
    };
    onOver = (e) => {
      if (this.opts.root.owns(e.target)) {
        this.cancelHide();
        return;
      }
      const hit = this.resolve(e.target);
      if (hit) this.show(hit.el, hit.workId);
    };
    onOut = (e) => {
      if (!this.target || this.opts.root.owns(e.target)) return;
      const to = e.relatedTarget;
      if (this.opts.root.owns(to)) return;
      if (to instanceof Node && this.target.contains(to)) return;
      this.scheduleHide();
    };
    onMove = (e) => {
      if (!this.scrollHidden) return;
      this.scrollHidden = false;
      const pe = e;
      const at = document.elementFromPoint?.(pe.clientX, pe.clientY) ?? pe.target;
      const hit = this.resolve(at);
      if (hit) this.show(hit.el, hit.workId);
    };
    onScroll = () => {
      if (this.button.hidden || this.press) return;
      this.hide();
      this.scrollHidden = true;
    };
    onKey = (e) => {
      if (!isUserActivation(e, this.opts) || this.opts.root.isEngaged() || !isPlainShortcut(e)) return;
      if (!this.target || !this.workId) return;
      if (e.key === "d" || e.key === "D") {
        e.preventDefault();
        e.stopPropagation();
        this.activate(this.target, this.workId, e);
      } else if (e.key === "F2" && !this.button.hidden) {
        e.preventDefault();
        this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        this.button.focus();
      }
    };
    show(el, workId) {
      this.cancelHide();
      if (this.press && !this.press.canceled && el !== this.press.target) return;
      const r = el.getBoundingClientRect();
      const x = Math.max(0, r.left + INSET);
      const y = Math.max(0, r.top + INSET);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (r.bottom < 0 || r.right < 0 || vw > 0 && r.left > vw || vh > 0 && r.top > vh) return;
      const top = document.elementFromPoint?.(x + BTN / 2, y + BTN / 2) ?? null;
      if (top && top !== el && !el.contains(top) && !this.opts.root.owns(top)) {
        this.hide();
        return;
      }
      this.target = el;
      this.workId = workId;
      this.button.style.left = `${x}px`;
      this.button.style.top = `${y}px`;
      this.button.hidden = false;
    }
    hide() {
      this.cancelHide();
      if (this.press && !this.press.canceled) return;
      this.target = null;
      this.workId = null;
      this.button.hidden = true;
    }
    scheduleHide() {
      this.cancelHide();
      this.hideTimer = setTimeout(() => this.hide(), this.opts.graceMs ?? 120);
    }
    cancelHide() {
      if (this.hideTimer !== null) clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }
  const INDEX_RECORD_CAPACITY = 200;
  class PreviewEngine {
    constructor(root, adapter, settings, opts = {}) {
      this.root = root;
      this.adapter = adapter;
      this.settings = settings;
      this.opts = opts;
      this.img = h("img", { alt: "" });
      if (adapter.referrerPolicy) this.img.referrerPolicy = adapter.referrerPolicy;
      this.bar = h("div", { class: "preview-bar" });
      this.wrap = h("div", { class: "preview", hidden: true, "aria-hidden": "true" }, this.img, this.bar);
      root.layer.append(this.wrap);
      this.img.addEventListener("load", () => this.onImageLoad());
    }
    wrap;
    img;
    bar;
    generation = 0;
    armed = null;
    timer = null;
    showing = null;
    upgrade = null;
    /** Last viewed page per work (bounded). */
    indexRecord = new LRU(INDEX_RECORD_CAPACITY);
    attached = false;
    get visible() {
      return !this.wrap.hidden;
    }
    get state() {
      return this.showing;
    }
    get currentGeneration() {
      return this.generation;
    }
    attach() {
      if (this.attached) return;
      this.attached = true;
      document.addEventListener("mouseover", this.onOver, true);
      document.addEventListener("mouseout", this.onOut, true);
      document.addEventListener("keydown", this.onKey);
    }
    detach() {
      if (!this.attached) return;
      this.attached = false;
      document.removeEventListener("mouseover", this.onOver, true);
      document.removeEventListener("mouseout", this.onOut, true);
      document.removeEventListener("keydown", this.onKey);
      this.hide();
    }
    thumbOf(node) {
      return node instanceof Element ? node.closest(this.adapter.selector) : null;
    }
    onOver = (e) => {
      if (this.root.owns(e.target)) return;
      const thumb = this.thumbOf(e.target);
      if (!thumb) return;
      if (thumb === this.armed || thumb === this.showing?.thumb) return;
      const s = this.settings();
      if (!s.previewEnabled) return;
      this.hide();
      this.armed = thumb;
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.armed === thumb) this.show(thumb);
      }, s.previewDelay);
    };
    onOut = (e) => {
      const thumb = this.thumbOf(e.target);
      if (!thumb || thumb !== this.armed && thumb !== this.showing?.thumb) return;
      const to = e.relatedTarget;
      if (to instanceof Node && thumb.contains(to)) return;
      if (this.root.owns(to)) return;
      this.hide();
    };
    onKey = (e) => {
      if (!isUserActivation(e, this.opts)) return;
      if (!this.showing || this.root.isEngaged() || !isPlainShortcut(e)) return;
      if (!this.stillCurrent(this.showing)) {
        this.hide();
        return;
      }
      switch (e.key) {
        case "ArrowRight":
        case " ":
          if (this.showing.urls.length > 1) {
            e.preventDefault();
            this.navigate(1);
          }
          break;
        case "ArrowLeft":
          if (this.showing.urls.length > 1) {
            e.preventDefault();
            this.navigate(-1);
          }
          break;
        case "Escape":
          this.hide();
          break;
        case "z":
        case "Z":
          if (this.adapter.getZoomUrl) {
            e.preventDefault();
            this.zoom();
          }
          break;
      }
    };
    stillCurrent(s) {
      return s.thumb.isConnected && this.adapter.getWorkId(s.thumb) === s.workId;
    }
    onWheel = (e) => {
      const s = this.showing;
      if (!s || s.urls.length <= 1 || this.wrap.hidden || !isUserActivation(e, this.opts)) return;
      if (!this.stillCurrent(s)) return this.hide();
      const inside = (r) => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (!inside(s.thumb.getBoundingClientRect()) && !inside(this.wrap.getBoundingClientRect())) return;
      e.preventDefault();
      this.navigate(e.deltaY > 0 ? 1 : -1);
    };
    show(thumb) {
      const urls = this.adapter.getPreviewUrls(thumb);
      this.armed = null;
      if (!urls.length && !this.adapter.resolvePreviewUrls) return;
      const gen = ++this.generation;
      const workId = this.adapter.getWorkId(thumb);
      if (!urls.length && !workId) return;
      const saved = workId ? this.indexRecord.get(workId) ?? 0 : 0;
      this.showing = { thumb, workId, urls, index: urls.length ? Math.min(saved, urls.length - 1) : 0, zoomed: false };
      const s = this.settings();
      this.img.style.maxHeight = `${s.previewMaxHeight}vh`;
      this.img.style.maxWidth = `${s.previewMaxWidth}vw`;
      this.paintBar();
      this.load();
      const resolveUrls = this.adapter.resolvePreviewUrls;
      if (resolveUrls) {
        this.upgrade?.abort();
        const ctrl = new AbortController();
        this.upgrade = ctrl;
        const resolve = () => resolveUrls.call(this.adapter, thumb, ctrl.signal);
        const delay = urls.length ? this.adapter.upgradeDelayMs : 0;
        const request = delay ? sleep(delay, ctrl.signal).then(() => {
          if (ctrl.signal.aborted || !this.showing || !this.stillCurrent(this.showing)) return [];
          return resolve();
        }) : resolve();
        request.then((more) => {
          const cur = this.showing;
          if (gen !== this.generation || !cur || !this.stillCurrent(cur) || !more.length) return;
          const same2 = more.length === cur.urls.length && more.every((u, i) => u === cur.urls[i]);
          if (same2) {
            this.paintBar();
            return;
          }
          cur.urls = more;
          cur.index = Math.min(urls.length > 1 ? cur.index : saved, more.length - 1);
          this.paintBar();
          this.syncWheel();
          if (this.img.getAttribute("src") !== more[cur.index]) this.load();
        }).catch(() => void 0);
      }
    }
    // A non-passive document listener can block normal page scrolling.
    syncWheel() {
      if (this.attached && this.visible && (this.showing?.urls.length ?? 0) > 1) {
        document.addEventListener("wheel", this.onWheel, { passive: false });
      } else {
        document.removeEventListener("wheel", this.onWheel);
      }
    }
    hide() {
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = null;
      this.armed = null;
      this.upgrade?.abort();
      this.upgrade = null;
      if (this.showing) this.generation++;
      this.showing = null;
      this.syncWheel();
      this.wrap.hidden = true;
      this.img.removeAttribute("src");
    }
    navigate(delta) {
      const s = this.showing;
      if (!s) return;
      const next = s.index + delta;
      if (next < 0 || next >= s.urls.length) return;
      s.index = next;
      s.zoomed = false;
      if (s.workId) this.indexRecord.set(s.workId, next);
      this.paintBar();
      this.load();
    }
    zoom() {
      const s = this.showing;
      const url = s && this.adapter.getZoomUrl?.(s.thumb);
      if (!s || !url) return;
      s.zoomed = true;
      this.img.src = url;
      this.paintBar();
    }
    load() {
      const s = this.showing;
      const url = s?.urls[s.index];
      if (!s || !url) return;
      this.img.src = url;
      const nextUrl = s.urls[s.index + 1];
      if (nextUrl) {
        const pre = new Image();
        if (this.adapter.referrerPolicy) pre.referrerPolicy = this.adapter.referrerPolicy;
        pre.src = nextUrl;
      }
    }
    paintBar() {
      const s = this.showing;
      if (!s) return;
      const meta = this.adapter.getWorkMeta(s.thumb);
      const parts = [];
      if (s.urls.length > 1) parts.push(`${s.index + 1} / ${s.urls.length}`);
      if (meta?.width && meta.height) parts.push(`${meta.width} × ${meta.height}`);
      if (meta?.fileSize) parts.push(meta.fileSize);
      if (meta?.format) parts.push(meta.format.toUpperCase());
      if (s.zoomed) parts.push("full size");
      this.bar.textContent = parts.join("  ·  ");
      this.bar.hidden = parts.length === 0;
    }
    onImageLoad() {
      const s = this.showing;
      if (!s) return;
      if (!this.stillCurrent(s)) return this.hide();
      this.wrap.hidden = false;
      this.syncWheel();
      const r = s.thumb.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const w = this.wrap.offsetWidth || 400;
      const ht = this.wrap.offsetHeight || 300;
      const gap = 12;
      let left = r.right + gap;
      if (vw - r.right < w + gap) left = r.left >= w + gap ? r.left - w - gap : Math.max(0, vw - w - gap);
      const top = Math.max(8, Math.min(r.top + r.height / 2 - ht / 2, vh - ht - 8));
      this.wrap.style.left = `${left}px`;
      this.wrap.style.top = `${top}px`;
    }
  }
  const COOLDOWN_PREFIX = "cooldown:";
  const DEFAULT_COOLDOWN_MS = 3e4;
  const MAX_COOLDOWN_MS = 10 * 6e4;
  function parseRetryAfter(value, now = Date.now()) {
    if (!value) return DEFAULT_COOLDOWN_MS;
    const v = value.trim();
    let ms;
    if (/^\d+$/.test(v)) ms = Number.parseInt(v, 10) * 1e3;
    else {
      const t = Date.parse(v);
      ms = Number.isNaN(t) ? DEFAULT_COOLDOWN_MS : t - now;
    }
    return Math.min(MAX_COOLDOWN_MS, Math.max(1e3, ms));
  }
  class RateLimiter {
    constructor(host, minSpacingMs, deps = {}) {
      this.host = host;
      this.minSpacingMs = minSpacingMs;
      this.now = deps.now ?? Date.now;
      this.wait = deps.wait ?? sleep;
    }
    last = 0;
    chain = Promise.resolve();
    now;
    wait;
    get key() {
      return COOLDOWN_PREFIX + this.host;
    }
    /** Epoch ms until which every tab must hold off this host (0 = none). */
    cooldownUntil() {
      return getValue(this.key, 0);
    }
    /** Record a 429 for all tabs. */
    noteTooManyRequests(retryAfter) {
      const until = this.now() + parseRetryAfter(retryAfter, this.now());
      if (until > this.cooldownUntil()) setValue(this.key, until);
      return until;
    }
    /**
     * Wait for this tab's turn: serialised, spaced by minSpacingMs, and held
     * while a cross-tab cooldown is active.
     */
    acquire(signal) {
      const turn = this.chain.then(async () => {
        for (; ; ) {
          const cool = this.cooldownUntil() - this.now();
          const spacing = this.last + this.minSpacingMs - this.now();
          const delay = Math.max(cool, spacing, 0);
          if (delay <= 0) break;
          await this.wait(delay, signal);
        }
        this.last = this.now();
      });
      this.chain = turn.catch(() => void 0);
      return turn;
    }
  }
  const HOST = "www.pixiv.net";
  const ORIGIN = `https://${HOST}`;
  const SPACING_MS = 500;
  const ARTWORK_CACHE_SIZE = 200;
  class PixivApiError extends Error {
    constructor(path, status, message, pixivMessage2 = "") {
      super(`${path}: ${message}`);
      this.path = path;
      this.status = status;
      this.pixivMessage = pixivMessage2;
      this.name = "PixivApiError";
    }
  }
  function pixivMessage(text) {
    try {
      const j = JSON.parse(text);
      return j && typeof j.message === "string" ? j.message.slice(0, 200) : "";
    } catch {
      return "";
    }
  }
  function limitedJsonFetcher(limiter) {
    return async (path, signal) => {
      const res = await siteFetch(ORIGIN + path, limiter, signal, "application/json");
      if (res.status !== 200) {
        const msg = pixivMessage(res.text);
        throw new PixivApiError(path, res.status, msg ? `HTTP ${res.status}: ${msg}` : `HTTP ${res.status}`, msg);
      }
      try {
        return JSON.parse(res.text);
      } catch {
        throw new PixivApiError(path, res.status, "invalid JSON");
      }
    };
  }
  function createLimiter() {
    return new RateLimiter(HOST, SPACING_MS);
  }
  class PixivApi {
    constructor(fetchJson) {
      this.fetchJson = fetchJson;
    }
    artworkCache = new LRU(ARTWORK_CACHE_SIZE);
    async body(path, signal) {
      const json = await this.fetchJson(path, signal);
      if (!json || json.error || json.body === void 0 || json.body === null) {
        throw new PixivApiError(path, 200, json?.message || "error response", typeof json?.message === "string" ? json.message.slice(0, 200) : "");
      }
      return json.body;
    }
    async illust(id, signal) {
      const hit = this.artworkCache.get(id);
      if (hit) return hit;
      const b = await this.body(`/ajax/illust/${id}`, signal);
      this.artworkCache.set(id, b);
      return b;
    }
    pages(id, signal) {
      return this.body(`/ajax/illust/${id}/pages`, signal);
    }
    ugoiraMeta(id, signal) {
      return this.body(`/ajax/illust/${id}/ugoira_meta`, signal);
    }
    profileAll(userId, signal) {
      return this.body(`/ajax/user/${userId}/profile/all`, signal);
    }
    bookmarks(userId, tag, rest, offset, limit, signal) {
      const q = new URLSearchParams({ tag, offset: String(offset), limit: String(limit), rest });
      return this.body(`/ajax/user/${userId}/illusts/bookmarks?${q}`, signal);
    }
    search(word, mode, params, p, signal) {
      const q = new URLSearchParams({ ...params, word, p: String(p) });
      return this.body(`/ajax/search/${mode}/${encodeURIComponent(word)}?${q}`, signal);
    }
  }
  function singleError(r) {
    if (r.rateLimitedUntil) return new RateLimitedError(r.rateLimitedUntil);
    const parts = [r.reason.replace(/_/g, " ")];
    if (r.status && r.status !== 200) parts.push(`HTTP ${r.status}`);
    if (r.message) parts.push(`Pixiv: ${r.message}`);
    else if (r.detail && !r.status) parts.push(r.detail);
    return new Error(`#${r.workId}: ${parts.join(" — ")}`);
  }
  function workType(illustType) {
    return illustType === 2 ? "ugoira" : illustType === 1 ? "manga" : "illustration";
  }
  function toPixivMeta(b) {
    const tags = b.tags?.tags ?? [];
    return {
      userId: String(b.userId),
      userName: b.userName ?? "",
      type: workType(b.illustType),
      ...b.aiType === 2 ? { aiGenerated: true } : {},
      ...tags.length ? { tags: tags.map((t) => t.tag), tagsTranslated: tags.map((t) => t.translation?.en || t.tag) } : {},
      ...b.description ?? b.illustComment ? { description: b.description ?? b.illustComment } : {},
      ...b.width ? { width: b.width } : {},
      ...b.height ? { height: b.height } : {},
      pageCount: b.pageCount ?? 1,
      ...b.bookmarkCount ? { bookmarks: b.bookmarkCount } : {},
      ...b.likeCount ? { likes: b.likeCount } : {},
      ...b.viewCount ? { views: b.viewCount } : {},
      ...b.createDate ? { createDate: b.createDate } : {},
      ...b.uploadDate ? { uploadDate: b.uploadDate } : {}
    };
  }
  function errDetail(err) {
    return err instanceof Error ? err.message : String(err);
  }
  function failure(id, reason, err) {
    const f = { ok: false, workId: id, reason, detail: errDetail(err) };
    if (err instanceof RateLimitedError) {
      f.status = 429;
      f.rateLimitedUntil = err.until;
    } else if (err instanceof PixivApiError) {
      f.status = err.status;
      if (err.pixivMessage) f.message = err.pixivMessage;
    }
    return f;
  }
  function validFrames(raw) {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 1e4) return null;
    const out = [];
    for (const f of raw) {
      if (!f || typeof f !== "object") return null;
      const { file, delay } = f;
      if (typeof file !== "string" || file === "" || typeof delay !== "number" || !Number.isSafeInteger(delay) || delay < 0) return null;
      out.push({ file, delay });
    }
    return out;
  }
  async function resolveWork(id, api, signal) {
    let b;
    try {
      b = await api.illust(id, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      return failure(id, "illust_unavailable", err);
    }
    const meta = toPixivMeta(b);
    const title = b.title ?? b.illustTitle ?? "";
    const base = { workId: id, ...title ? { title } : {} };
    if (meta.type === "ugoira") {
      let u;
      try {
        u = await api.ugoiraMeta(id, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        return failure(id, "ugoira_meta_unavailable", err);
      }
      if (!u.originalSrc) return { ok: false, workId: id, reason: "ugoira_original_missing" };
      const frames = validFrames(u.frames);
      if (!frames) return { ok: false, workId: id, reason: "ugoira_frames_missing" };
      return {
        ok: true,
        work: {
          ...base,
          outputs: [{ page: 0, url: u.originalSrc }],
          pixiv: { ...meta, pageCount: 1, ugoira: { mime_type: u.mime_type ?? "image/jpeg", frames } }
        }
      };
    }
    const count = b.pageCount ?? 1;
    if (count > 1) {
      let pages;
      try {
        pages = await api.pages(id, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        return failure(id, "pages_unavailable", err);
      }
      const urls = pages.map((p) => p.urls.original ?? null);
      if (urls.length < count || urls.some((u) => !u)) return { ok: false, workId: id, reason: "pages_incomplete", detail: `${urls.filter(Boolean).length}/${count}` };
      return { ok: true, work: { ...base, outputs: urls.map((url, page) => ({ page, url })), pixiv: { ...meta, pageCount: urls.length } } };
    }
    const original = b.urls?.original;
    if (!original) return { ok: false, workId: id, reason: "original_unavailable" };
    return { ok: true, work: { ...base, outputs: [{ page: 0, url: original }], pixiv: meta } };
  }
  const BOOKMARK_PAGE = 48;
  function keysOf(v) {
    if (!v || Array.isArray(v)) return [];
    return Object.keys(v);
  }
  async function collectIds(route, api, maxPages, signal) {
    const ids = [];
    const push = (id) => {
      const s = String(id);
      if (/^[1-9]\d{0,11}$/.test(s) && !ids.includes(s)) ids.push(s);
    };
    switch (route.kind) {
      case "user": {
        if (route.tag) throw new Error("tag-filtered user tab");
        const all = await api.profileAll(route.userId, signal);
        const want = route.tab === "illustrations" ? keysOf(all.illusts) : route.tab === "manga" ? keysOf(all.manga) : [...keysOf(all.illusts), ...keysOf(all.manga)];
        want.sort((a, b) => Number(b) - Number(a)).forEach(push);
        return ids;
      }
      case "bookmarks": {
        for (let p = 0; p < maxPages; p++) {
          const offset = p * BOOKMARK_PAGE;
          const body = await api.bookmarks(route.userId, route.tag, route.rest, offset, BOOKMARK_PAGE, signal);
          if (!body.works.length) break;
          body.works.forEach((w) => push(w.id));
          if (offset + BOOKMARK_PAGE >= body.total) break;
        }
        return ids;
      }
      case "search": {
        const key = route.mode === "artworks" ? "illustManga" : route.mode === "illustrations" ? "illust" : "manga";
        for (let i = 0; i < maxPages; i++) {
          const body = await api.search(route.word, route.mode, route.params, route.startPage + i, signal);
          const data = body[key]?.data ?? [];
          if (!data.length) break;
          data.forEach((w) => push(w.id));
        }
        return ids;
      }
    }
  }
  const EXCLUDED_TAGS = /* @__PURE__ */ new Set(["NAV", "ASIDE", "HEADER", "FOOTER", "DIALOG"]);
  const EXCLUDED_ROLES = /* @__PURE__ */ new Set(["navigation", "complementary", "banner", "contentinfo", "dialog"]);
  const EXCLUDED_HINT = /recommend|related|similar|popular|ranking|sidebar|おすすめ|関連/i;
  function isExcludedRegion(el) {
    if (EXCLUDED_TAGS.has(el.tagName)) return true;
    const role = el.getAttribute("role");
    if (role && EXCLUDED_ROLES.has(role)) return true;
    const hints = [el.id, el.getAttribute("class"), el.getAttribute("aria-label"), el.getAttribute("data-testid"), el.getAttribute("data-gtm-label")];
    return hints.some((v) => !!v && EXCLUDED_HINT.test(v));
  }
  function inExcludedRegion(el, scope) {
    for (let n = el; n && n !== scope; n = n.parentElement) if (isExcludedRegion(n)) return true;
    return false;
  }
  const ARTWORK_ID_RE = /\/artworks\/([1-9]\d{0,11})(?:[/?#]|$)/;
  function visibleIds(doc) {
    const scope = doc.querySelector("main");
    if (!scope || inExcludedRegion(scope, doc.documentElement)) return [];
    let best = null;
    let bestCount = 0;
    let tie = false;
    for (const ul of scope.querySelectorAll("ul")) {
      if (inExcludedRegion(ul, scope)) continue;
      const n = [...ul.querySelectorAll(':scope > li a[href*="/artworks/"]')].filter((a) => !inExcludedRegion(a, ul)).length;
      if (n === 0) continue;
      if (n > bestCount) {
        best = ul;
        bestCount = n;
        tie = false;
      } else if (n === bestCount && !best?.contains(ul) && !ul.contains(best)) {
        tie = true;
      }
    }
    if (!best || tie) return [];
    const ids = [];
    for (const a of best.querySelectorAll(':scope > li a[href*="/artworks/"]')) {
      if (inExcludedRegion(a, best)) continue;
      const m = ARTWORK_ID_RE.exec(a.getAttribute("href") ?? "");
      if (m && !ids.includes(m[1])) ids.push(m[1]);
    }
    return ids;
  }
  async function collectBatch(route, api, maxPages, doc, signal) {
    try {
      const ids = await collectIds(route, api, maxPages, signal);
      if (ids.length) return { ids, source: "api" };
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    return { ids: visibleIds(doc), source: "visible" };
  }
  const THUMB_RE = /\/img\/(\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d{2})\/([1-9]\d{0,11}(?:-[0-9a-f]{32})?)_p(\d+)/;
  function thumbToRegular(src) {
    const m = THUMB_RE.exec(src);
    return m ? `https://i.pximg.net/img-master/img/${m[1]}/${m[2]}_p${m[3]}_master1200.jpg` : null;
  }
  function artworkIdFromHref(href) {
    const m = /\/artworks\/([1-9]\d{0,11})(?:[/?#]|$)/.exec(href ?? "");
    return m ? m[1] : null;
  }
  const ID = "([1-9]\\d{0,11})";
  function seg(s) {
    if (!s) return "";
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  }
  function classify(url) {
    const path = stripLocale(url.pathname).replace(/\/+$/, "") || "/";
    let m = new RegExp(`^/artworks/${ID}$`).exec(path);
    if (m) return { kind: "artwork", id: m[1] };
    m = new RegExp(`^/users/${ID}(?:/(artworks|illustrations|manga)(?:/([^/]+))?)?$`).exec(path);
    if (m) return { kind: "user", userId: m[1], tab: m[2] ?? "artworks", tag: m[3] ? seg(m[3]) : null };
    m = new RegExp(`^/users/${ID}/bookmarks/artworks(?:/([^/]+))?$`).exec(path);
    if (m) {
      const tag = m[2] ? seg(m[2]) : url.searchParams.get("tag") ?? "";
      return { kind: "bookmarks", userId: m[1], tag, rest: url.searchParams.get("rest") === "hide" ? "hide" : "show" };
    }
    m = /^\/tags\/([^/]+)\/(artworks|illustrations|manga)$/.exec(path);
    if (m) {
      const params = {};
      url.searchParams.forEach((v, k) => {
        if (k !== "p") params[k] = v;
      });
      const p = Number.parseInt(url.searchParams.get("p") ?? "1", 10);
      return { kind: "search", word: seg(m[1]), mode: m[2], params, startPage: Number.isFinite(p) && p > 0 ? p : 1 };
    }
    return null;
  }
  function routeLabel(r) {
    switch (r.kind) {
      case "artwork":
        return `artwork ${r.id}`;
      case "user":
        return r.tag ? `user ${r.userId} ${r.tab} #${r.tag}` : `user ${r.userId} ${r.tab}`;
      case "bookmarks":
        return `bookmarks of ${r.userId}${r.tag ? ` #${r.tag}` : ""}${r.rest === "hide" ? " (private)" : ""}`;
      case "search":
        return `search “${r.word}” (${r.mode})`;
    }
  }
  const SITE = "pixiv";
  const DEFAULTS = { ...BASE_DEFAULTS, maxPages: 1 };
  const SAMPLE_WORK = {
    workId: "123456789",
    title: "Sample title",
    outputs: [
      { page: 0, url: "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/123456789_p0.png" },
      { page: 1, url: "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/123456789_p1.jpg" }
    ],
    pixiv: { userId: "5", userName: "artist", type: "manga", pageCount: 2, createDate: "2024-01-02T03:04:05+00:00" }
  };
  const THUMB = 'a[href*="/artworks/"]';
  const MAX_PAGES_CAP = 50;
  function main() {
    const limiter = createLimiter();
    const api = new PixivApi(limitedJsonFetcher(limiter));
    const app = new AetherApp({
      site: SITE,
      defaults: DEFAULTS,
      sampleWork: () => SAMPLE_WORK,
      badges: true,
      onJobs: (jobs, { replay }) => lookup.observeJobs(jobs, replay),
      onJobTracked: (id) => lookup.trackJob(id)
    });
    const badgesOn = () => app.settings.get().badgesEnabled;
    const lookup = new WorkLookup({ client: app.client, enabled: badgesOn });
    app.start();
    const single = (id) => {
      app.submitSingle(`Pixiv #${id}`, async () => {
        const r = await resolveWork(id, api);
        if (!r.ok) throw singleError(r);
        return r.work;
      }, { workId: id, cooldownUntil: () => limiter.cooldownUntil(), siteLabel: "Pixiv" });
    };
    const thumbId = (el) => el.querySelector("img") ? artworkIdFromHref(el.getAttribute("href")) : null;
    const overlay = new BadgeOverlay({
      root: app.root,
      selector: THUMB,
      getWorkId: thumbId,
      lookup,
      enabled: badgesOn,
      // The main artwork image is never badged.
      exclude: (el) => el.closest("main figure") !== null
    });
    let wasOn = badgesOn();
    if (wasOn) overlay.attach();
    app.settings.subscribe(() => {
      const on = badgesOn();
      if (on === wasOn) return;
      wasOn = on;
      if (on) {
        overlay.attach();
        lookup.refresh();
      } else overlay.detach();
      lookup.notifyAll();
    });
    const hover = new HoverButton({
      root: app.root,
      selector: THUMB,
      getWorkId: thumbId,
      onActivate: (_el, id) => single(id),
      onMiss: (id) => app.clickMissed(id, "thumbnail")
    });
    hover.attach();
    const adapter = {
      selector: THUMB,
      getWorkId: thumbId,
      // Regular 1200 px master; the page's own <img> carries the Pixiv Referer.
      getPreviewUrls: (el) => {
        const img = el.querySelector("img");
        const regular = img && (thumbToRegular(img.currentSrc) ?? thumbToRegular(img.src));
        return regular ? [regular] : [];
      },
      // Let short hovers use just the CDN, leaving API capacity for downloads.
      upgradeDelayMs: 350,
      resolvePreviewUrls: async (el, signal) => {
        const id = thumbId(el);
        if (!id) return [];
        const b = await api.illust(id, signal);
        if ((b.pageCount ?? 1) <= 1 || b.illustType === 2) return b.urls?.regular ? [b.urls.regular] : [];
        const pages = await api.pages(id, signal).catch(() => []);
        const urls = pages.map((p) => p.urls.regular).filter((u) => !!u);
        return urls.length || !b.urls?.regular ? urls : [b.urls.regular];
      },
      // Synchronous, cache-only (MV3 bug #10).
      getWorkMeta: (el) => {
        const id = thumbId(el);
        const b = id ? api.artworkCache.peek(id) : void 0;
        return b ? { ...b.width ? { width: b.width } : {}, ...b.height ? { height: b.height } : {}, pageCount: b.pageCount ?? 1 } : null;
      },
      referrerPolicy: "origin"
    };
    const preview = new PreviewEngine(app.root, adapter, () => app.settings.get());
    preview.attach();
    const artwork = {
      name: "artwork",
      match: (_p, url) => {
        const r = classify(url);
        return r?.kind === "artwork" ? r.id : null;
      },
      mount: async ({ params: id, signal, isCurrent }) => {
        const DEFAULT = "Download artwork";
        const action = app.setAction({ label: DEFAULT, onClick: () => single(id) });
        signal.addEventListener("abort", () => action.dispose(), { once: true });
        const paintAction = () => {
          const st = lookup.status(id);
          if (!st) action.setLabel(DEFAULT);
          else if (isComplete(st)) action.setLabel("✓ Archived · Download again");
          else action.setLabel(`Archived ${st.saved}/${st.total}${st.incomplete ? "!" : ""} · Download`);
        };
        const unSource = lookup.addSource(() => [id]);
        const unUpdate = lookup.onUpdate((ids) => {
          if (ids.includes(id)) paintAction();
        });
        paintAction();
        lookup.want([id]);
        let unpin = null;
        const container = await waitFor(
          () => document.querySelector('main figure, main a[href*="i.pximg.net/img-original"], main [role="presentation"] img'),
          signal
        );
        if (container && isCurrent()) unpin = hover.pin(container, id);
        return () => {
          unpin?.();
          unUpdate();
          unSource();
          action.dispose();
        };
      }
    };
    const batch = {
      name: "batch",
      match: (_p, url) => {
        const r = classify(url);
        return r && r.kind !== "artwork" ? r : null;
      },
      mount: ({ params: route, signal }) => {
        const label = route.kind === "bookmarks" ? "Download bookmarks" : route.kind === "search" ? "Download search results" : route.tag ? "Download visible results" : "Download all works";
        const action = app.setAction({ label, onClick: () => startBatch(route, signal) });
        return () => action.dispose();
      }
    };
    const startBatch = (route, signal) => {
      const maxPages = Math.min(MAX_PAGES_CAP, app.settings.get().maxPages);
      void app.withDaemon(async () => {
        app.toast.show("Collecting works…", "info");
        const { ids, source } = await collectBatch(route, api, maxPages, document, signal);
        if (!ids.length) {
          app.toast.show("No works found to download.", "error");
          return;
        }
        const sampleIds = ids.slice(0, 3);
        const sample = [];
        for (const id of sampleIds) {
          const r = await resolveWork(id, api, signal);
          if (r.ok) sample.push(r.work);
        }
        const plan = await app.planSample(sample);
        const ok = await app.review({
          title: `Archive ${routeLabel(route)}`,
          lines: [
            `${ids.length} work${ids.length === 1 ? "" : "s"}${route.kind === "bookmarks" || route.kind === "search" ? ` (up to ${maxPages} page${maxPages === 1 ? "" : "s"})` : ""}. Each may contain several pages.`,
            "Metadata is fetched ≥ 0.5 s apart; accepted works keep downloading after the collection is sealed."
          ],
          ...source === "visible" ? { warning: "Visible results only — the API could not reproduce this view, so only works rendered in the grid are included." } : {},
          plan,
          confirmLabel: "Start archiving"
        });
        if (!ok) return;
        const failures = /* @__PURE__ */ new Map();
        const done = new Map(sample.map((w) => [w.workId, w]));
        async function* pages(control) {
          for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            if (i < sampleIds.length) continue;
            await control.checkpoint();
            const r = await resolveWork(id, api, control.signal);
            if (r.ok) yield { works: [r.work], cursor: { index: i } };
            else failures.set(r.reason, (failures.get(r.reason) ?? 0) + 1);
          }
        }
        for (const id of sampleIds) if (!done.has(id)) failures.set("illust_unavailable", (failures.get("illust_unavailable") ?? 0) + 1);
        await app.runCollection(
          {
            title: `Pixiv: ${routeLabel(route)}`,
            source: { route, maxPages, visibleOnly: source === "visible" },
            discovered: ids.length,
            pages,
            plan,
            result: () => {
              const parts = [...failures].map(([k, n]) => `${n} ${k.replace(/_/g, " ")}`);
              return parts.length ? { note: `Unresolved: ${parts.join(", ")}` } : {};
            }
          },
          sample
        );
      }).catch((err) => app.handleError(err));
    };
    const router = new Router([artwork, batch], { subscribe: (cb) => onUrlChange(() => cb()) });
    router.start();
  }
  main();
})();
