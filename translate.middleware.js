// magpie-translate — magpie 网关中间件：autoRoute
//
// 作用：把 options.models 里列出的模型自动改写到包装供应商 zh/<裸名> 上，
// 让已有 agent 不改任何配置就能用上思维链英译中。真正做翻译的是包装供应商
// （index.mjs 的 loader.fetch）：它回环 magpie 网关请求原模型，在响应流上翻译。
//
// 防再入：包装供应商发回网关的回环请求带着标记（metadata.magpie_translate === "loop"
// 或 user === "magpie-translate-loop"），本中间件看到标记就放行，否则会无限循环。
//
// 运行环境是 moejs（网关内置 JS 引擎）：只有标准 JS，语法刻意保守
// （无可选链 / 空值合并 / 展开运算符 / 后行断言）。

const LOOP_METADATA_KEY = "magpie_translate"
const LOOP_METADATA_VALUE = "loop"
const LOOP_USER = "magpie-translate-loop"

function isLoopback(body) {
  const md = body.metadata
  if (md && typeof md === "object" && md[LOOP_METADATA_KEY] === LOOP_METADATA_VALUE) return true
  if (body.user === LOOP_USER) return true
  return false
}

// models 列表里存的是完整模型 id（如 "google/gemini-3-pro"）。
// 命中时改写为 "zh/<裸名>"（裸名 = 第一个 "/" 之后的部分）。
export function onRequest(body, ctx) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body
  const options = ctx && typeof ctx === "object" ? ctx.options : null
  const models = options && Array.isArray(options.models) ? options.models : []
  if (models.length === 0) return body

  const model = typeof body.model === "string" ? body.model : ""
  if (!model) return body
  if (model === "zh" || model.indexOf("zh/") === 0) return body // 已是包装模型
  if (isLoopback(body)) return body // 包装供应商的回环请求
  if (models.indexOf(model) === -1) return body

  const slash = model.indexOf("/")
  const bare = slash === -1 ? model : model.slice(slash + 1)
  if (!bare) return body
  body.model = "zh/" + bare
  if (options && options.debug === true) {
    console.log("[magpie-translate] autoRoute: " + model + " -> " + body.model)
  }
  return body
}
