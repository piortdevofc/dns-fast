import { tool } from "@opencode/plugin";
import * as dnsFast from "./core.mjs";

/**
 * dns-fast (OpenCode / Gambiarra plugin)
 *
 * Corrige lentidão de DNS no runtime do opencode/node/bun:
 * - força IPv4-first
 * - cache DNS em memória (TTL + stale-while-revalidate)
 * - timeout duro por lookup (default 1000ms)
 * - corrida OS lookup vs resolvers rápidos (1.1.1.1/8.8.8.8/9.9.9.9)
 * - patch global de dns.lookup/dns.promises.lookup
 * - patch do dispatcher undici (fetch) com lookup rápido
 * - warmup de hosts comuns
 *
 * Objetivo: resposta DNS <= 1s no máximo, sem perder capacidade.
 */

type AnyObj = Record<string, any>;

function asObj(v: any): AnyObj {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as AnyObj) : {};
}
function str(v: any): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}
function parseJsonMaybe(v: any): any {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (!s) return undefined;
  if (!(s.startsWith("{") || s.startsWith("["))) return v;
  try { return JSON.parse(s); } catch { return v; }
}
function normalizeStringArray(raw: any): string[] {
  const v = parseJsonMaybe(raw);
  if (Array.isArray(v)) return v.map(str).map((s) => s.trim()).filter(Boolean);
  if (typeof v === "string" && v.trim()) return v.split(/[\,\n;\s]+/).map((s) => s.trim()).filter(Boolean);
  return [];
}

let _installed: Promise<any> | null = null;
async function ensureInstalled(config: AnyObj = {}) {
  if (!_installed) {
    const p = dnsFast.install(config);
    _installed = p;
    // On failure, clear memo so next call can retry (transient startup errors must not poison forever).
    p.catch(() => { if (_installed === p) _installed = null; });
  }
  return _installed;
}

function resetInstallMemo() { _installed = null; }

// install ASAP on import (best-effort) - never throw, never leave unhandled rejection
void ensureInstalled({}).catch(() => { /* retry on first tool call */ });

export default async function DnsFastPlugin(_ctx: any) {
  await ensureInstalled({});

  return {
    tool: {
      dns_fast_status: tool({
        description: "Mostra status do dns-fast (patch DNS global, cache, stats, latência, config).",
        args: {},
        async execute() {
          await ensureInstalled({});
          return JSON.stringify(dnsFast.getStatus(), null, 2);
        },
      }),

      dns_fast_install: tool({
        description: "Instala/reaplica o patch DNS rápido (IPv4-first, cache, timeout 1s, fallback paralelo, undici).",
        args: {
          timeout_ms: tool.schema.number().optional().describe("Timeout duro por lookup (ms). Default 1000."),
          prefer_ipv4: tool.schema.boolean().optional().describe("Preferir IPv4 (default true)."),
          warmup: tool.schema.boolean().optional().describe("Fazer warmup de hosts comuns (default true)."),
          patch_undici: tool.schema.boolean().optional().describe("Patchar undici/fetch global dispatcher (default true)."),
          servers: tool.schema.string().optional().describe("Servidores DNS fallback separados por vírgula (default 1.1.1.1,8.8.8.8,9.9.9.9)."),
        },
        async execute(args: any) {
          const cfg: AnyObj = {};
          if (args.timeout_ms !== undefined) cfg.timeoutMs = args.timeout_ms;
          if (args.prefer_ipv4 !== undefined) cfg.preferIpv4 = !!args.prefer_ipv4;
          if (args.warmup !== undefined) cfg.warmup = !!args.warmup;
          if (args.patch_undici !== undefined) cfg.patchUndici = !!args.patch_undici;
          const servers = normalizeStringArray(args.servers);
          if (servers.length) cfg.servers = servers;
          // Reset memo so a poisoned/old install doesn't block recovery; then install fresh.
          resetInstallMemo();
          const p = dnsFast.install(cfg);
          _installed = p;
          p.catch(() => { if (_installed === p) _installed = null; });
          const res = await p;
          return JSON.stringify(res, null, 2);
        },
      }),

      dns_fast_configure: tool({
        description: "Atualiza configuração do dns-fast em runtime (timeout/cache/servers/warmup hosts).",
        args: {
          enabled: tool.schema.boolean().optional(),
          timeout_ms: tool.schema.number().optional(),
          cache_ttl_ms: tool.schema.number().optional(),
          negative_ttl_ms: tool.schema.number().optional(),
          prefer_ipv4: tool.schema.boolean().optional(),
          patch_global_lookup: tool.schema.boolean().optional(),
          patch_undici: tool.schema.boolean().optional(),
          warmup: tool.schema.boolean().optional(),
          servers: tool.schema.string().optional().describe("Lista CSV/JSON de servidores DNS."),
          warmup_hosts: tool.schema.string().optional().describe("Lista CSV/JSON de hosts para warmup."),
        },
        async execute(args: any) {
          await ensureInstalled({});
          const patch: AnyObj = {};
          if (args.enabled !== undefined) patch.enabled = !!args.enabled;
          if (args.timeout_ms !== undefined) patch.timeoutMs = args.timeout_ms;
          if (args.cache_ttl_ms !== undefined) patch.cacheTtlMs = args.cache_ttl_ms;
          if (args.negative_ttl_ms !== undefined) patch.negativeTtlMs = args.negative_ttl_ms;
          if (args.prefer_ipv4 !== undefined) patch.preferIpv4 = !!args.prefer_ipv4;
          if (args.patch_global_lookup !== undefined) patch.patchGlobalLookup = !!args.patch_global_lookup;
          if (args.patch_undici !== undefined) patch.patchUndici = !!args.patch_undici;
          if (args.warmup !== undefined) patch.warmup = !!args.warmup;
          const servers = normalizeStringArray(args.servers);
          if (servers.length) patch.servers = servers;
          const warmupHosts = normalizeStringArray(args.warmup_hosts);
          if (warmupHosts.length) patch.warmupHosts = warmupHosts;
          return JSON.stringify(dnsFast.configure(patch), null, 2);
        },
      }),

      dns_fast_benchmark: tool({
        description: "Mede latência DNS (cold resolver vs lookup com cache/patch). Valida meta <= 1s.",
        args: {
          hosts: tool.schema.string().optional().describe("Hosts CSV/JSON para testar. Default: hosts comuns."),
        },
        async execute(args: any) {
          await ensureInstalled({});
          const hosts = normalizeStringArray(args.hosts);
          const res = await dnsFast.benchmark(hosts);
          return JSON.stringify(res, null, 2);
        },
      }),

      dns_fast_flush: tool({
        description: "Limpa cache DNS em memória do dns-fast.",
        args: {},
        async execute() {
          await ensureInstalled({});
          return JSON.stringify(await dnsFast.flushCache(), null, 2);
        },
      }),

      dns_fast_reset_stats: tool({
        description: "Zera estatísticas do dns-fast.",
        args: {},
        async execute() {
          await ensureInstalled({});
          return JSON.stringify(dnsFast.resetStats(), null, 2);
        },
      }),
    },
  };
}
