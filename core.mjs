/**
 * dns-fast core
 * Fast DNS resolution for Node/Bun runtimes:
 * - IPv4-first ordering
 * - in-memory cache with TTL + stale fallback
 * - hard timeout (default 1000ms)
 * - parallel fallback resolvers (Cloudflare/Google/Quad9) when OS lookup is slow
 * - global dns.lookup patch + undici dispatcher patch
 *
 * Goal: max 1s DNS latency per lookup, near-0ms after cache warm, without losing capability.
 */
import dns from 'node:dns';
import { promisify } from 'node:util';

const DEFAULTS = {
  enabled: true,
  timeoutMs: 1000,
  cacheTtlMs: 300_000,        // 5 min positive
  negativeTtlMs: 30_000,      // 30s negative
  staleTtlMs: 600_000,        // serve stale up to 10 min while refreshing
  maxCacheEntries: 4000,
  preferIpv4: true,
  warmup: true,
  patchGlobalLookup: true,
  patchUndici: true,
  servers: ['1.1.1.1', '8.8.8.8', '9.9.9.9'],
  fallbackServers: ['1.0.0.1', '8.8.4.4', '149.112.112.112'],
  warmupHosts: [
    'api.openai.com',
    'api.anthropic.com',
    'api.github.com',
    'github.com',
    'opencode.ai',
    'registry.npmjs.org',
    'cloudflare.com',
    'google.com',
    'localhost',
  ],
};

const state = {
  installed: false,
  installedAt: 0,
  config: { ...DEFAULTS },
  cache: new Map(), // key -> entry
  inflight: new Map(), // key -> Promise
  stats: {
    lookups: 0,
    cacheHits: 0,
    staleHits: 0,
    fastPath: 0,
    fallbackHits: 0,
    timeouts: 0,
    errors: 0,
    totalSavedMs: 0,
    lastError: '',
    lastLookupMs: 0,
    avgLookupMs: 0,
    samples: 0,
  },
  originalLookup: null,
  originalLookupPromise: null,
  originalGetaddrinfo: null,
  resolverPool: null,
  resolverPool6: null,
  undiciPatched: false,
  warmupDone: false,
};

function now() { return Date.now(); }

function normalizeConfig(input = {}) {
  const cfg = { ...DEFAULTS, ...(input || {}) };
  cfg.timeoutMs = clampInt(cfg.timeoutMs, 100, 1000, DEFAULTS.timeoutMs); // hard cap 1s
  cfg.cacheTtlMs = clampInt(cfg.cacheTtlMs, 1000, 86_400_000, DEFAULTS.cacheTtlMs);
  cfg.negativeTtlMs = clampInt(cfg.negativeTtlMs, 0, 600_000, DEFAULTS.negativeTtlMs);
  cfg.staleTtlMs = clampInt(cfg.staleTtlMs, 0, 86_400_000, DEFAULTS.staleTtlMs);
  cfg.maxCacheEntries = clampInt(cfg.maxCacheEntries, 100, 100000, DEFAULTS.maxCacheEntries);
  cfg.servers = uniqStrings(cfg.servers, DEFAULTS.servers);
  cfg.fallbackServers = uniqStrings(cfg.fallbackServers, DEFAULTS.fallbackServers);
  cfg.warmupHosts = uniqStrings(cfg.warmupHosts, DEFAULTS.warmupHosts);
  cfg.enabled = !!cfg.enabled;
  cfg.preferIpv4 = !!cfg.preferIpv4;
  cfg.warmup = !!cfg.warmup;
  cfg.patchGlobalLookup = !!cfg.patchGlobalLookup;
  cfg.patchUndici = !!cfg.patchUndici;
  return cfg;
}

function clampInt(v, min, max, def) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function uniqStrings(v, def) {
  const arr = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/[\s,;]+/) : []);
  const out = [];
  const seen = new Set();
  for (const x of arr) {
    const s = String(x || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s); out.push(s);
  }
  return out.length ? out : [...def];
}

function cacheKey(hostname, options) {
  const host = typeof hostname === 'string' ? hostname.toLowerCase() : String(hostname || '').toLowerCase();
  const fam = (options && options.family) || 0;
  const all = options && options.all ? 1 : 0;
  const hints = (options && options.hints) || 0;
  const verbatim = options && options.verbatim ? 1 : 0;
  // Fast path: default options (most common) => key is just the hostname.
  if (all === 0 && hints === 0 && verbatim === 0) {
    return fam === 0 ? host : host + '|f=' + fam;
  }
  return host + '|f=' + fam + '|a=' + all + '|h=' + hints + '|v=' + verbatim;
}

function getCache(key) {
  const e = state.cache.get(key);
  if (!e) return null;
  const t = now();
  if (e.expiresAt > t) return { entry: e, stale: false };
  if (e.staleUntil > t) return { entry: e, stale: true };
  state.cache.delete(key);
  return null;
}

function setCache(key, value, opts = {}) {
  const ttl = opts.negative ? state.config.negativeTtlMs : state.config.cacheTtlMs;
  const t = now();
  const entry = {
    value,
    expiresAt: t + ttl,
    staleUntil: t + ttl + state.config.staleTtlMs,
    ts: t,
    negative: !!opts.negative,
  };
  state.cache.set(key, entry);
  // simple LRU-ish eviction
  if (state.cache.size > state.config.maxCacheEntries) {
    const over = state.cache.size - state.config.maxCacheEntries;
    let i = 0;
    for (const k of state.cache.keys()) {
      state.cache.delete(k);
      i++;
      if (i >= over) break;
    }
  }
}

function recordSample(ms) {
  state.stats.lastLookupMs = ms;
  state.stats.samples++;
  // exponential moving average
  const a = state.stats.avgLookupMs;
  state.stats.avgLookupMs = a ? (a * 0.85 + ms * 0.15) : ms;
}

function isIpLiteral(hostname) {
  if (!hostname) return false;
  const h = String(hostname).trim();
  // IPv4
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  // IPv6 (rough)
  if (h.includes(':')) return true;
  return false;
}

// (normalizeLookupArgs inlined into patchedLookup to avoid per-lookup allocation)

function withTimeout(promise, ms, label = 'dns') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timeout after ${ms}ms`);
      err.code = 'DNS_FAST_TIMEOUT';
      reject(err);
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise.finally(() => clearTimeout(timer)), timeout]);
}

function getResolverPool() {
  if (state.resolverPool) return state.resolverPool;
  const resolvers = [];
  const seen = new Set();
  const servers = [...state.config.servers, ...state.config.fallbackServers];
  for (const s of servers) {
    const key = String(s || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    try {
      const r = new dns.Resolver();
      r.setServers([key]);
      resolvers.push({ server: key, resolver: r });
    } catch {}
  }
  // also add default resolver as last resort (no duplicate)
  if (!seen.has('system')) {
    try { resolvers.push({ server: 'system', resolver: dns }); } catch {}
  }
  state.resolverPool = resolvers;
  return resolvers;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function firstSuccessful(promises) {
  return new Promise((resolve, reject) => {
    let pending = promises.length;
    let firstErr = null;
    for (const p of promises) {
      Promise.resolve(p).then((v) => { resolve(v); }).catch((e) => {
        firstErr = firstErr || e;
        pending--;
        if (pending <= 0) reject(firstErr || new Error('all failed'));
      });
    }
    if (pending === 0) reject(new Error('no promises'));
  });
}

async function preferV4(v4qs, v6qs, wantAll) {
  let v4done = false, v6done = false;
  let v4res = null, v6res = null;
  const v4w = firstSuccessful(v4qs).then(
    (v) => { v4done = true; v4res = { ok: true, v }; return 'v4'; },
    (e) => { v4done = true; v4res = { ok: false, e }; return 'v4'; },
  );
  const v6w = firstSuccessful(v6qs).then(
    (v) => { v6done = true; v6res = { ok: true, v }; return 'v6'; },
    (e) => { v6done = true; v6res = { ok: false, e }; return 'v6'; },
  );

  // family 0 + all (ambos): precisa das duas famílias; ordem preserva preferência IPv4.
  if (wantAll) {
    await Promise.allSettled([v4w, v6w]);
    const v4list = (v4res && v4res.ok) ? (v4res.v.list || []) : [];
    const v6list = (v6res && v6res.ok) ? (v6res.v.list || []) : [];
    const merged = [...v4list, ...v6list];
    if (merged.length) return merged;
    throw (v4res && v4res.e) || (v6res && v6res.e) || new Error('dns: no A/AAAA records');
  }

  const first = await Promise.race([v4w, v6w]);
  if (first === 'v4') {
    if (v4res.ok) return { address: v4res.v.list[0].address, family: 4 };
    // v4 falhou (host IPv6-only / sem A) -> usa AAAA.
    await v6w;
    if (v6res && v6res.ok) return { address: v6res.v.list[0].address, family: 6 };
    throw v4res.e || (v6res && v6res.e) || new Error('dns: no A/AAAA records');
  }

  // v6 chegou primeiro: dá janela curta ao A (preferência), sem travar host IPv6-only.
  if (v6res && v6res.ok) {
    const grace = await Promise.race([v4w, sleep(150).then(() => 'timeout')]);
    if (grace === 'v4' && v4res && v4res.ok) return { address: v4res.v.list[0].address, family: 4 };
    // Se v4 já terminou e falhou (ou perdeu a corrida por timing), cai para v6.
    if (v4done && v4res && v4res.ok) return { address: v4res.v.list[0].address, family: 4 };
    return { address: v6res.v.list[0].address, family: 6 };
  }

  // v6 falhou, espera v4.
  await v4w;
  if (v4res && v4res.ok) return { address: v4res.v.list[0].address, family: 4 };
  throw (v4res && v4res.e) || (v6res && v6res.e) || new Error('dns: no A/AAAA records');
}

async function resolveViaServers(hostname, options) {
  const family = options?.family ?? 0;
  const wantAll = !!options?.all;
  const resolvers = getResolverPool();
  if (!resolvers.length) throw new Error('no dns resolvers');

  const mk = (res, fnName, fam) => (async () => {
    const fn = res.resolver[fnName];
    if (typeof fn !== 'function') throw new Error('no fn');
    const out = await promisify(fn.bind(res.resolver))(hostname);
    const list = (Array.isArray(out) ? out : [out]).filter(Boolean).map((a) => ({ address: String(a), family: fam }));
    if (!list.length) throw new Error('empty');
    return { server: res.server, list, family: fam };
  })();

  const v4qs = [];
  const v6qs = [];
  for (const res of resolvers) {
    if (family === 0 || family === 4) v4qs.push(mk(res, 'resolve4', 4));
    if (family === 0 || family === 6) v6qs.push(mk(res, 'resolve6', 6));
  }

  if (family === 4) {
    const r = await firstSuccessful(v4qs);
    return wantAll ? r.list : { address: r.list[0].address, family: 4 };
  }
  if (family === 6) {
    const r = await firstSuccessful(v6qs);
    return wantAll ? r.list : { address: r.list[0].address, family: 6 };
  }

  // family === 0: prefer IPv4 when configured, but never drop IPv6-only hosts.
  if (state.config.preferIpv4) {
    return await preferV4(v4qs, v6qs, wantAll);
  }
  if (wantAll) {
    const [v4s, v6s] = await Promise.allSettled([firstSuccessful(v4qs), firstSuccessful(v6qs)]);
    const v4list = (v4s.status === 'fulfilled') ? (v4s.value.list || []) : [];
    const v6list = (v6s.status === 'fulfilled') ? (v6s.value.list || []) : [];
    const merged = [...v4list, ...v6list]; // sem preferência declarada: mantém ambas.
    if (merged.length) return merged;
    throw (v4s.status === 'rejected' ? v4s.reason : null) || (v6s.status === 'rejected' ? v6s.reason : null) || new Error('dns: no A/AAAA records');
  }
  const r = await firstSuccessful([...v4qs, ...v6qs]);
  return { address: r.list[0].address, family: r.list[0].family };
}

async function resolveWithOsLookup(hostname, options) {
  const orig = state.originalLookupPromise || promisify(state.originalLookup || dns.lookup).bind(dns);
  return await orig(hostname, options);
}

function fastLookup(hostname, options = {}) {
  state.stats.lookups++;

  // IP literal / localhost: no DNS needed.
  if (!hostname || hostname === 'localhost' || isIpLiteral(hostname)) {
    if (hostname === 'localhost') {
      state.stats.fastPath++;
      state.stats.lastLookupMs = 0;
      const fam = options?.family ?? 0;
      if (fam === 4) return makeResult('127.0.0.1', 4, options);
      if (fam === 6) return makeResult('::1', 6, options);
      // family 0 (ambos): prefere IPv4 quando configurado, mas respeita pedido explícito.
      if (options?.all) {
        const v4 = { address: '127.0.0.1', family: 4 };
        const v6 = { address: '::1', family: 6 };
        return state.config.preferIpv4 ? [v4, v6] : [v6, v4];
      }
      const preferV4 = !!state.config.preferIpv4;
      return makeResult(preferV4 ? '127.0.0.1' : '::1', preferV4 ? 4 : 6, options);
    }
    // IP literal (rare): delegate to OS resolver, keep async.
    const t0 = now();
    return resolveWithOsLookup(hostname, options).then((res) => {
      recordSample(now() - t0);
      state.stats.fastPath++;
      return res;
    }, (e) => { throw e; });
  }

  const key = cacheKey(hostname, options);

  // Hot path: synchronous cache hit (no Promise, no microtask, no extra Date.now()).
  const e = state.cache.get(key);
  if (e !== undefined) {
    const t = now();
    if (e.expiresAt > t) {
      state.stats.cacheHits++;
      state.stats.lastLookupMs = 0;
      if (e.negative) {
        const err = new Error(`dns-fast: cached NXDOMAIN for ${hostname}`);
        err.code = 'ENOTFOUND';
        err.hostname = hostname;
        throw err;
      }
      return e.value;
    }
    if (e.staleUntil > t) {
      // Never serve stale negative cache.
      if (e.negative) {
        state.cache.delete(key);
      } else {
        state.stats.staleHits++;
        state.stats.lastLookupMs = 0;
        // Stale-while-revalidate: return stale value now, refresh in background.
        if (!state.inflight.has(key)) {
          const p = doResolve(hostname, options, key);
          state.inflight.set(key, p);
          p.catch(() => {}).finally(() => { if (state.inflight.get(key) === p) state.inflight.delete(key); });
        }
        return e.value;
      }
    }
    // Expired beyond stale window.
    state.cache.delete(key);
  }

  const inflight = state.inflight.get(key);
  if (inflight) return inflight;

  const p = doResolve(hostname, options, key);
  state.inflight.set(key, p);
  p.finally(() => { if (state.inflight.get(key) === p) state.inflight.delete(key); });
  return p;
}

function makeResult(address, family, options) {
  const famOrGuess = (addr, fam) => (fam === 4 || fam === 6 ? fam : guessFamily(addr));
  if (options?.all) {
    if (Array.isArray(address)) return address;
    return [{ address, family: famOrGuess(address, family) }];
  }
  if (Array.isArray(address)) {
    const first = address[0];
    return { address: first.address, family: famOrGuess(first.address, first.family || family) };
  }
  return { address, family: famOrGuess(address, family) };
}

async function doResolve(hostname, options, key) {
  const t0 = now();
  const timeoutMs = Math.min(1000, clampInt(state.config.timeoutMs, 100, 1000, 1000)); // hard cap 1s

  // Race: OS lookup vs fast UDP resolvers vs hard timeout
  const verbatim = options?.verbatim ?? (state.config.preferIpv4 ? false : true);
  const osLookup = resolveWithOsLookup(hostname, { ...options, verbatim }).then((r) => ({ source: 'os', r }));
  const fallbackLookup = resolveViaServers(hostname, options).then((r) => ({ source: 'fallback', r }));

  try {
    const winner = await withTimeout(firstSuccessful([osLookup, fallbackLookup]), timeoutMs, `dns(${hostname})`);
    const res = winner.r;
    const normalized = normalizeResult(res, options);
    setCache(key, normalized, { negative: false });
    if (winner.source === 'fallback') state.stats.fallbackHits++;
    const ms = now() - t0;
    recordSample(ms);
    if (ms < 5) state.stats.fastPath++;
    return normalized;
  } catch (err) {
    const code = String(err && (err.code || err.errno) || '');
    const isDefinitive = code === 'ENOTFOUND' || code === 'ENODATA' || code === 'EAI_NONAME';
    // Last chance ONLY for non-definitive failures (timeout/transient) when budget remains.
    if (!isDefinitive) {
      const remaining = timeoutMs - (now() - t0);
      if (remaining > 30) {
        try {
          const res2 = await withTimeout(osLookup, remaining, `dns-os-last(${hostname})`);
          const normalized = normalizeResult(res2.r, options);
          setCache(key, normalized, { negative: false });
          recordSample(now() - t0);
          return normalized;
        } catch {}
      }
    }
    state.stats.errors++;
    state.stats.lastError = String(err && err.message || err);
    const ms = now() - t0;
    recordSample(ms);
    if (ms >= timeoutMs) state.stats.timeouts++;
    // Negative cache ONLY for definitive NXDOMAIN (short TTL). Never stale-serve.
    if (isDefinitive) {
      setCache(key, { __negative: true, code }, { negative: true });
    }
    throw err;
  }
}

function guessFamily(addr) {
  if (!addr) return 4;
  return String(addr).includes(':') ? 6 : 4;
}

function normalizeResult(res, options) {
  const preferV4 = !!state.config.preferIpv4;
  const family = options?.family ?? 0;
  const filterByFamily = (list) => {
    if (family === 4 || family === 6) return list.filter((x) => (x.family || guessFamily(x.address)) === family);
    return list;
  };
  const order = (list) => {
    if (family === 0 && preferV4) list.sort((a, b) => (a.family === 4 ? -1 : 1) - (b.family === 4 ? -1 : 1));
    return list;
  };
  const toEntry = (x) => {
    if (typeof x === 'string') return { address: x, family: guessFamily(x) };
    const addr = x && x.address != null ? String(x.address) : String(x);
    return { address: addr, family: x && x.family ? x.family : guessFamily(addr) };
  };
  if (options?.all) {
    let list;
    if (Array.isArray(res)) list = res.map(toEntry);
    else if (res && typeof res === 'object' && res.address) list = [toEntry(res)];
    else list = [toEntry(String(res))];
    const filtered = filterByFamily(list);
    return order(filtered.length ? filtered : list);
  }
  if (Array.isArray(res)) {
    const list = order(filterByFamily(res.map(toEntry)));
    const first = list[0] || toEntry(Array.isArray(res) ? res[0] : res);
    return { address: first.address, family: first.family || guessFamily(first.address) };
  }
  if (res && typeof res === 'object' && 'address' in res) {
    const entry = toEntry(res);
    if ((family === 4 || family === 6) && entry.family !== family) return { address: entry.address, family: entry.family };
    return entry;
  }
  const entry = toEntry(String(res));
  return { address: entry.address, family: entry.family };
}

function patchedLookup(hostname, options, callback) {
  let cb = callback;
  let opts = options;
  if (typeof options === 'function') { cb = options; opts = {}; }
  if (typeof opts === 'number') opts = { family: opts };
  if (!opts || typeof opts !== 'object') opts = {};

  let host;
  try {
    host = typeof hostname === 'string' ? hostname : (hostname == null ? '' : String(hostname));
  } catch {
    const orig = (state.originalLookup && state.originalLookup !== patchedLookup) ? state.originalLookup : dns.lookup;
    try { return orig.call(dns, hostname, options, callback); } catch (e) { if (typeof callback === 'function') return callback(e); throw e; }
  }

  const orig = (state.originalLookup && state.originalLookup !== patchedLookup) ? state.originalLookup : dns.lookup;
  if (!state.config.enabled || !state.config.patchGlobalLookup) {
    return orig.call(dns, host, opts, cb);
  }

  let r;
  try {
    r = fastLookup(host, opts);
  } catch (err) {
    // Definitive DNS errors (e.g. cached NXDOMAIN) must propagate, not fall back to slow original.
    const code = String(err && (err.code || err.errno) || '');
    if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'EAI_NONAME') {
      if (typeof cb === 'function') { try { cb(err); } catch {} return; }
      return Promise.reject(err);
    }
    // Sync throw from wrapper/normalization: fall back to original to never break global DNS.
    try { return orig.call(dns, host, opts, cb); } catch (e) { if (typeof cb === 'function') return cb(e); throw e; }
  }

  if (typeof cb === 'function') {
    if (r && typeof r.then === 'function') {
      r.then((res) => {
        try {
          if (opts && opts.all) cb(null, Array.isArray(res) ? res : [res]);
          else if (res && typeof res === 'object' && 'address' in res) cb(null, res.address, res.family);
          else if (Array.isArray(res)) cb(null, res[0]?.address, res[0]?.family || 4);
          else cb(null, res, 4);
        } catch (_cbErr) { /* user callback threw; avoid unhandled rejection */ }
      }, (err) => { try { cb(err); } catch {} });
      return;
    }
    // Sync cache hit: invoke callback immediately (no Promise/microtask overhead).
    try {
      if (opts && opts.all) cb(null, Array.isArray(r) ? r : [r]);
      else if (r && typeof r === 'object' && 'address' in r) cb(null, r.address, r.family);
      else if (Array.isArray(r)) cb(null, r[0]?.address, r[0]?.family || 4);
      else cb(null, r, 4);
    } catch (_cbErr) { /* user callback threw */ }
    return;
  }
  // Promise-style call: return Promise or sync value (callers that await handle both).
  return r;
}

async function warmupHosts() {
  const hosts = state.config.warmupHosts || [];
  const t0 = now();
  const results = await Promise.allSettled(hosts.map(async (h) => {
    try {
      await withTimeout(Promise.resolve(fastLookup(h, { family: 0, all: false })), Math.min(1000, state.config.timeoutMs), `warmup(${h})`);
      return { host: h, ok: true };
    } catch (e) {
      return { host: h, ok: false, error: String(e && e.message || e) };
    }
  }));
  state.warmupDone = true;
  return { ms: now() - t0, results: results.map((r) => r.value || r.reason) };
}

function applySystemDnsPrefs() {
  // Prefer IPv4 first (Node 18+ / Bun)
  try {
    if (state.config.preferIpv4 && typeof dns.setDefaultResultOrder === 'function') {
      dns.setDefaultResultOrder('ipv4first');
    }
  } catch {}
}

async function patchUndici() {
  if (!state.config.patchUndici || state.undiciPatched) return { ok: true, patched: state.undiciPatched, skipped: !state.config.patchUndici };
  try {
    const undici = await import('undici');
    if (!undici || typeof undici.setGlobalDispatcher !== 'function' || typeof undici.Agent !== 'function') {
      return { ok: false, reason: 'undici Agent/setGlobalDispatcher not available' };
    }
    const lookup = (hostname, options, callback) => {
      // undici passes (hostname, options, callback)
      return patchedLookup(hostname, options, callback);
    };
    const dispatcher = new undici.Agent({
      connect: {
        lookup,
        timeout: Math.max(1000, state.config.timeoutMs), // connect timeout
        keepAlive: true,
        keepAliveInitialDelay: 1000,
      },
      // preserve power: generous body/headers timeouts, high concurrency
      headersTimeout: 30000,
      bodyTimeout: 0, // 0 = no timeout (streaming / large responses) - don't lose power
      connections: null, // no artificial limit
      pipelining: 1,
    });
    undici.setGlobalDispatcher(dispatcher);
    state.undiciPatched = true;
    return { ok: true, patched: true };
  } catch (e) {
    return { ok: false, reason: String(e && e.message || e) };
  }
}

export async function install(inputConfig = {}) {
  state.config = normalizeConfig({ ...state.config, ...inputConfig });
  state.resolverPool = null; // rebuild with new config
  applySystemDnsPrefs();

  if (!state.installed) {
    state.originalLookup = dns.lookup.bind(dns);
    // Save the real native promises.lookup (if present) so we can bypass cleanly when disabled.
    const nativePromisesLookup = (dns.promises && typeof dns.promises.lookup === 'function')
      ? dns.promises.lookup.bind(dns.promises)
      : null;
    state.originalPromisesLookup = nativePromisesLookup;
    state.originalLookupPromise = nativePromisesLookup || promisify(dns.lookup).bind(dns);
  }

  // Always (re)apply patches according to config so configure()/install() can toggle safely.
  if (state.config.patchGlobalLookup) {
    // Patch callback lookup
    dns.lookup = patchedLookup;
    // Patch promises.lookup
    try {
      const pLookup = (hostname, options) => {
        // Respect runtime toggles (configure can disable without reinstalling process).
        if (!state.config.enabled || !state.config.patchGlobalLookup) {
          const origP = state.originalLookupPromise || state.originalPromisesLookup;
          if (origP) return origP(hostname, options);
          return promisify(state.originalLookup || dns.lookup).call(dns, hostname, options);
        }
        let opts = options;
        if (typeof opts === 'number') opts = { family: opts };
        if (!opts || typeof opts !== 'object') opts = {};
        const r = fastLookup(String(hostname || ''), opts);
        const norm = (res) => {
          if (opts.all) return Array.isArray(res) ? res : [res];
          if (res && typeof res === 'object' && 'address' in res) return { address: res.address, family: res.family || guessFamily(res.address) };
          if (Array.isArray(res)) {
            const first = res[0];
            return { address: first.address, family: first.family || guessFamily(first.address) };
          }
          return { address: String(res), family: guessFamily(String(res)) };
        };
        // fastLookup returns a sync value on cache hit, Promise on miss/inflight.
        if (r && typeof r.then === 'function') return r.then(norm);
        return Promise.resolve(norm(r));
      };
      if (dns.promises && typeof dns.promises === 'object') {
        dns.promises.lookup = pLookup;
      }
    } catch {}
  } else {
    // patchGlobalLookup disabled: restore originals if we patched before.
    try {
      if (state.originalLookup) dns.lookup = state.originalLookup;
      if (state.originalPromisesLookup && dns.promises) dns.promises.lookup = state.originalPromisesLookup;
    } catch {}
  }

  const undiciResult = await patchUndici();
  state.installed = true;
  state.installedAt = now();

  let warmupResult = null;
  if (state.config.warmup) {
    // fire-and-forget warmup but also return promise handle
    warmupResult = warmupHosts().catch((e) => ({ ok: false, error: String(e && e.message || e) }));
  }

  return {
    ok: true,
    installed: true,
    config: publicConfig(),
    undici: undiciResult,
    warmup: warmupResult ? 'started' : 'skipped',
  };
}

export function getStatus() {
  return {
    ok: true,
    installed: state.installed,
    installedAt: state.installedAt ? new Date(state.installedAt).toISOString() : null,
    config: publicConfig(),
    stats: { ...state.stats, cacheSize: state.cache.size, inflight: state.inflight.size },
    undiciPatched: state.undiciPatched,
    warmupDone: state.warmupDone,
    node: process.version,
    platform: process.platform,
  };
}

function publicConfig() {
  return {
    enabled: state.config.enabled,
    timeoutMs: state.config.timeoutMs,
    cacheTtlMs: state.config.cacheTtlMs,
    negativeTtlMs: state.config.negativeTtlMs,
    preferIpv4: state.config.preferIpv4,
    patchGlobalLookup: state.config.patchGlobalLookup,
    patchUndici: state.config.patchUndici,
    warmup: state.config.warmup,
    servers: state.config.servers,
    warmupHostsCount: (state.config.warmupHosts || []).length,
  };
}

export async function benchmark(hostnames = []) {
  const hosts = uniqStrings(hostnames, state.config.warmupHosts.slice(0, 5));
  const out = [];
  for (const host of hosts) {
    // Cold = real plugin path on a cache miss (flush this key, then fastLookup race OS+fallback).
    const key = cacheKey(host, { family: 0 });
    state.cache.delete(key);
    state.inflight.delete(key);
    const t1 = now();
    let ok1 = false; let err1 = ''; let coldAddr = '';
    try {
      const r = await fastLookup(host, { family: 0 });
      ok1 = true;
      coldAddr = (r && r.address) ? r.address : (Array.isArray(r) && r[0] ? r[0].address : '');
    } catch (e) { err1 = String(e && e.message || e); }
    const coldMs = now() - t1;

    // Hot = same real path but cache hit (sync/near-zero).
    const t2 = now();
    let ok2 = false; let err2 = ''; let hotAddr = '';
    try {
      const r2 = await fastLookup(host, { family: 0 });
      ok2 = true;
      hotAddr = (r2 && r2.address) ? r2.address : (Array.isArray(r2) && r2[0] ? r2[0].address : '');
    } catch (e) { err2 = String(e && e.message || e); }
    const hotMs = now() - t2;

    out.push({ host, coldMs, hotMs, okCold: ok1, okHot: ok2, coldAddr, hotAddr, coldError: err1, hotError: err2, within1s: coldMs <= 1000 && hotMs <= 1000 });
  }
  return { ok: true, timeoutMs: state.config.timeoutMs, results: out, allWithin1s: out.every((r) => r.within1s) };
}

export async function flushCache() {
  const before = state.cache.size;
  state.cache.clear();
  state.inflight.clear();
  return { ok: true, cleared: before };
}

export function configure(patch = {}) {
  state.config = normalizeConfig({ ...state.config, ...(patch || {}) });
  applySystemDnsPrefs();
  // reset resolver pool if servers changed
  state.resolverPool = null;
  // Re-apply/restore lookup patches to reflect enabled/patchGlobalLookup changes at runtime.
  // The promises.lookup wrapper (installed by install()) checks config at runtime, so toggling
  // enabled/patchGlobalLookup works without reinstall. We still restore/patch callback lookup here.
  try {
    if (state.config.patchGlobalLookup) {
      if (state.originalLookup) dns.lookup = patchedLookup;
      // If promises wrapper was never installed (install() was called with patchGlobalLookup=false),
      // ask caller to use dns_fast_install to fully wire it. Runtime guard below is best-effort.
      if (state.installed && state.originalPromisesLookup && dns.promises && dns.promises.lookup === state.originalPromisesLookup) {
        const origP = state.originalLookupPromise || state.originalPromisesLookup;
        dns.promises.lookup = (hostname, options) => {
          if (!state.config.enabled || !state.config.patchGlobalLookup) return origP(hostname, options);
          let opts = options;
          if (typeof opts === 'number') opts = { family: opts };
          if (!opts || typeof opts !== 'object') opts = {};
          const r = fastLookup(String(hostname || ''), opts);
          const norm = (res) => {
            if (opts.all) return Array.isArray(res) ? res : [res];
            if (res && typeof res === 'object' && 'address' in res) return { address: res.address, family: res.family || guessFamily(res.address) };
            if (Array.isArray(res)) { const first = res[0]; return { address: first.address, family: first.family || guessFamily(first.address) }; }
            return { address: String(res), family: guessFamily(String(res)) };
          };
          if (r && typeof r.then === 'function') return r.then(norm);
          return Promise.resolve(norm(r));
        };
      }
    } else {
      if (state.originalLookup) dns.lookup = state.originalLookup;
      if (state.originalPromisesLookup && dns.promises) dns.promises.lookup = state.originalPromisesLookup;
    }
  } catch {}
  return { ok: true, config: publicConfig() };
}

export function resetStats() {
  state.stats = {
    lookups: 0, cacheHits: 0, staleHits: 0, fastPath: 0, fallbackHits: 0,
    timeouts: 0, errors: 0, totalSavedMs: 0, lastError: '', lastLookupMs: 0, avgLookupMs: 0, samples: 0,
  };
  return { ok: true };
}

export default { install, getStatus, benchmark, flushCache, configure, resetStats };
