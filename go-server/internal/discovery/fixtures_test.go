// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

// Recorded bodies from the reference box, 2026-08-26. These are the exact
// shapes that defeated discovery, captured verbatim so the tests are hermetic:
// httptest replays them, nothing here touches the network.
//
// The live evidence run lives in live_test.go behind RIGRUN_DISCOVERY_LIVE and
// is not part of the default suite.

// :8087 -- vLLM serving qwen3.8-27b. A reasoning model: it fills `reasoning`
// as well as `content`, and at a 16-token budget it has been seen to fill only
// `reasoning`.
const fx8087Models = `{"object":"list","data":[{"id":"qwen3.8-27b","object":"model","created":1787747032,"owned_by":"vllm","root":"/data/rigrun/models/qwen3.8-27b-mtp-nvfp4","parent":null,"max_model_len":262144,"permission":[{"id":"modelperm-b4a2ebf8a1821085","object":"model_permission","created":1787747032,"allow_create_engine":false,"allow_sampling":true,"allow_logprobs":true,"allow_search_indices":false,"allow_view":true,"allow_fine_tuning":false,"organization":"*","group":null,"is_blocking":false}]}]}`

const fx8087Completion = `{"id":"chatcmpl-a89b7cf46dc92c9b","object":"chat.completion","created":1787747041,"model":"qwen3.8-27b","choices":[{"index":0,"message":{"role":"assistant","content":"\n\nPONG","refusal":null,"annotations":null,"audio":null,"function_call":null,"tool_calls":[],"reasoning":"The user wants me to reply with exactly one word: PONG. This is a simple request - just output the word \"PONG\".\n"},"logprobs":null,"finish_reason":"stop","stop_reason":null,"token_ids":null}],"service_tier":null,"system_fingerprint":null,"usage":{"prompt_tokens":60,"total_tokens":94,"completion_tokens":34,"prompt_tokens_details":null},"prompt_logprobs":null,"prompt_token_ids":null,"kv_transfer_params":null}`

// The same endpoint at max_tokens: 16 -- the budget that made two healthy
// models look dead. Content came back empty and the answer was under
// `reasoning`. A probe that reads only `content` scores this as a failure.
const fx8087CompletionStarved = `{"id":"chatcmpl-801a363d1f81cf0d","object":"chat.completion","created":1787747593,"model":"qwen3.8-27b","choices":[{"index":0,"message":{"role":"assistant","content":"","refusal":null,"annotations":null,"audio":null,"function_call":null,"tool_calls":[],"reasoning":"The user wants a one-word reply: PONG.\n"},"logprobs":null,"finish_reason":"length","stop_reason":null,"token_ids":null}],"service_tier":null,"system_fingerprint":null,"usage":{"prompt_tokens":60,"total_tokens":76,"completion_tokens":16,"prompt_tokens_details":null},"prompt_logprobs":null,"prompt_token_ids":null,"kv_transfer_params":null}`

// :8088 -- vLLM serving muse-glimmer-30b. Also a reasoning model; it spent 123
// completion tokens deliberating over a one-word answer, which is exactly why
// the budget floor is 256 and not 16.
const fx8088Models = `{"object":"list","data":[{"id":"muse-glimmer-30b","object":"model","created":1787747033,"owned_by":"vllm","root":"/model","parent":null,"max_model_len":131072,"permission":[{"id":"modelperm-b1120deaedaa5307","object":"model_permission","created":1787747033,"allow_create_engine":false,"allow_sampling":true,"allow_logprobs":true,"allow_search_indices":false,"allow_view":true,"allow_fine_tuning":false,"organization":"*","group":null,"is_blocking":false}]}]}`

const fx8088Completion = `{"id":"chatcmpl-85e90d0c9c3c2815","object":"chat.completion","created":1787747591,"model":"muse-glimmer-30b","choices":[{"index":0,"message":{"role":"assistant","content":"PONG","refusal":null,"annotations":null,"audio":null,"function_call":null,"reasoning":"Reply with exactly one word: PONG\n\nWe need reply with exactly one word: PONG. Probably output \"PONG\". The instruction says reply with exactly one word: PONG. So output PONG.\n\nReturn."},"logprobs":null,"finish_reason":"stop","stop_reason":200008,"token_ids":null,"routed_experts":null}],"service_tier":null,"system_fingerprint":"vllm-0.26.1rc1.dev608+g99a10304d-42e3b834","usage":{"prompt_tokens":64,"total_tokens":187,"completion_tokens":123,"prompt_tokens_details":null},"prompt_logprobs":null,"prompt_token_ids":null,"prompt_text":null,"kv_transfer_params":null,"ec_transfer_params":null,"metrics":null}`

// :8089 -- vLLM serving gemma4-26b-a4b. Not a reasoning model: `reasoning` is
// null and the answer is plain content in three tokens.
const fx8089Models = `{"object":"list","data":[{"id":"gemma4-26b-a4b","object":"model","created":1787747033,"owned_by":"vllm","root":"/data/rigrun/models/gemma-4-26B-A4B-NVFP4","parent":null,"max_model_len":262144,"permission":[{"id":"modelperm-bf386394f13c2f47","object":"model_permission","created":1787747033,"allow_create_engine":false,"allow_sampling":true,"allow_logprobs":true,"allow_search_indices":false,"allow_view":true,"allow_fine_tuning":false,"organization":"*","group":null,"is_blocking":false}]}]}`

const fx8089Completion = `{"id":"chatcmpl-8ea43240aa17f9ad","object":"chat.completion","created":1787747042,"model":"gemma4-26b-a4b","choices":[{"index":0,"message":{"role":"assistant","content":"PONG","refusal":null,"annotations":null,"audio":null,"function_call":null,"reasoning":null},"logprobs":null,"finish_reason":"stop","stop_reason":106,"token_ids":null}],"service_tier":null,"system_fingerprint":null,"usage":{"prompt_tokens":21,"total_tokens":24,"completion_tokens":3,"prompt_tokens_details":null},"prompt_logprobs":null,"prompt_token_ids":null,"kv_transfer_params":null}`

// :8090 -- the pyros proxy. Advertises three entries, one of them twice, and
// serves none of them. This is the shape the whole package exists to name.
const fx8090Models = `{"object": "list", "data": [{"id": "local", "object": "model", "owned_by": "pyros"}, {"id": "llama4-maverick", "object": "model", "owned_by": "pyros"}, {"id": "llama4-maverick", "object": "model", "owned_by": "pyros"}]}`

const fx8090Completion502 = `<!DOCTYPE HTML>
<html lang="en">
    <head>
        <meta charset="utf-8">
        <title>Error response</title>
    </head>
    <body>
        <h1>Error response</h1>
        <p>Error code: 502</p>
        <p>Message: Backend unavailable.</p>
        <p>Error code explanation: 502 - Invalid responses from another server/proxy.</p>
    </body>
</html>
`

// :8788 -- the pyros control web UI. HTTP is listening and answering; it is not
// an inference endpoint, and /v1/models is a 404.
const fx8788Models404 = `Not found`

// Recorded `tailscale status --json`, reduced to the fields the sweep reads.
// Two peers are offline, one is this machine, and one -- rig-01 -- is the rig.
//
// THE ADDRESSES AND NAMES ARE SYNTHETIC, AND DELIBERATELY SO (FINISH.md P0-151).
// This fixture was recorded verbatim from a real tailnet, so it published four
// live CGNAT addresses, their Tailscale IPv6 counterparts under the
// fd7a:115c:a1e0::/48 ULA prefix, the tailnet's own DNS suffix, and the
// hostnames of a workstation, a phone, an MDM host and the rig -- a complete
// map of one person's private network, in a repository about to be published.
//
// Replaced with 100.64.0.1-.4, which are INSIDE the Tailscale CGNAT range and
// obviously synthetic because they are the first four addresses in it. Their
// IPv6 counterparts follow Tailscale's own scheme -- the fd7a:115c:a1e0::/48
// prefix plus the last four bytes of the v4 in hex -- for the same reason.
//
// NOT a documentation address (192.0.2.x), and that choice is load-bearing.
// This fixture stands in for TAILNET PEERS, and the product classifies by
// range: packages/network/src/sse-client.ts:136-140 permits plain http for
// localhost, 100.64.0.0/10 and RFC1918, and nothing else. A documentation
// address is in none of those classes, so substituting one turned a test named
// "still permits ... Tailscale ... hosts" into a test asserting the opposite.
// Same class as FINISH.md P3-234, where seeded conversation ids were minted in
// a form the product's own validator rejected and export looked dead for a
// wave: a fixture has to be minted in the class it is standing in for.
//
// .github/scripts/check-private-hosts.mjs is what stops the real ones coming
// back, and it permits exactly this synthetic block, so the next person is
// steered here rather than back to a documentation address.
const fxTailscaleStatus = `{
  "Version": "1.102.2-t6cac91817-g6ff0ddc72",
  "BackendState": "Running",
  "TailscaleIPs": ["100.64.0.2", "fd7a:115c:a1e0::6440:2"],
  "Self": {
    "HostName": "workstation",
    "DNSName": "workstation.tailnet-example.ts.net.",
    "TailscaleIPs": ["100.64.0.2", "fd7a:115c:a1e0::6440:2"],
    "Online": true,
    "OS": "windows"
  },
  "Peer": {
    "nodekey:aaa": {
      "HostName": "localhost",
      "DNSName": "handset.tailnet-example.ts.net.",
      "TailscaleIPs": ["100.64.0.3", "fd7a:115c:a1e0::6440:3"],
      "Online": false,
      "OS": "android"
    },
    "nodekey:bbb": {
      "HostName": "rig-01",
      "DNSName": "rig-01.tailnet-example.ts.net.",
      "TailscaleIPs": ["100.64.0.1", "fd7a:115c:a1e0::6440:1"],
      "Online": true,
      "OS": "linux"
    },
    "nodekey:ccc": {
      "HostName": "mdm-host",
      "DNSName": "mdm-host.tailnet-example.ts.net.",
      "TailscaleIPs": ["100.64.0.4", "fd7a:115c:a1e0::6440:4"],
      "Online": false,
      "OS": "linux"
    }
  }
}`
