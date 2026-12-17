# dns-fast (gambiarra-dns-fast)

Plugin OpenCode/Gambiarra para reduzir latência de resolução DNS no runtime Node/Bun.

## O que faz

- Força `IPv4-first` (`dns.setDefaultResultOrder('ipv4first')`).
- Cache DNS em memória (TTL positivo/negativo + stale-while-revalidate).
- Timeout duro por lookup (default `1000ms`).
- Corrida em paralelo: `dns.lookup` do SO vs resolvers rápidos (`1.1.1.1`, `8.8.8.8`, `9.9.9.9`, com fallback `1.0.0.1`, `8.8.4.4`, `149.112.112.112`).
- Patch global de `dns.lookup` e `dns.promises.lookup`.
- Patch do dispatcher `undici` (fetch global) com lookup rápido.
- Warmup de hosts comuns na instalação.

**Meta:** latência DNS `<= 1s` por lookup (pior caso) e ~`0ms` após warmup/cache, sem perda de capacidade (fallback para lookup original/SO).

## Instalação

1. Coloque a pasta do plugin em `plugins/dns-fast` (este diretório).
2. Registre o plugin no config do OpenCode/Gambiarra (ex.: entrada de plugin apontando para `./plugins/dns-fast` / `gambiarra-dns-fast`).
3. Recarregue o OpenCode. O patch é aplicado automaticamente na importação/inicialização do plugin (`install` best-effort).

Sem dependências externas (usa módulos nativos `node:dns`/`node:util` e `undici` quando disponível).

## Tools

| Tool | Descrição | Args principais |
|---|---|---|
| `dns_fast_status` | Mostra status (instalado, config, stats, cache/inflight, patch undici). | — |
| `dns_fast_install` | Instala/reaplica o patch DNS rápido. | `timeout_ms`, `prefer_ipv4`, `warmup`, `patch_undici`, `servers` (CSV) |
| `dns_fast_configure` | Atualiza config em runtime. | `enabled`, `timeout_ms`, `cache_ttl_ms`, `negative_ttl_ms`, `prefer_ipv4`, `patch_global_lookup`, `patch_undici`, `warmup`, `servers`, `warmup_hosts` |
| `dns_fast_benchmark` | Mede latência (cold resolver vs lookup com cache/patch) e valida meta `<= 1s`. | `hosts` (CSV/JSON) |
| `dns_fast_flush` | Limpa cache DNS em memória e inflight. | — |
| `dns_fast_reset_stats` | Zera estatísticas de runtime. | — |

## Configuração (defaults)

- `timeoutMs`: `1000`
- `cacheTtlMs`: `300000` (5 min)
- `negativeTtlMs`: `30000`
- `preferIpv4`: `true`
- `patchGlobalLookup`: `true`
- `patchUndici`: `true`
- `warmup`: `true`
- `servers`: `1.1.1.1,8.8.8.8,9.9.9.9`

## Verificação rápida

```text
dns_fast_status
dns_fast_benchmark hosts="api.openai.com,api.github.com,registry.npmjs.org"
```

Critério: `allWithin1s=true` e `hotMs` baixo (cache hit). 
