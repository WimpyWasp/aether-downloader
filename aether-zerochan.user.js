// ==UserScript==
// @name        AetherDownloader for Zerochan
// @namespace   https://github.com/WimpyWasp/aether-downloader
// @version     1.1.0
// @description Full-resolution Zerochan archiving through the local aetherd companion: tag/listing batches, hover preview, daemon folder templates.
// @match       https://www.zerochan.net/*
// @connect     127.0.0.1
// @grant       GM_xmlhttpRequest
// @grant       GM_getValue
// @grant       GM_setValue
// @grant       GM_addValueChangeListener
// @grant       GM_removeValueChangeListener
// @grant       GM_registerMenuCommand
// @grant       GM_info
// @run-at      document-idle
// @noframes
// @sandbox     DOM
// @updateURL   https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-zerochan.meta.js
// @downloadURL https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-zerochan.user.js
// @supportURL  https://github.com/WimpyWasp/aether-downloader/issues
// ==/UserScript==

(function() {
  "use strict";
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
  class DaemonClient {
    constructor(site, config, transport = gmRequest) {
      this.site = site;
      this.config = config;
      this.transport = transport;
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
    /** Call after the token changes (no-op when token and port are unchanged). */
    pairingChanged() {
      const key = this.pairingKey();
      if (key === this.lastPairing) return;
      this.lastPairing = key;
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
      const seq = ++this.probeSeq;
      const superseded = () => seq < this.lastAppliedSeq;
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
        this.lastAppliedSeq = seq;
        this.setState("sleeping");
        this.firePing("sleeping");
        return "sleeping";
      }
      done();
      if (pairing !== this.pairingKey()) return this.stateValue;
      const { state: next, identity } = this.classifyPing(res);
      if (superseded()) return this.stateValue;
      if (yieldToActive()) return next;
      if (opts.passive && this.stateValue === "waking" && next === "sleeping") return next;
      this.lastAppliedSeq = seq;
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
    putChunk(id, seq, req) {
      return this.call("PUT", `/v1/jobs/${encodeURIComponent(id)}/chunks/${seq}`, req);
    }
    action(id, req) {
      return this.call("POST", `/v1/jobs/${encodeURIComponent(id)}/actions`, req);
    }
    listJobs(since) {
      return this.call("GET", `/v1/jobs?since=${since}`, void 0, 5e3);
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
  function fnv1a(s) {
    let h2 = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h2 ^= s.charCodeAt(i);
      h2 = Math.imul(h2, 16777619);
    }
    return (h2 >>> 0).toString(16).padStart(8, "0");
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
      const { seq, body } = this.inflight;
      await this.checkpoint?.();
      const receipt = await this.client.putChunk(job.id, seq, body);
      this.inflight = null;
      this.pending.splice(0, body.works.length);
      job.nextSeq = seq + 1;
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
  function repairOutput(client, jobId, outputId, url) {
    return client.action(jobId, { opId: `repair-${outputId}-${fnv1a(url)}`, action: "repair", outputId, url });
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
      if (s === "ready" || s === "auth_error" || s === "version_mismatch" || s === "unpaired") return s;
      client.setState(s === "starting" ? "starting" : "waking");
      opts.onProgress?.(client.state);
      if (deadline - now() <= 0) break;
      await wait(interval);
    }
    client.setState("unreachable");
    return "unreachable";
  }
  function runWithDaemon(client, root, opts, task) {
    const s = client.state;
    if (s === "unpaired" || s === "auth_error") {
      opts.onNeedsPairing();
      return Promise.resolve(void 0);
    }
    let ready;
    if (s === "sleeping" || s === "unreachable") {
      triggerWakeSync(root);
      client.setState("waking");
      ready = waitUntilReady(client, opts);
    } else if (s === "waking" || s === "starting") {
      ready = waitUntilReady(client, opts);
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
        if (!isUserActivation(e, this.opts) || !this.onAction) return;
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
      const counters = h("div", { class: "hud-counters" }, counter(discovered, "discovered"), counter(accepted, "accepted"), counter(saved, "saved"), counter(needs, "need browser"));
      const bar = h("div", { class: "hud-bar" }, h("i", { style: `width:${pct}%` }));
      const notes = [];
      if (model.phase === "asleep") notes.push(h("div", { class: "hud-note warn" }, "Daemon asleep — accepted work is safe; wake it to continue."));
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
    let seq = 0;
    const runPreview = () => {
      const work = opts.sampleWork();
      if (!work || opts.client.state !== "ready") return;
      const mine = ++seq;
      opts.client.plan({ works: [work], options: { template: tplInput.value } }).then((p) => {
        if (mine !== seq) return;
        preview.textContent = (p.items ?? []).map((i) => `${i.path}  [${i.status}]`).join("\n") || "—";
        tplStatus.textContent = "";
      }).catch((err) => {
        if (mine !== seq) return;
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
        h("div", { class: "hud-actions" }, gatedButton("Save template", () => saveTemplate(false), opts), gatedButton("Reset to default", () => saveTemplate(true), opts))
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
  const css = "/* AetherDownloader userscript UI. Lives ONLY inside the closed ShadowRoot\n   (imported with ?inline into a <style> there), so nothing leaks into the\n   host page. Palette, surfaces, shadows and keyframes ported from the MV3\n   Tailwind theme (src/styles/input.css) without Tailwind/Preflight. */\n\n:host {\n  all: initial;\n  position: fixed;\n  top: 0;\n  left: 0;\n  width: 0;\n  height: 0;\n  z-index: 2147483647;\n}\n\n/* Design tokens live inside the shadow tree. Page CSS can override :host\n   (e.g. swap --font for a unicode-range probe font), but not these. */\n.layer,\n.sr-only {\n  --aether-50: oklch(0.97 0.01 280);\n  --aether-100: oklch(0.93 0.03 280);\n  --aether-200: oklch(0.86 0.06 280);\n  --aether-300: oklch(0.76 0.1 280);\n  --aether-400: oklch(0.65 0.16 280);\n  --aether-500: oklch(0.55 0.2 280);\n  --aether-600: oklch(0.47 0.22 280);\n  --aether-700: oklch(0.4 0.2 280);\n  --aether-800: oklch(0.33 0.16 280);\n  --aether-900: oklch(0.27 0.12 280);\n  --surface-glass: oklch(0.15 0.02 280 / 0.78);\n  --surface-glass-hover: oklch(0.2 0.03 280 / 0.85);\n  --surface-overlay: oklch(0.1 0.01 280 / 0.9);\n  --accent-green: oklch(0.72 0.19 155);\n  --accent-amber: oklch(0.8 0.16 80);\n  --accent-red: oklch(0.65 0.22 25);\n  --shadow-glass: 0 8px 32px oklch(0 0 0 / 0.3);\n  --shadow-fab: 0 4px 20px oklch(0.55 0.2 280 / 0.4);\n  --radius: 12px;\n  --font: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;\n}\n\n*,\n*::before,\n*::after {\n  box-sizing: border-box;\n}\n\n.layer {\n  position: fixed;\n  inset: 0;\n  pointer-events: none;\n  font: 13px/1.4 var(--font);\n  color: var(--aether-50);\n}\n\n.sr-only {\n  position: absolute;\n  width: 1px;\n  height: 1px;\n  overflow: hidden;\n  clip: rect(0 0 0 0);\n  white-space: nowrap;\n}\n\n/* ─── Buttons ─────────────────────────────────────────────── */\n\nbutton,\n.btn {\n  pointer-events: auto;\n  font: inherit;\n  color: var(--aether-50);\n  background: var(--surface-glass);\n  border: 1px solid oklch(1 0 0 / 0.12);\n  border-radius: 8px;\n  padding: 5px 10px;\n  cursor: pointer;\n  transition: background 0.15s ease, transform 0.15s ease, opacity 0.15s ease;\n}\nbutton:hover {\n  background: var(--surface-glass-hover);\n}\nbutton:focus-visible,\ninput:focus-visible,\nselect:focus-visible {\n  outline: 2px solid var(--aether-300);\n  outline-offset: 2px;\n}\nbutton:disabled {\n  opacity: 0.5;\n  cursor: default;\n}\n.btn-primary {\n  background: linear-gradient(135deg, var(--aether-600), var(--aether-700));\n  border-color: transparent;\n}\n.btn-primary:hover {\n  background: linear-gradient(135deg, var(--aether-500), var(--aether-600));\n}\n.btn-danger {\n  color: var(--accent-red);\n}\n\n/* ─── Floating thumbnail button ───────────────────────────── */\n\n.thumb-btn {\n  position: fixed;\n  width: 30px;\n  height: 30px;\n  padding: 0;\n  border: none;\n  border-radius: 8px;\n  font-size: 15px;\n  line-height: 30px;\n  text-align: center;\n  background: linear-gradient(135deg, var(--aether-600), var(--aether-700));\n  box-shadow: 0 2px 8px oklch(0 0 0 / 0.45);\n  animation: scale-in 0.15s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.thumb-btn[hidden] {\n  display: none;\n}\n\n/* ─── Archived badges (first layer child: below everything) ─ */\n\n.badges {\n  position: fixed;\n  inset: 0;\n  pointer-events: none;\n  overflow: hidden;\n}\n.badges.scrolling {\n  visibility: hidden;\n}\n.badge {\n  position: absolute;\n  left: 0;\n  top: 0;\n  height: 18px;\n  min-width: 18px;\n  padding: 0 5px;\n  border-radius: 9px;\n  font: 600 11px/18px var(--font);\n  text-align: center;\n  color: oklch(0.15 0.02 280);\n  pointer-events: none;\n  box-shadow: 0 1px 4px oklch(0 0 0 / 0.45);\n}\n.badge[hidden] {\n  display: none;\n}\n.badge.ok {\n  background: var(--accent-green);\n}\n.badge.partial {\n  background: var(--accent-amber);\n}\n\n/* ─── Dock: HUD above one [status | action] pill ──────────── */\n\n.dock {\n  position: fixed;\n  left: 50%;\n  bottom: 16px;\n  transform: translateX(-50%);\n  display: flex;\n  flex-direction: column;\n  align-items: center;\n  gap: 8px;\n  max-width: calc(100vw - 16px);\n  pointer-events: none;\n}\n.dock-hud {\n  display: flex;\n  flex-direction: column;\n  align-items: center;\n}\n.dock-pill {\n  display: flex;\n  align-items: stretch;\n  pointer-events: auto;\n  border-radius: 999px;\n  background: var(--surface-overlay);\n  border: 1px solid oklch(1 0 0 / 0.12);\n  box-shadow: var(--shadow-fab);\n  animation: slide-up 0.3s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.dock-pill > button {\n  border: none;\n  border-radius: 0;\n  background: transparent;\n  padding: 8px 14px;\n  white-space: nowrap;\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n.dock-pill > button:first-child {\n  border-radius: 999px 0 0 999px;\n}\n.dock-pill > button:last-child {\n  border-radius: 0 999px 999px 0;\n}\n.dock-pill > .dock-status:has(+ .dock-action[hidden]) {\n  border-radius: 999px;\n}\n.dock-pill > .dock-status {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  width: 168px;\n  font-size: 12px;\n  color: var(--aether-100);\n}\n.dock-label {\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n.dock-dot {\n  flex: none;\n  width: 8px;\n  height: 8px;\n  border-radius: 50%;\n  background: var(--aether-300);\n}\n.dock-status[data-state='ready'] .dock-dot {\n  background: var(--accent-green);\n}\n.dock-status[data-state='waking'] .dock-dot,\n.dock-status[data-state='starting'] .dock-dot {\n  background: var(--accent-amber);\n}\n.dock-status[data-state='auth_error'] .dock-dot,\n.dock-status[data-state='version_mismatch'] .dock-dot,\n.dock-status[data-state='unreachable'] .dock-dot {\n  background: var(--accent-red);\n}\n.dock-status[data-state='unpaired'] .dock-dot,\n.dock-status[data-state='sleeping'] .dock-dot {\n  background: var(--aether-400);\n}\n/* Known daemon older than MIN_DAEMON: link to the latest release. */\n.dock-pill > .dock-outdated {\n  pointer-events: auto;\n  display: flex;\n  align-items: center;\n  padding: 8px 14px;\n  white-space: nowrap;\n  font-size: 12px;\n  font-weight: 600;\n  color: var(--accent-amber);\n  text-decoration: none;\n  border-left: 1px solid oklch(1 0 0 / 0.12);\n  border-radius: 0 999px 999px 0;\n}\n.dock-pill > .dock-outdated:hover {\n  background: var(--surface-glass-hover);\n  text-decoration: underline;\n}\n.dock-pill > .dock-outdated:focus-visible {\n  outline: 2px solid var(--aether-300);\n  outline-offset: 2px;\n}\n.dock-pill:has(> .dock-outdated) > .dock-status {\n  border-radius: 999px 0 0 999px;\n}\n/* Fixed geometry: a label change never moves or resizes the action. */\n.dock-pill > .dock-action {\n  width: 248px;\n  font-weight: 600;\n  text-align: left;\n  border-left: 1px solid oklch(1 0 0 / 0.12);\n  background: linear-gradient(135deg, var(--aether-500), var(--aether-700));\n}\n.dock-pill > .dock-action:hover {\n  background: linear-gradient(135deg, var(--aether-400), var(--aether-600));\n}\n.dock-pill > .dock-action[hidden] {\n  display: none;\n}\n@media (max-width: 600px) {\n  .dock-pill > button {\n    padding: 6px 10px;\n  }\n  .dock-pill > .dock-status {\n    width: 112px;\n  }\n  .dock-pill > .dock-action {\n    width: 168px;\n  }\n  .dock .hud {\n    width: min(320px, calc(100vw - 16px));\n  }\n}\n\n/* ─── HUD (in-flow inside the dock) ───────────────────────── */\n\n.hud {\n  width: 320px;\n  padding: 12px 14px;\n  pointer-events: auto;\n  border-radius: var(--radius);\n  background: var(--surface-overlay);\n  border: 1px solid oklch(1 0 0 / 0.1);\n  box-shadow: var(--shadow-glass);\n  backdrop-filter: blur(12px);\n  animation: slide-up 0.3s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.hud-title {\n  display: flex;\n  justify-content: space-between;\n  gap: 8px;\n  font-weight: 600;\n  margin-bottom: 6px;\n}\n.hud-counters {\n  display: grid;\n  grid-template-columns: repeat(4, 1fr);\n  gap: 4px;\n  text-align: center;\n  margin: 6px 0;\n}\n.hud-counters b {\n  display: block;\n  font-size: 16px;\n}\n.hud-counters span {\n  font-size: 11px;\n  color: var(--aether-200);\n}\n.hud-bar {\n  height: 4px;\n  border-radius: 2px;\n  background: oklch(1 0 0 / 0.1);\n  overflow: hidden;\n}\n.hud-bar > i {\n  display: block;\n  height: 100%;\n  width: 0;\n  background: linear-gradient(90deg, var(--aether-400), var(--accent-green));\n  transition: width 0.3s ease;\n}\n.hud-note {\n  margin-top: 6px;\n  font-size: 12px;\n  color: var(--aether-200);\n}\n.hud-note.ok {\n  color: var(--accent-green);\n}\n.hud-note.warn {\n  color: var(--accent-amber);\n}\n.hud-actions {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 6px;\n  margin-top: 8px;\n}\n.hud-actions button {\n  font-size: 12px;\n  padding: 3px 8px;\n}\n\n/* ─── Toasts (top-right; never overlaps the dock) ─────────── */\n\n.toasts {\n  position: fixed;\n  top: 16px;\n  right: 16px;\n  display: flex;\n  flex-direction: column;\n  gap: 8px;\n  max-width: 360px;\n}\n.toast {\n  pointer-events: auto;\n  display: flex;\n  align-items: center;\n  gap: 10px;\n  padding: 10px 14px;\n  border-radius: var(--radius);\n  background: var(--surface-overlay);\n  border-left: 3px solid var(--aether-400);\n  box-shadow: var(--shadow-glass);\n  animation: toast-in 0.4s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.toast.success {\n  border-left-color: var(--accent-green);\n}\n.toast.error {\n  border-left-color: var(--accent-red);\n}\n.toast.warn {\n  border-left-color: var(--accent-amber);\n}\n.toast.leaving {\n  animation: toast-out 0.3s ease-in forwards;\n}\n\n/* ─── Modal ───────────────────────────────────────────────── */\n\n.backdrop {\n  position: fixed;\n  inset: 0;\n  pointer-events: auto;\n  display: flex;\n  align-items: center;\n  justify-content: center;\n  background: oklch(0 0 0 / 0.55);\n  animation: fade-in 0.2s ease-out;\n}\n.modal {\n  width: min(520px, calc(100vw - 32px));\n  max-height: calc(100vh - 64px);\n  overflow: auto;\n  padding: 18px 20px;\n  border-radius: 16px;\n  background: var(--surface-overlay);\n  border: 1px solid oklch(1 0 0 / 0.12);\n  box-shadow: var(--shadow-glass);\n  animation: scale-in 0.2s cubic-bezier(0.16, 1, 0.3, 1);\n}\n.modal h2 {\n  margin: 0 0 12px;\n  font-size: 16px;\n}\n.modal p {\n  margin: 6px 0;\n}\n.modal code,\n.modal pre {\n  font: 12px/1.45 ui-monospace, SFMono-Regular, Consolas, monospace;\n  background: oklch(0 0 0 / 0.35);\n  border-radius: 6px;\n  padding: 2px 6px;\n}\n.modal pre {\n  padding: 8px 10px;\n  white-space: pre-wrap;\n  word-break: break-all;\n  max-height: 180px;\n  overflow: auto;\n}\n.field {\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n  margin: 10px 0;\n}\n.field.row {\n  flex-direction: row;\n  align-items: center;\n  gap: 8px;\n}\n.field label {\n  font-size: 12px;\n  color: var(--aether-200);\n}\ninput,\nselect {\n  pointer-events: auto;\n  font: inherit;\n  color: var(--aether-50);\n  background: oklch(0 0 0 / 0.35);\n  border: 1px solid oklch(1 0 0 / 0.15);\n  border-radius: 8px;\n  padding: 6px 8px;\n}\ninput[type='checkbox'] {\n  width: 16px;\n  height: 16px;\n}\n.hint {\n  font-size: 12px;\n  color: var(--aether-300);\n}\n.error-text {\n  color: var(--accent-red);\n}\n.state-pill {\n  display: inline-block;\n  padding: 1px 8px;\n  border-radius: 999px;\n  font-size: 12px;\n  background: var(--aether-800);\n}\n.state-pill[data-state='ready'] {\n  background: oklch(0.45 0.12 155);\n}\n.state-pill[data-state='auth_error'],\n.state-pill[data-state='unreachable'],\n.state-pill[data-state='version_mismatch'] {\n  background: oklch(0.45 0.15 25);\n}\n.modal-actions {\n  display: flex;\n  justify-content: flex-end;\n  gap: 8px;\n  margin-top: 16px;\n}\n\n/* ─── Hover preview ───────────────────────────────────────── */\n\n.preview {\n  position: fixed;\n  overflow: hidden;\n  border-radius: 16px;\n  background: var(--surface-overlay);\n  border: 1px solid oklch(1 0 0 / 0.1);\n  box-shadow: var(--shadow-glass);\n  animation: fade-in 0.2s ease-out;\n}\n.preview[hidden] {\n  display: none;\n}\n.preview img {\n  display: block;\n  object-fit: contain;\n}\n.preview-bar {\n  position: absolute;\n  left: 0;\n  right: 0;\n  bottom: 0;\n  padding: 3px 10px;\n  font-size: 12px;\n  text-align: center;\n  background: oklch(0 0 0 / 0.6);\n}\n\n/* ─── Keyframes ───────────────────────────────────────────── */\n\n@keyframes fade-in {\n  from {\n    opacity: 0;\n  }\n  to {\n    opacity: 1;\n  }\n}\n@keyframes slide-up {\n  from {\n    opacity: 0;\n    transform: translateY(12px);\n  }\n  to {\n    opacity: 1;\n    transform: translateY(0);\n  }\n}\n@keyframes scale-in {\n  from {\n    opacity: 0;\n    transform: scale(0.9);\n  }\n  to {\n    opacity: 1;\n    transform: scale(1);\n  }\n}\n@keyframes toast-in {\n  from {\n    opacity: 0;\n    transform: translateX(100%);\n  }\n  to {\n    opacity: 1;\n    transform: translateX(0);\n  }\n}\n@keyframes toast-out {\n  from {\n    opacity: 1;\n    transform: translateX(0);\n  }\n  to {\n    opacity: 0;\n    transform: translateX(100%);\n  }\n}\n\n@media (prefers-reduced-motion: reduce) {\n  * {\n    animation: none !important;\n    transition: none !important;\n  }\n}\n";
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
  class Toaster {
    constructor(root) {
      this.root = root;
      this.stack = h("div", { class: "toasts" });
      root.layer.append(this.stack);
    }
    stack;
    show(message, kind = "info", opts = {}) {
      const el = h("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, h("span", {}, message));
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        el.classList.add("leaving");
        setTimeout(() => el.remove(), 300);
      };
      if (opts.action) {
        const { label, onClick } = opts.action;
        el.append(
          h("button", {
            type: "button",
            class: "btn-primary",
            onclick: ((e) => {
              if (closed || !isUserActivation(e)) return;
              close();
              onClick(e);
            })
          }, label)
        );
      }
      this.stack.append(el);
      while (this.stack.children.length > 4) this.stack.firstElementChild?.remove();
      const timeout = opts.timeoutMs ?? (opts.action ? 15e3 : kind === "error" ? 6e3 : 3500);
      if (timeout > 0) setTimeout(close, timeout);
      if (kind === "error") this.root.announce(message);
      return close;
    }
  }
  const RECOVERY_IDLE_MS = 2 * 6e4;
  class AetherApp {
    constructor(opts) {
      this.opts = opts;
      this.root = createUiRoot();
      this.toast = new Toaster(this.root);
      this.settings = new SettingsStore(opts.defaults);
      this.store = opts.jobStore ?? gmJobStore();
      const s = () => this.settings.get();
      this.client = new DaemonClient(opts.site, () => ({ port: s().daemonPort, token: s().daemonToken }));
      this.settings.subscribe(() => this.client.pairingChanged());
      this.poller = new JobPoller(this.client, {
        onJobs: (jobs, meta) => {
          for (const job of jobs) {
            if (!job.canceled || !this.collections.has(job.id)) continue;
            this.cancelCollection(job.id);
          }
          this.paint();
          opts.onJobs?.(jobs, meta);
        },
        onAsleep: () => {
          if (!this.retry) this.asleep(() => Promise.resolve(this.poller.start()));
        },
        keepAlive: () => this.collections.size > 0
      });
      this.dock = new Dock(this.root, this.client, () => this.openPairing());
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
          void this.withDaemon(task ?? (() => this.client.ping())).catch((err) => this.handleError(err, task ?? void 0));
        },
        dismiss: () => {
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
    withDaemon(task) {
      const cold = this.client.state !== "ready" && this.client.paired;
      let dismiss = null;
      let shown = null;
      const progress = (s) => {
        const msg = s === "starting" ? "aetherd is starting…" : "Waking aetherd…";
        if (msg === shown) return;
        dismiss?.();
        shown = msg;
        dismiss = this.toast.show(msg, "info", { timeoutMs: 0 });
      };
      if (cold) progress(this.client.state);
      return runWithDaemon(this.client, this.root.shadow, {
        onNeedsPairing: () => this.openPairing(),
        onProgress: progress,
        onOutcome: (o) => {
          dismiss?.();
          if (o === "unreachable") this.toast.show("aetherd is not installed or failed to start.", "error");
          if (o === "version_mismatch") this.toast.show("aetherd API version mismatch — update the daemon or this script.", "error");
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
      this.hud.render({ ...rest, job: this.focusedJob() });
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
    handleError(err, retry) {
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
          this.toast.show("aetherd is still starting — try again in a moment.", "warn");
          return;
        }
        this.toast.show(`aetherd: ${err.code || err.message}`, "error");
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
        this.toast.show(`Rate limited by the site — paused until ${new Date(err.until).toLocaleTimeString()}.`, "warn");
        return;
      }
      console.error("[Aether]", err);
      this.toast.show(err instanceof Error ? err.message : String(err), "error");
    }
    // ─── Flows ───────────────────────────────────────────────────────
    /**
     * One work → one sealed `single` job. Call synchronously from the gesture.
     */
    submitSingle(title, resolve, source) {
      let work = null;
      const sub = new JobSubmitter(this.client);
      const task = async () => {
        work ??= await resolve();
        if (!sub.id) {
          await sub.begin({ kind: "single", source: source ?? { workId: work.workId } });
        } else await sub.ensureCreated();
        if (sub.nextSeq === 0 && sub.buffered === 0) await sub.add([work]);
        await sub.seal();
        this.root.announce(`Queued ${title}`);
        this.track(sub.id, title, "sealed");
      };
      void this.withDaemon(task).catch((err) => this.handleError(err, task));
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
  const BTN = 30;
  const INSET = 6;
  class HoverButton {
    constructor(opts) {
      this.opts = opts;
      const label = opts.label ?? "Download with Aether (D)";
      this.button = h("button", { type: "button", class: "thumb-btn", title: label, "aria-label": label, hidden: true }, "⬇");
      this.button.addEventListener("pointerdown", (e) => {
        if (!isUserActivation(e, this.opts)) return;
        if (this.target && this.workId) this.locked = { target: this.target, workId: this.workId };
      });
      this.button.addEventListener("click", (e) => {
        const hit = this.locked ?? (this.target && this.workId ? { target: this.target, workId: this.workId } : null);
        this.locked = null;
        if (hit) this.activate(hit.target, hit.workId, e);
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
    locked = null;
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
      document.addEventListener("pointerover", this.onOver, true);
      document.addEventListener("pointerout", this.onOut, true);
      document.addEventListener("pointermove", this.onMove, { capture: true, passive: true });
      window.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
      document.addEventListener("keydown", this.onKey);
    }
    detach() {
      if (!this.attached) return;
      this.attached = false;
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
        return false;
      }
      this.opts.onActivate(target, workId, e);
      return true;
    }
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
      if (this.button.hidden || this.locked) return;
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
      if (this.locked) return;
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
      document.addEventListener("wheel", this.onWheel, { passive: false });
    }
    detach() {
      if (!this.attached) return;
      this.attached = false;
      document.removeEventListener("mouseover", this.onOver, true);
      document.removeEventListener("mouseout", this.onOut, true);
      document.removeEventListener("keydown", this.onKey);
      document.removeEventListener("wheel", this.onWheel);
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
      if (!urls.length) return;
      const gen = ++this.generation;
      const workId = this.adapter.getWorkId(thumb);
      const saved = workId ? this.indexRecord.get(workId) ?? 0 : 0;
      this.showing = { thumb, workId, urls, index: Math.min(saved, urls.length - 1), zoomed: false };
      this.armed = null;
      const s = this.settings();
      this.img.style.maxHeight = `${s.previewMaxHeight}vh`;
      this.img.style.maxWidth = `${s.previewMaxWidth}vw`;
      this.paintBar();
      this.load();
      if (this.adapter.resolvePreviewUrls) {
        this.upgrade?.abort();
        const ctrl = new AbortController();
        this.upgrade = ctrl;
        this.adapter.resolvePreviewUrls(thumb, ctrl.signal).then((more) => {
          const cur = this.showing;
          if (gen !== this.generation || !cur || !this.stillCurrent(cur) || !more.length) return;
          const same = more.length === cur.urls.length && more.every((u, i) => u === cur.urls[i]);
          if (same) return;
          cur.urls = more;
          cur.index = Math.min(cur.index, more.length - 1);
          this.paintBar();
          if (this.img.getAttribute("src") !== more[cur.index]) this.load();
        }).catch(() => void 0);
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
      this.wrap.hidden = false;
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
  const FORMATS = ["jpg", "jpeg", "png", "gif", "webp"];
  const STATIC_NAME_RE = /^https:\/\/static\.zerochan\.net\/[A-Za-z0-9._~%+()!',;&@=$-]{0,220}\.full\.([1-9]\d{0,11})\.(jpg|jpeg|png|gif|webp)$/;
  const STATIC_HASH_RE = /^https:\/\/static\.zerochan\.net\/full\/\d{1,4}\/\d{1,4}\/([1-9]\d{0,11})\.(jpg|jpeg|png|gif|webp)$/;
  const THUMB_NAME_RE = /^https:\/\/s[1-4]\.zerochan\.net\/([A-Za-z0-9._~%+()!',;&@=$-]{0,220})\.(240|600)\.([1-9]\d{0,11})\.(jpg|jpeg|png|gif|webp)$/;
  const THUMB_HASH_RE = /^https:\/\/s[1-4]\.zerochan\.net\/(240|600)\/(\d{1,4})\/(\d{1,4})\/([1-9]\d{0,11})\.(jpg|jpeg|png|gif|webp)$/;
  const WORK_ID_RE = /^[1-9]\d{0,11}$/;
  function isValidStaticUrl(url, workId) {
    const m = STATIC_NAME_RE.exec(url) ?? STATIC_HASH_RE.exec(url);
    return m !== null && m[1] === workId;
  }
  function parseImgTitle(title) {
    if (!title) return null;
    const m = /(\d+)\s*[x×✕]\s*(\d+)\s+([\d.]+\s*[kmg]?b)\s+([a-z]+)\b/i.exec(title);
    if (!m) return null;
    const fmt = m[4].toLowerCase();
    if (!FORMATS.includes(fmt)) return null;
    return {
      width: Number.parseInt(m[1], 10),
      height: Number.parseInt(m[2], 10),
      fileSize: m[3].replace(/\s+/g, ""),
      format: fmt
    };
  }
  function thumbToFull(thumbUrl, format, workId) {
    let out = null;
    const n = THUMB_NAME_RE.exec(thumbUrl);
    if (n) out = `https://static.zerochan.net/${n[1]}.full.${n[3]}.${format}`;
    const hm = THUMB_HASH_RE.exec(thumbUrl);
    if (hm) out = `https://static.zerochan.net/full/${hm[2]}/${hm[3]}/${hm[4]}.${format}`;
    if (!out) return null;
    const id = n?.[3] ?? hm?.[4];
    if (workId !== void 0 && id !== workId) return null;
    return isValidStaticUrl(out, id) ? out : null;
  }
  function thumbToSample(thumbUrl) {
    const n = THUMB_NAME_RE.exec(thumbUrl);
    if (n) return thumbUrl.replace(/\.240\.(?=\d+\.[a-z]+$)/, ".600.");
    const hm = THUMB_HASH_RE.exec(thumbUrl);
    if (hm) return thumbUrl.replace(/\/240\//, "/600/");
    return null;
  }
  function absolute(href, base) {
    if (!href) return null;
    try {
      return new URL(href, base).href;
    } catch {
      return null;
    }
  }
  function workIdFromHref(href, base) {
    const abs = absolute(href, base);
    if (!abs) return null;
    const u = new URL(abs);
    if (u.hostname !== "www.zerochan.net") return null;
    const m = /^\/([1-9]\d{0,11})$/.exec(u.pathname);
    return m ? m[1] : null;
  }
  function thumbSrc(li) {
    const img = li.querySelector("img");
    if (!img) return null;
    return img.getAttribute("data-src") || img.getAttribute("src") || null;
  }
  function itemWorkId(li, base) {
    for (const a of li.querySelectorAll("a[href]")) {
      const id = workIdFromHref(a.getAttribute("href"), base);
      if (id) return id;
    }
    const d = li.getAttribute("data-id");
    return d && WORK_ID_RE.test(d) ? d : null;
  }
  function parseListingItem(li, base) {
    const workId = itemWorkId(li, base);
    if (!workId) return null;
    const thumbUrl = absolute(thumbSrc(li), base);
    const meta = parseImgTitle(li.querySelector("img")?.getAttribute("title"));
    for (const a of li.querySelectorAll('a[href*="static.zerochan.net"]')) {
      const href = absolute(a.getAttribute("href"), base);
      if (href && isValidStaticUrl(href, workId)) return { workId, thumbUrl, fullUrl: href, inferred: false, meta };
    }
    const fullUrl = thumbUrl && meta ? thumbToFull(thumbUrl, meta.format, workId) : null;
    return { workId, thumbUrl, fullUrl, inferred: fullUrl !== null, meta };
  }
  function parseListing(doc, base) {
    const out = [];
    const seen = /* @__PURE__ */ new Set();
    for (const li of doc.querySelectorAll("#thumbs > li")) {
      const it = parseListingItem(li, base);
      if (it && !seen.has(it.workId)) {
        seen.add(it.workId);
        out.push(it);
      }
    }
    return out;
  }
  function metaToWorkMeta(m) {
    return m ? { width: m.width, height: m.height, fileSize: m.fileSize, format: m.format } : null;
  }
  function jsonLdContentUrls(doc) {
    const urls = [];
    const visit = (node) => {
      if (Array.isArray(node)) node.forEach(visit);
      else if (node && typeof node === "object") {
        const o = node;
        if (typeof o["contentUrl"] === "string") urls.push(o["contentUrl"]);
        if (o["@graph"]) visit(o["@graph"]);
      }
    };
    for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        visit(JSON.parse(s.textContent ?? ""));
      } catch {
      }
    }
    return urls;
  }
  function parseDetail(doc, url) {
    const m = /^\/([1-9]\d{0,11})$/.exec(new URL(url).pathname);
    if (!m) return null;
    const workId = m[1];
    const candidates = [];
    for (const a of doc.querySelectorAll("#large a[href], a.download-button[href]")) {
      const href = absolute(a.getAttribute("href"), url);
      if (href) candidates.push(href);
    }
    candidates.push(...jsonLdContentUrls(doc));
    const fullUrl = candidates.find((c) => isValidStaticUrl(c, workId)) ?? null;
    const largeImg = doc.querySelector("#large img");
    const meta = parseImgTitle(largeImg?.getAttribute("title") ?? largeImg?.getAttribute("alt"));
    const tags = [...doc.querySelectorAll("#tags li a, ul#tags a")].map((a) => a.textContent?.trim() ?? "").filter((t, i, all) => t && all.indexOf(t) === i);
    return {
      workId,
      fullUrl,
      character: extractCharacter(doc),
      tags,
      ...meta ? { width: meta.width, height: meta.height } : {}
    };
  }
  function isDetailDocument(doc, url) {
    if (!/^\/[1-9]\d{0,11}$/.test(new URL(url).pathname)) return false;
    return !!doc.querySelector('#large, a.download-button, script[type="application/ld+json"]');
  }
  function extractCharacter(doc) {
    const crumbs = doc.querySelectorAll("nav.breadcrumbs a, .breadcrumbs a, #breadcrumbs a");
    const last = crumbs[crumbs.length - 1]?.textContent?.trim();
    if (last) return last;
    const h1 = doc.querySelector("#content h1, h1")?.textContent?.trim();
    return h1 ?? "";
  }
  function classifyListingPage(status, finalUrl, html, seen) {
    const challenge = /cf-chl-|challenge-platform|cf_chl_opt|<title>\s*Just a moment/i.test(html);
    if (challenge || (status === 403 || status === 503) && /cloudflare/i.test(html)) return { stop: "cloudflare_challenge", items: [] };
    let path = "";
    try {
      path = new URL(finalUrl).pathname;
    } catch {
    }
    if (/^\/(login|register)\b/.test(path)) return { stop: "login_required", items: [] };
    if (status !== 200) return { stop: "http_error", items: [] };
    const doc = new DOMParser().parseFromString(html, "text/html");
    const grid = doc.querySelector("#thumbs");
    if (!grid) {
      if (doc.querySelector('form[action*="login"] input[type="password"]')) return { stop: "login_required", items: [] };
      return { stop: "unexpected_markup", items: [] };
    }
    const items = parseListing(doc, finalUrl);
    if (items.length === 0) {
      if (grid.childElementCount || grid.textContent?.trim()) return { stop: "unexpected_markup", items: [] };
      return { stop: "end", items };
    }
    if (items.every((i) => seen.has(i.workId))) return { stop: "repeated_page", items: [] };
    return { stop: null, items };
  }
  function pageUrl(current, p) {
    const u = new URL(current);
    u.searchParams.set("p", String(p));
    u.hash = "";
    return u.href;
  }
  function currentPage(url) {
    const p = Number.parseInt(new URL(url).searchParams.get("p") ?? "1", 10);
    return Number.isFinite(p) && p > 0 ? p : 1;
  }
  const HOST = "www.zerochan.net";
  const ORIGIN = `https://${HOST}`;
  const SPACING_MS = 1e3;
  const MAX_PAGES_CAP = 50;
  function createLimiter() {
    return new RateLimiter(HOST, SPACING_MS);
  }
  function toWorkFacts(workId, url, inferred, character, extra = {}) {
    return {
      workId,
      outputs: [{ page: 0, url, ...inferred ? { inferred: true } : {} }],
      zerochan: {
        ...character ? { character, tag: character } : {},
        ...extra.tags?.length ? { tags: extra.tags } : {},
        ...extra.width ? { width: extra.width } : {},
        ...extra.height ? { height: extra.height } : {}
      }
    };
  }
  async function fetchDetail(workId, limiter, signal) {
    const url = `${ORIGIN}/${workId}`;
    const res = await siteFetch(url, limiter, signal);
    if (res.status !== 200) return null;
    return parseDetail(new DOMParser().parseFromString(res.text, "text/html"), url);
  }
  async function resolveItem(item, character, limiter, signal) {
    const dims = item.meta ? { width: item.meta.width, height: item.meta.height } : {};
    if (item.fullUrl) return { ok: true, work: toWorkFacts(item.workId, item.fullUrl, item.inferred, character, dims) };
    const d = await fetchDetail(item.workId, limiter, signal);
    if (!d?.fullUrl) return { ok: false, workId: item.workId, reason: "original_unavailable" };
    return { ok: true, work: toWorkFacts(item.workId, d.fullUrl, false, character, { ...dims, tags: d.tags }) };
  }
  class ListingCrawler {
    constructor(startUrl, startPage, maxPages, firstPageIds, character, limiter, fetchPage, signal, checkpoint) {
      this.startUrl = startUrl;
      this.startPage = startPage;
      this.maxPages = maxPages;
      this.character = character;
      this.limiter = limiter;
      this.fetchPage = fetchPage;
      this.signal = signal;
      this.checkpoint = checkpoint;
      this.lastPage = startPage;
      this.seen = new Set(firstPageIds);
    }
    stopReason = null;
    lastPage;
    unavailable = [];
    seen;
    async *[Symbol.asyncIterator]() {
      for (let i = 1; i < this.maxPages; i++) {
        const p = this.startPage + i;
        await this.checkpoint?.();
        const res = await this.fetchPage(pageUrl(this.startUrl, p), this.signal);
        const cls = classifyListingPage(res.status, res.url, res.text, this.seen);
        if (cls.stop) {
          this.stopReason = cls.stop;
          return;
        }
        const works = [];
        for (const it of cls.items) {
          if (this.seen.has(it.workId)) continue;
          this.seen.add(it.workId);
          await this.checkpoint?.();
          const r = await resolveItem(it, this.character, this.limiter, this.signal);
          if (r.ok) works.push(r.work);
          else this.unavailable.push(r.workId);
        }
        this.lastPage = p;
        yield { works, cursor: { page: p } };
      }
    }
  }
  function limitedFetcher(limiter) {
    return (url, signal) => siteFetch(url, limiter, signal);
  }
  async function repairNeedsBrowser(job, client, limiter, attempted, signal) {
    let repaired = 0;
    let unavailable = 0;
    for (const need of job.needsBrowser ?? []) {
      if (attempted.has(need.outputId)) continue;
      attempted.add(need.outputId);
      const d = await fetchDetail(need.workId, limiter, signal);
      if (!d?.fullUrl) {
        unavailable++;
        continue;
      }
      await repairOutput(client, job.id, need.outputId, d.fullUrl);
      repaired++;
    }
    return { repaired, unavailable };
  }
  const SITE = "zerochan";
  const DEFAULTS = { ...BASE_DEFAULTS, maxPages: 1 };
  const SAMPLE_WORK = {
    workId: "3912345",
    outputs: [{ page: 0, url: "https://static.zerochan.net/Hatsune.Miku.full.3912345.png", inferred: true }],
    zerochan: { character: "Hatsune Miku", tag: "Hatsune Miku", width: 1200, height: 1800 }
  };
  const THUMB = "#thumbs > li";
  function main() {
    const limiter = createLimiter();
    const repaired = /* @__PURE__ */ new Set();
    const autoRepair = (jobs) => {
      for (const job of jobs) {
        if (job.site !== SITE || !app.owns(job.id) || !job.needsBrowser?.length) continue;
        if (job.needsBrowser.every((n) => repaired.has(n.outputId))) continue;
        void repairNeedsBrowser(job, app.client, limiter, repaired).then((r) => {
          if (r.repaired) app.poller.start();
          if (r.unavailable) app.toast.show(`${r.unavailable} original${r.unavailable === 1 ? "" : "s"} unavailable on Zerochan.`, "warn");
        }).catch((err) => {
          if (!(err instanceof DaemonError && err.needsWake)) console.warn("[Aether] repair", err);
        });
      }
    };
    const app = new AetherApp({
      site: SITE,
      defaults: DEFAULTS,
      sampleWork: () => SAMPLE_WORK,
      onJobs: autoRepair,
      onRepair: async (job) => {
        for (const n of job.needsBrowser ?? []) repaired.delete(n.outputId);
        const r = await repairNeedsBrowser(job, app.client, limiter, repaired);
        app.toast.show(`Repair: ${r.repaired} resubmitted, ${r.unavailable} unavailable.`, r.unavailable ? "warn" : "success");
        app.poller.start();
      }
    });
    app.start();
    const downloadItem = (li, workId) => {
      const character = extractCharacter(document);
      const item = parseListingItem(li, location.href) ?? { workId, fullUrl: null, inferred: false, meta: null };
      if (item.workId !== workId) return;
      app.submitSingle(`Zerochan #${workId}`, async () => {
        const r = await resolveItem(item, character, limiter);
        if (!r.ok) throw new Error(`Original unavailable for #${workId}`);
        return r.work;
      });
    };
    const hover = new HoverButton({
      root: app.root,
      selector: THUMB,
      getWorkId: (li) => itemWorkId(li, location.href),
      onActivate: (li, workId) => downloadItem(li, workId)
    });
    hover.attach();
    const adapter = {
      selector: THUMB,
      getWorkId: (li) => itemWorkId(li, location.href),
      getPreviewUrls: (li) => {
        const src = thumbSrc(li);
        const abs = src ? new URL(src, location.href).href : null;
        const sample = abs ? thumbToSample(abs) : null;
        return sample ? [sample] : abs ? [abs] : [];
      },
      getWorkMeta: (li) => metaToWorkMeta(parseImgTitle(li.querySelector("img")?.getAttribute("title"))),
      // Z: explicit upgrade to the full image (never on plain hover).
      getZoomUrl: (li) => {
        const it = parseListingItem(li, location.href);
        if (it?.fullUrl) return it.fullUrl;
        const src = thumbSrc(li);
        const meta = parseImgTitle(li.querySelector("img")?.getAttribute("title"));
        return src && meta ? thumbToFull(new URL(src, location.href).href, meta.format) : null;
      }
    };
    const preview = new PreviewEngine(app.root, adapter, () => app.settings.get());
    preview.attach();
    const detail = {
      name: "detail",
      match: (path) => {
        const m = /^\/([1-9]\d{0,11})$/.exec(path);
        return m && isDetailDocument(document, location.href) ? { id: m[1] } : null;
      },
      mount: ({ params }) => {
        const action = app.setAction({ label: "Download original", onClick: () => {
          app.submitSingle(`Zerochan #${params.id}`, async () => {
            const d = parseDetail(document, location.href);
            if (!d?.fullUrl || d.workId !== params.id) throw new Error("Original unavailable on this page.");
            return {
              workId: d.workId,
              outputs: [{ page: 0, url: d.fullUrl }],
              zerochan: {
                ...d.character ? { character: d.character, tag: d.character } : {},
                ...d.tags.length ? { tags: d.tags } : {},
                ...d.width ? { width: d.width } : {},
                ...d.height ? { height: d.height } : {}
              }
            };
          });
        } });
        return () => action.dispose();
      }
    };
    const listing = {
      name: "listing",
      match: () => document.querySelector("#thumbs") ? true : null,
      mount: ({ signal }) => {
        const label = () => {
          const n = app.settings.get().maxPages;
          return n > 1 ? `Download all (${n} pages)` : "Download all on this page";
        };
        const action = app.setAction({ label: label(), onClick: () => startBatch(signal) });
        const unsub = app.settings.subscribe(() => action.setLabel(label()));
        return () => {
          unsub();
          action.dispose();
        };
      }
    };
    const startBatch = (signal) => {
      const startUrl = location.href;
      const maxPages = Math.min(MAX_PAGES_CAP, app.settings.get().maxPages);
      const character = extractCharacter(document);
      void app.withDaemon(async () => {
        const items = parseListing(document, startUrl);
        if (!items.length) {
          app.toast.show("No images found on this page.", "error");
          return;
        }
        const ready = items.filter((i) => i.fullUrl !== null);
        const sample = ready.slice(0, 25).map((i) => ({
          workId: i.workId,
          outputs: [{ page: 0, url: i.fullUrl, ...i.inferred ? { inferred: true } : {} }],
          zerochan: character ? { character, tag: character } : {}
        }));
        const plan = await app.planSample(sample);
        const unresolved = items.length - ready.length;
        const ok = await app.review({
          title: `Archive “${character || "this listing"}”`,
          lines: [
            `${items.length} works on this page${maxPages > 1 ? `, up to ${maxPages} pages from page ${currentPage(startUrl)}` : ""}.`,
            unresolved ? `${unresolved} need a detail-page lookup (≥ 1 s apart).` : "Every original on this page is resolvable.",
            "Pages are fetched ≥ 1 s apart; accepted works keep downloading if you close the tab after sealing."
          ],
          plan,
          confirmLabel: "Start archiving"
        });
        if (!ok) return;
        let crawler;
        const unavailable = [];
        async function* pages(control) {
          const combined = AbortSignal.any([signal, control.signal]);
          crawler = new ListingCrawler(startUrl, currentPage(startUrl), maxPages, items.map((i) => i.workId), character, limiter, limitedFetcher(limiter), combined, control.checkpoint);
          const rest = [];
          for (const it of items) {
            if (it.fullUrl) continue;
            await control.checkpoint();
            const r = await resolveItem(it, character, limiter, combined);
            if (r.ok) rest.push(r.work);
            else unavailable.push(r.workId);
          }
          if (rest.length) yield { works: rest, cursor: { page: currentPage(startUrl) } };
          yield* crawler;
        }
        const initial = ready.map((i) => ({
          workId: i.workId,
          outputs: [{ page: 0, url: i.fullUrl, ...i.inferred ? { inferred: true } : {} }],
          zerochan: {
            ...character ? { character, tag: character } : {},
            ...i.meta ? { width: i.meta.width, height: i.meta.height } : {}
          }
        }));
        await app.runCollection(
          {
            title: `Zerochan: ${character || "listing"}`,
            source: { url: startUrl, maxPages },
            pages,
            plan,
            result: () => {
              const missing = unavailable.length + crawler.unavailable.length;
              return {
                ...crawler.stopReason && crawler.stopReason !== "end" ? { stopReason: crawler.stopReason } : {},
                note: `Last page: ${crawler.lastPage}${missing ? ` · ${missing} original${missing === 1 ? "" : "s"} unavailable` : ""}`
              };
            }
          },
          initial
        );
      }).catch((err) => app.handleError(err));
    };
    const router = new Router([detail, listing]);
    router.start();
  }
  main();
})();
