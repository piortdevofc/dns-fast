# dns-fast

Resumo do Plugin

O dns-fast é um plugin do OpenCode que corrige lentidão de DNS no runtime Node.js com teto duro de 1 segundo por lookup, sem perder capacidade de resolução.

O que faz: aplica patch global em dns.lookup e dns.promises.lookup (e no dispatcher global do undici/fetch) para resolver nomes com corrida em paralelo entre o resolvedor do SO e DNS de fallback (1.1.1.1, 8.8.8.8, 9.9.9.9), devolvendo o primeiro resultado válido.
Cache e velocidade: cache positivo/negativo com TTL (hit quente ~0 ms, stale-while-revalidate), fast-path para localhost/IPs literais e preferência por IPv4. NXDOMAIN real é propagado corretamente (sem mascarar erro).
Controle: ferramentas dns_fast_status, dns_fast_install, dns_fast_benchmark, dns_fast_flush_cache, dns_fast_reset_stats para configurar timeout/servidores, medir latência, limpar cache e ver estatísticas.
Efeito prático: lookups deixam de travar por lentidão/timeout longo do DNS; respostas ficam dentro de 1s no pior caso e instantâneas no cache. Instalação sincronizada em D:\projetos piort\plugins\dns-fast e C:\Users\Administrator\.config\opencode\plugins\dns-fast.
