// magpie-translate — 在 magpie 窗口里加一个「翻译」页 + 思维链英译中 + agent 翻译工具。
//
// 一个包，三件事：
//   1. 宿主加载本模块时起一个本地伴侣服务（src/server.mjs），托管真正的翻译页；
//      magpie 侧栏的「翻译」页只是带路页（page/boot.js），把自己导航过去。
//   2. 注册包装供应商 zh/<裸名>：请求回环 magpie 网关走原模型，响应流上的英文
//      思维链被实时翻译成中文（src/stream.mjs）。不改任何提示词。
//   3. 提供 MCP 工具 magpie-translate_translate：所有接入的 agent 都能翻译文本/图片。
//
// 模型来源完全由 options.models 驱动（完整模型 id 列表，如 ["google/gemini-3-pro"]）：
//   - config/provider.models 据此声明 zh 模型；
//   - translate.middleware.js 据此把原模型自动改写到 zh/*（autoRoute）。
//   列表为空时一切安静：不声明模型、中间件不改动任何请求。

import { readFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { startServer } from "./src/server.mjs"
import { resolveGateway, gatewayURL, resolveKey, chatCompletions, listModels } from "./src/gateway.mjs"
import { rewriteResponse } from "./src/stream.mjs"
import { translationSystemPrompt } from "./src/translate.mjs"

const PROVIDER_ID = "zh"
const SENTINEL_KEY = "magpie-translate"
const LOOP_METADATA = { magpie_translate: "loop" }
const LOOP_USER = "magpie-translate-loop"

// 工具用零依赖的普通对象形态：magpie 的 args 支持 JSON Schema 对象，
// 宿主自己按 schema 校验参数。
// 注意：不要 import("@opencode-ai/plugin") —— 文件夹安装没有 node_modules 时，
// Bun 会尝试在线自动安装依赖，把插件加载卡到 20 秒超时（沙箱实测踩过）。
const defineTool = (def) => def

function normalizeOptions(options) {
  const o = options && typeof options === "object" ? options : {}
  const str = (v, dflt) => (typeof v === "string" && v.trim() ? v.trim() : dflt)
  const models = Array.isArray(o.models)
    ? o.models.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
    : []
  const port = Number(o.port)
  return {
    models,
    gatewayUrl: str(o.gatewayUrl, ""),
    gatewayKey: str(o.gatewayKey, ""),
    engine: o.engine === "openai" ? "openai" : "google",
    openaiModel: str(o.openaiModel, ""),
    targetLang: str(o.targetLang, "zh-CN"),
    pageModel: str(o.pageModel, ""),
    toolModel: str(o.toolModel, ""),
    port: Number.isFinite(port) && port > 0 ? port : 3481,
    debug: o.debug === true,
  }
}

// 完整 id → 裸名（第一个 "/" 之后）；裸名重复时后者覆盖（README 有说明）
function buildBareMap(models) {
  const bareToFull = {}
  for (let i = 0; i < models.length; i++) {
    const full = models[i]
    const slash = full.indexOf("/")
    const bare = slash === -1 ? full : full.slice(slash + 1)
    if (bare) bareToFull[bare] = full
  }
  return bareToFull
}

// ---------- 伴侣服务（只起一次，不挡宿主加载的致命错误） ----------

let started = null
const _servers = [] // 测试清理用
function ensureServer(o) {
  if (!started) {
    started = startServer({ options: o })
      .then((info) => {
        if (info.listening) {
          console.log("[magpie-translate] 翻译页就绪: http://127.0.0.1:" + info.port)
          _servers.push(info)
        } else if (info.already) console.log("[magpie-translate] 翻译页已在运行: http://127.0.0.1:" + info.port)
        else console.error("[magpie-translate] 翻译服务未能启动（3481-3484 都被占用？）")
        return info
      })
      .catch((err) => {
        console.error("[magpie-translate] 翻译服务启动失败:", (err && err.message) || err)
        return null
      })
  }
  return started
}

// 测试用：关掉本进程内起的所有服务
export function _closeAllServers() {
  for (const s of _servers) {
    try {
      s.close()
    } catch {
      /* 已关闭 */
    }
  }
  _servers.length = 0
}

// ---------- 包装供应商的 fetch：回环网关 + 流式翻译 ----------

// 回环保险：正常情况下中间件靠回环标记放行回环请求；万一网关在中间件看到之前
// 就剥掉了标记，同一请求会被无限改写回 zh/*。这里记录最近发出的回环指纹，
// 相同指纹短时间再次进入包装层就判定为回环，报错止损（把死循环变成一次失败）。
const loopGuard = new Map() // fingerprint -> expiry ms
const LOOP_TTL = 12000

function fingerprint(req) {
  try {
    return createHash("sha1").update(JSON.stringify([req.model, req.messages, req.tools])).digest("hex")
  } catch {
    return ""
  }
}

function wrappingFetch(o, bareToFull) {
  // 注意：这里必须用 globalThis.fetch——函数名若叫 fetch 会遮蔽全局，
  // 回环调用变成自递归（测试里被回环保险当场抓住）。
  return async function (input, init) {
    let req
    try {
      const raw = typeof (init && init.body) === "string" ? init.body : new TextDecoder().decode(init.body)
      req = JSON.parse(raw)
    } catch {
      return globalThis.fetch(input, init) // 不是 JSON：原样放行
    }
    // 模型兜底映射：magpie 发来的是模型键（裸名），映射回完整 id。
    // 正常情况下模型上已声明 id=完整 id，这里只是保险。
    if (typeof req.model === "string" && req.model.indexOf("/") === -1 && bareToFull[req.model]) {
      req.model = bareToFull[req.model]
    }

    const marked = !!(req.metadata && req.metadata.magpie_translate === LOOP_METADATA.magpie_translate)
    const fp = fingerprint(req)
    const now = Date.now()
    if (loopGuard.size > 256) {
      for (const [k, exp] of loopGuard) if (exp < now) loopGuard.delete(k)
    }
    if (marked || (fp && (loopGuard.get(fp) || 0) > now)) {
      throw new Error(
        "magpie-translate: 回环保护触发——网关似乎剥掉了回环标记，同一请求被再次改写为 zh/*。" +
          "请把该模型从 options.models 移除，或直接选用 zh/<model>。",
      )
    }
    if (fp) loopGuard.set(fp, now + LOOP_TTL)

    // 回环标记：translate.middleware.js 看到就放行，防止 autoRoute 无限改写
    req.metadata = Object.assign({}, req.metadata, LOOP_METADATA)
    if (!req.user) req.user = LOOP_USER

    const upstream = await globalThis.fetch(input, Object.assign({}, init, { body: JSON.stringify(req) }))
    return rewriteResponse(upstream, {
      engine: o.engine,
      targetLang: o.targetLang,
      openaiModel: o.openaiModel,
      gateway: { chatCompletions: (body, call) => chatCompletions(body, call || {}, o) },
    })
  }
}

// ---------- 插件 ----------

export default {
  id: "magpie-translate",
  server: async (input, options) => {
    const o = normalizeOptions(options)
    await ensureServer(o)
    const bareToFull = buildBareMap(o.models)

    const modelEntries = () => {
      const out = {}
      for (const bare of Object.keys(bareToFull)) {
        out[bare] = { name: bare + "（中译）", id: bareToFull[bare] }
      }
      return out
    }

    return {
      config: async (cfg) => {
        if (o.models.length === 0) return
        cfg.provider ??= {}
        cfg.provider[PROVIDER_ID] ??= {
          name: "翻译包装",
          npm: "@ai-sdk/openai-compatible",
          api: gatewayURL(o) + "/v1",
          models: {},
        }
        // models 每次按当前 options 重建，改 options 立即生效
        cfg.provider[PROVIDER_ID].models = modelEntries()
      },

      auth: {
        provider: PROVIDER_ID,
        methods: [
          {
            type: "api",
            label: "启用翻译包装（无需真实密钥，输入任意字符如 ok 即可）",
            async authorize() {
              // 哨兵登录：本供应商是回环包装，不需要真实凭据；
              // magpie 的 api 方式强制非空 Key（CLI 与输入框都会校验），故由 authorize 固定返回哨兵
              return { type: "success", key: SENTINEL_KEY }
            },
          },
        ],
        async loader(getAuth) {
          const auth = await getAuth()
          if (!auth) return {}
          const base = await resolveGateway(o)
          return {
            baseURL: base + "/v1",
            apiKey: resolveKey(o),
            fetch: wrappingFetch(o, bareToFull),
          }
        },
      },

      provider: {
        id: PROVIDER_ID,
        async models(provider, { auth } = {}) {
          const out = modelEntries()
          for (const bare of Object.keys(out)) {
            const base = provider && provider.models ? provider.models[bare] : null
            out[bare] = Object.assign(
              { name: bare + "（中译）" },
              base || {},
              { id: bareToFull[bare] },
            )
            if (!out[bare].limit) out[bare].limit = { context: 200000, output: 32000 }
          }
          if (!auth) return out // 未登录不跑网络
          // 用网关的真实模型信息补齐上下文/视觉/推理标记
          try {
            const list = await listModels(o)
            for (const bare of Object.keys(out)) {
              const real = list.find((m) => m.id === bareToFull[bare])
              if (!real) continue
              if (real.context) out[bare].limit = { context: real.context, output: real.output || 32000 }
              if (real.images) out[bare].modalities = { input: ["text", "image"] }
              if (real.reasoning) out[bare].reasoning = true
            }
          } catch {
            /* 网关暂时连不上：保留声明值 */
          }
          return out
        },
      },

      tool: {
        translate: defineTool({
          description:
            "翻译文本或图片中的文字（默认译成简体中文）。text 与 imagePath 至少提供一个；" +
            "图片路径需为本机可读文件。长文本可能超出工具 55 秒上限，请分段翻译。",
          // 完整 JSON Schema：显式 required 控制可选性（属性表形态会被宿主全标成必填）
          args: {
            type: "object",
            properties: {
              text: { type: "string", description: "要翻译的文本" },
              imagePath: { type: "string", description: "图片文件的绝对路径，翻译图中文字" },
              targetLang: { type: "string", description: "目标语言代码：zh-CN（默认）/ zh-TW / en / ja / ko …" },
              model: {
                type: "string",
                description:
                  "指定用于翻译的模型 id（如 volcengine/glm-5.3-flash）。不填则依次用 options.toolModel → 自动挑选（图片优先视觉模型）。",
              },
            },
            required: [],
          },
          async execute(args) {
            const a = args || {}
            const text = typeof a.text === "string" ? a.text : ""
            const imagePath = typeof a.imagePath === "string" ? a.imagePath.trim() : ""
            const targetLang = typeof a.targetLang === "string" && a.targetLang ? a.targetLang : o.targetLang
            if (!text.trim() && !imagePath) return "错误：text 与 imagePath 至少提供一个。"

            const messages = [{ role: "system", content: translationSystemPrompt(targetLang) }]
            if (imagePath) {
              const dataUrl = await readImageAsDataUrl(imagePath)
              messages.push({
                role: "user",
                content: [
                  { type: "text", text: "翻译这段内容。" },
                  { type: "image_url", image_url: { url: dataUrl } },
                ],
              })
              if (text.trim()) messages[messages.length - 1].content[0].text = text
            } else {
              messages.push({ role: "user", content: text })
            }

            // 模型：调用方指定 > options.toolModel > （图片时）第一个视觉模型 > 第一个模型
            let model = typeof a.model === "string" ? a.model.trim() : ""
            if (!model) model = o.toolModel
            if (!model) {
              const list = await listModels(o)
              const vision = imagePath ? list.find((m) => m.images) : null
              model = (vision || list[0] || {}).id
            }
            if (!model) return "错误：网关没有可用模型，请检查 magpie 网关是否在运行。"

            const res = await chatCompletions({ model, messages }, { stream: false }, o)
            if (!res.ok) {
              const t = await res.text().catch(() => "")
              return "错误：网关返回 " + res.status + " " + t.slice(0, 300)
            }
            const data = await res.json()
            const out = data && data.choices && data.choices[0] && data.choices[0].message
              ? data.choices[0].message.content
              : null
            if (typeof out !== "string" || !out.trim()) return "错误：上游没有返回译文。"
            return out
          },
        }),
      },
    }
  },
}

const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
}

async function readImageAsDataUrl(path) {
  const ext = (path.match(/\.[a-z0-9]+$/i) || [""])[0].toLowerCase()
  const mime = MIME[ext] || "image/png"
  const buf = await readFile(path)
  if (buf.length > 20 * 1024 * 1024) throw new Error("图片超过 20MB")
  return "data:" + mime + ";base64," + buf.toString("base64")
}
