// magpie-translate — 和 magpie 网关说话
//
// 网关是 OpenAI 兼容的：列模型、发 chat completions、解 SSE。
// 网关地址与 key 都能自动发现（参照 @magpie-community/page-chat 的实现）：
//   地址：options.gatewayUrl → env MAGPIE_ADDR → settings.json 里的端口 → 默认 127.0.0.1:3425
//   key：  options.gatewayKey → env MAGPIE_API_KEY/MAGPIE_GATEWAY_KEY → caller-keys.json（桌面版网关通常不需要 key）
// 候选地址用 /v1/models 探活，成功者缓存 60 秒。
//
// fetchImpl 参数仅供测试注入；运行时用全局 fetch（Bun 宿主与 Node 18+ 都有）。

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const DEFAULT_GATEWAY = "http://127.0.0.1:3425"

// ---------- 候选地址 ----------

function readPortFrom(file, out) {
  try {
    if (!existsSync(file)) return
    const j = JSON.parse(readFileSync(file, "utf8"))
    const p = Number(j && (j.port ?? j.gatewayPort ?? j.listen))
    if (Number.isFinite(p) && p > 0 && p < 65536) out.push("http://127.0.0.1:" + p)
  } catch {
    /* 文件不存在或不是 JSON：跳过 */
  }
}

export function gatewayCandidates(opts = {}) {
  const out = []
  const push = (u) => {
    if (!u) return
    const s = String(u).trim().replace(/\/+$/, "")
    if (!/^https?:\/\//.test(s) || out.indexOf(s) !== -1) return
    out.push(s)
  }
  // 显式指定了网关地址就只信它：不再探测 env / settings.json 的其他候选
  const explicit = String(opts.gatewayUrl || "").trim()
  if (explicit) {
    push(explicit)
    if (out.length) return out
  }
  push(opts.gatewayUrl)
  const addr = process.env.MAGPIE_ADDR
  if (addr && /^[\w.\-]+:\d+$/.test(addr)) push("http://" + addr)

  const cfgDirs = []
  if (process.env.MAGPIE_CONFIG_DIR) cfgDirs.push(process.env.MAGPIE_CONFIG_DIR)
  if (process.env.XDG_CONFIG_HOME) cfgDirs.push(join(process.env.XDG_CONFIG_HOME, "magpie"))
  cfgDirs.push(join(homedir(), ".config", "magpie"))
  for (const d of cfgDirs) readPortFrom(join(d, "settings.json"), out)

  // 便携版：插件装在 <magpie>/data/plugins/... 下，向上找 data/settings.json
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let i = 0; i < 10; i++) {
      const cand = join(dir, "data", "settings.json")
      if (existsSync(cand)) {
        readPortFrom(cand, out)
        break
      }
      const up = dirname(dir)
      if (up === dir) break
      dir = up
    }
  } catch {
    /* 定位不到就算了 */
  }
  push(DEFAULT_GATEWAY)
  return out
}

// ---------- key ----------

let keyCache
export function resolveKey(opts = {}) {
  const explicit = String(opts.gatewayKey || "").trim()
  if (explicit) return explicit
  if (keyCache !== undefined) return keyCache
  keyCache = process.env.MAGPIE_API_KEY || process.env.MAGPIE_GATEWAY_KEY || ""
  if (!keyCache) {
    try {
      const dir =
        process.env.XDG_CONFIG_HOME
          ? join(process.env.XDG_CONFIG_HOME, "magpie")
          : join(homedir(), ".config", "magpie")
      const file = join(dir, "caller-keys.json")
      if (existsSync(file)) {
        const list = JSON.parse(readFileSync(file, "utf8"))
        const arr = Array.isArray(list) ? list : []
        const hit = arr.find((k) => k && k.secret && k.name) || arr.find((k) => k && k.secret)
        if (hit && hit.secret) keyCache = String(hit.secret)
      }
    } catch {
      /* 没有这把 key 就算了 */
    }
  }
  return keyCache
}

// 测试用：清掉 key / 网关地址的进程内缓存
export function _resetCache() {
  keyCache = undefined
  picked = { at: 0, url: "" }
}

function headers(extra) {
  const h = Object.assign({ "content-type": "application/json" }, extra || {})
  const key = resolveKey({})
  if (key) h.authorization = "Bearer " + key
  return h
}

// ---------- 探活与请求 ----------

let picked = { at: 0, url: "" }

export async function resolveGateway(opts = {}) {
  if (picked.url && Date.now() - picked.at < 60e3) return picked.url
  const f = opts.fetchImpl || fetch
  for (const url of gatewayCandidates(opts)) {
    try {
      const res = await f(url + "/v1/models", {
        headers: headers(),
        signal: AbortSignal.timeout(2000),
      })
      if (res.ok) {
        picked = { at: Date.now(), url }
        return url
      }
    } catch {
      /* 换下一个 */
    }
  }
  return gatewayCandidates(opts)[0] || DEFAULT_GATEWAY
}

export function gatewayURL(opts = {}) {
  return picked.url || gatewayCandidates(opts)[0] || DEFAULT_GATEWAY
}

// 发一次 chat completions。stream=true 时返回原始 Response，由调用方读 SSE。
export async function chatCompletions(body, { signal, stream = true, fetchImpl } = {}, opts = {}) {
  const base = await resolveGateway(Object.assign({}, opts, { fetchImpl }))
  const f = fetchImpl || fetch
  return f(base + "/v1/chat/completions", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(Object.assign({}, body, { stream })),
    signal,
  })
}

// 解析 SSE：逐行 data:，yield 每个 JSON；[DONE] 与注释行跳过
export async function* sseChunks(res) {
  if (!res.body) return
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let i
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i).replace(/\r$/, "")
        buffer = buffer.slice(i + 1)
        if (!line || line.startsWith(":")) continue
        if (!line.startsWith("data:")) continue
        const data = line.slice(5).trim()
        if (!data || data === "[DONE]") continue
        try {
          yield JSON.parse(data)
        } catch {
          /* 半行，丢掉 */
        }
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* 已关闭 */
    }
  }
}

// ---------- 模型列表 ----------

export function normalizeModel(m) {
  const id = String((m && m.id) || "")
  if (!id) return null
  const input = (m && (m.modalities || {}).input) || (m && m.input_modalities) || []
  const efforts =
    (Array.isArray(m && m.reasoning_levels) && m.reasoning_levels.length && m.reasoning_levels) ||
    ((m && m.supported_reasoning_levels) || []).map((x) => x && x.effort).filter(Boolean)
  return {
    id,
    name: String((m && (m.display_name || m.magpie_label || m.name)) || id),
    images: Array.isArray(input) ? input.indexOf("image") !== -1 : false,
    reasoning: Boolean(m && m.reasoning) && efforts.length > 0,
    context: Number((m && (m.max_input_tokens || m.context_length || m.context_window)) || 0) || 0,
    output: Number((m && m.max_output_tokens) || 0) || 0,
  }
}

export async function listModels(opts = {}) {
  const base = await resolveGateway(opts)
  const f = opts.fetchImpl || fetch
  const res = await f(base + "/v1/models", { headers: headers() })
  if (!res.ok) throw new Error("magpie " + res.status + " · " + (await res.text()).slice(0, 200))
  const body = await res.json()
  const list = Array.isArray(body && body.data) ? body.data : Array.isArray(body) ? body : []
  return list.map(normalizeModel).filter(Boolean)
}
