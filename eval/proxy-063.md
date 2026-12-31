# Vif 0.6.3 proxy comparison

The new default sent **19.3% fewer tool-output tokens** than 0.6.2 on 358 locally cached results with inferred tool types. On a separate eight-call diagnostic replay, it sent **60.8% fewer tokens** and preserved all 22 checked facts. These are offline measurements. The historical seven-day figure of 23.6% measures tool-output bytes across all requests, including repeated history and untouched results. The cache sample cannot predict the next seven-day figure.

## Local results

The same 358 digest-verified outputs contained 1,619,901 bytes and 533,949 tokens. Each run used 30 fresh histories of up to 12 outputs with unique call IDs and a loopback echo upstream. The time column is median local rewrite time per batch. Percentages use the original content as denominator.

| Settings | Sent bytes | Bytes saved | Sent tokens | Tokens saved | ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 0.6.2 defaults | 890,161 | 45.05% | 294,130 | 44.91% | 4.960 |
| 0.6.3 adaptive | 736,414 | 54.54% | 237,473 | 55.53% | 5.067 |
| 0.6.3 fixed 2048 / 3072 | 719,034 | 55.61% | 231,906 | 56.57% | 5.111 |
| 0.6.3 fixed 2048 / 4096 | 726,935 | 55.12% | 233,807 | 56.21% | 5.387 |

The cache contains outputs saved by a previous proxy, so it overrepresents compressible results. It omits the original command context. We assigned thread tools to JSON objects with `polls`, `turns` or `threads` and used a generic shell tool for the rest. With no tool hints at all, byte reduction rose from 44.52% to 53.51% and token reduction from 44.13% to 51.98%. No private fixtures are distributed.

## Eight-call replay

Each request includes every earlier result. Counts cover tool outputs alone, with fixture paths, test duration fields and recovery directory names normalized. We counted tokens with `o200k_base`. The same eight inputs cover an incident traceback, OpenAPI document, service health, scheduler log, checkout diff, payout source, failing tests and queue source.

| Settings | Cumulative bytes | Cumulative tokens | Token reduction | Facts retained |
| --- | ---: | ---: | ---: | ---: |
| Raw | 521,220 | 160,330 | 0% | 22/22 |
| Headroom 0.46.0 | 271,448 | 90,127 | 43.79% | 22/22 |
| Vif 0.6.2 defaults | 221,380 | 67,958 | 57.61% | 22/22 |
| Vif 0.6.3 adaptive | 91,731 | 26,617 | 83.40% | 22/22 |
| Vif 0.6.3 fixed 2048 / 3072 | 80,658 | 23,665 | 85.24% | 22/22 |
| Vif 0.6.3 fixed 2048 / 4096 | 99,316 | 29,680 | 81.49% | 22/22 |

Both fixed limits on the old engine lost the payout handler name. Prioritizing matching declarations over imports containing “Error” restored it. The adaptive policy also retains the full 1,714-token payout source, compared with 730 tokens under fixed 2048 / 3072. That additional evidence is why the smallest fixed cap is optional.

Each 0.6.3 policy passed all probes on ten replays and preserved 70 of 70 prior prefixes. The median rewrite for the default was 0.869 ms across 80 requests, versus 0.939 ms on 0.6.2. Headroom's frozen and ordinary runs scored identically. These checks establish the presence of selected facts. They do not measure model accuracy, billing or follow-up turns.

## Tool schemas and prefix stability

A local Codex client produced a request with 557 tools including 542 cached connector definitions. The schema occupied 1,272,075 bytes and 297,007 tokens. With sorting, masking and compaction enabled, 0.6.2 sent 468,956 bytes and 103,286 tokens. Version 0.6.3 sent **411,641 bytes and 90,575 tokens**. That raises byte reduction from 63.13% to 67.64% and token reduction from 65.22% to 69.50%. The rebuilt request differs from the original live traffic. Vif does not log those schemas.

The public synthetic fixture includes 953,313 bytes of tool definitions in a 5,723,823-byte request. Sent schema bytes fell from 453,753 to 415,353. The 0.6.3 median cached append took 0.504 ms, versus 0.481 ms on 0.6.2. All 30 appends kept the frozen prefix, matched the full rewrite byte for byte and logged zero drift. Initial processing took 111.8 ms. These measurements exclude network and inference latency.

Reproduce the public checks on an idle release build with Node.js and both binaries installed together.

```sh
export VIF_BIN="$PWD/build-release/vif"
node --test tests/proxy*.test.mjs tests/diagnostics.test.mjs
VIF_BENCH_TOOLS=1 VIF_DELTA_MAX_MS=1 node eval/proxy_delta_bench.mjs
```
