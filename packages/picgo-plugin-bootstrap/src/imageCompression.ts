import { compressImageFile, PicgoTypeEnum, type IConfig, type SiyuanPicgoPostApi } from "zhi-siyuan-picgo"

const extensionByMime: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
}

const localImageExtensions: Record<string, string> = {
  ...extensionByMime,
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/x-ms-bmp": ".bmp",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "image/tiff": ".tiff",
  "image/apng": ".png",
}

function normalizeMime(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase()
}

function formatMarkdownDestination(destination: string, originallyWrapped = false): string {
  if (/[<>\r\n]/.test(destination)) {
    throw new Error("图片地址包含无法写入 Markdown 链接的字符，未替换文档")
  }
  return originallyWrapped || /[\s()]/.test(destination) ? `<${destination}>` : destination
}

export function replaceSelectedImage(markdown: string, source: string, destination: string): string {
  const literal = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const target = new RegExp(`(!\\[(?:\\\\.|[^\\]\\\\])*\\]\\()(${literal}|<${literal}>)(?=[\\t )])`, "g")
  if (Array.from(markdown.matchAll(target)).length !== 1) {
    throw new Error("无法唯一定位当前块中的图片链接，未替换文档")
  }
  return markdown.replace(target, (_, prefix, link) => (
    `${prefix}${formatMarkdownDestination(destination, link.startsWith("<"))}`
  ))
}

export async function compressAndReplaceImage(
  api: SiyuanPicgoPostApi,
  blockId: string,
  source: string,
  resolvedSource: string,
  target: "assets" | "picgo"
): Promise<{ originalSize: number; compressedSize: number } | undefined> {
  const ctx = api.ctx()
  await ctx.reloadConfigAsync()
  if (target === "picgo") {
    const route = api.getConfigFacade().getSnapshot().externalPicgo
    if (!route.useBundledPicgo || route.picgoType !== PicgoTypeEnum.Bundled) {
      throw new Error("压缩后上传并替换仅支持内置 PicGo；仍可选择本地压缩并替换")
    }
  }

  const siyuan = api.siyuanApi
  const originalMarkdown = (await siyuan.getBlockByID(blockId))?.markdown ?? ""
  replaceSelectedImage(originalMarkdown, source, source)

  const url = new URL(resolvedSource)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("不支持此图片地址")
  }
  const original = await downloadRemoteImage(siyuan, url)
  if (!original.size) throw new Error("图床未返回图片数据")
  const sourceName = url.pathname.split("/").pop() ?? ""
  const mime = normalizeMime(original.type)
  const extension = extensionByMime[mime]
  const hasSupportedName = /\.(?:jpe?g|png|gif)$/i.test(sourceName)
  if (!hasSupportedName && !extension) {
    throw new Error(`不支持的图片类型${mime ? `（${mime}）` : ""}，无法确定压缩文件的扩展名`)
  }
  const name = hasSupportedName ? sourceName : `image${extension}`
  const input = new File([original], name, { type: mime })
  const compressed = await compressImageFile(input, ctx.getConfig<IConfig["uploadCompression"]>("uploadCompression"))
  if (!compressed) return

  // 使用新文件名，避免覆盖原附件或图床上的原图。
  const unique = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const file = new File([compressed], `compressed-${unique}${name.match(/\.[^.]+$/)?.[0] ?? ""}`, { type: compressed.type })
  let destination: string
  if (target === "assets") {
    destination = await saveLocalAsset(siyuan, file)
  } else {
    const result = await ctx.upload([file], { skipCompression: true })
    if (result instanceof Error) throw result
    destination = result?.[0]?.imgUrl ?? ""
    if (!/^https?:\/\//i.test(destination)) throw new Error("PicGo 未返回有效图床链接")
  }

  await replaceUnchangedBlock(siyuan, blockId, originalMarkdown, source, destination)
  return { originalSize: original.size, compressedSize: compressed.size }
}

type SiyuanApi = SiyuanPicgoPostApi["siyuanApi"]

async function saveLocalAsset(siyuan: SiyuanApi, file: File): Promise<string> {
  const form = new FormData()
  form.append("assetsDirPath", "/assets/")
  form.append("file[]", file)
  const data = (await siyuan.uploadAsset(form)) as unknown as { succMap?: Record<string, string> } | null
  const destination = String(Object.values(data?.succMap ?? {})[0] ?? "")
  if (!destination.startsWith("assets/")) throw new Error("思源未返回新附件路径")
  return destination
}

async function replaceUnchangedBlock(siyuan: SiyuanApi, blockId: string, originalMarkdown: string, source: string, destination: string) {
  const latestMarkdown = (await siyuan.getBlockByID(blockId))?.markdown ?? ""
  if (latestMarkdown !== originalMarkdown) throw new Error("图片块在处理期间发生变化，未替换文档")
  const updated = await siyuan.updateBlock(blockId, replaceSelectedImage(latestMarkdown, source, destination), "markdown")
  if (updated == null) throw new Error("思源未确认图片块更新")
}

async function downloadRemoteImage(siyuan: SiyuanApi, url: URL): Promise<Blob> {
  const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout?.(30_000) }).catch(() => undefined)
  if (response?.ok) {
    return response.blob()
  }
  const fetchStatus = response?.status

  const result = await siyuan.forwardProxy(url.href, [], "", "GET", undefined, "text", "base64", 30_000)
  const proxyStatus = typeof result?.status === "number" ? result.status : undefined
  if (!result || proxyStatus === undefined || proxyStatus < 200 || proxyStatus >= 300) {
    const status = proxyStatus || fetchStatus
    throw new Error(`思源代理读取原图失败${status ? `（HTTP ${status}）` : ""}`)
  }
  if (result.bodyEncoding !== "base64" || typeof result.body !== "string") {
    throw new Error("思源代理未返回图片数据")
  }
  return new Blob([Uint8Array.from(atob(result.body), char => char.charCodeAt(0))], { type: result.contentType })
}

export async function localizeAndReplaceImage(siyuan: SiyuanApi, blockId: string, source: string): Promise<void> {
  if (!/^https?:\/\//i.test(source)) throw new Error("仅支持 HTTP(S) 图床图片")
  const url = new URL(source)
  if (url.username || url.password) throw new Error("不支持在地址中携带账号密码")

  const markdown = (await siyuan.getBlockByID(blockId))?.markdown ?? ""
  replaceSelectedImage(markdown, source, source)

  const original = await downloadRemoteImage(siyuan, url)
  const mime = normalizeMime(original.type)
  const extension = Object.prototype.hasOwnProperty.call(localImageExtensions, mime) ? localImageExtensions[mime] : undefined
  const suffix = extension ?? ((!mime || mime === "application/octet-stream")
    ? url.pathname.match(/\.(?:jpe?g|png|gif|webp|avif|bmp|ico|tiff?|apng)$/i)?.[0].toLowerCase()
    : undefined)
  if (!original.size || !suffix) throw new Error("图床未返回支持的图片文件")

  const unique = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const file = new File([original], `remote-image-${unique}${suffix}`, { type: original.type })
  const destination = await saveLocalAsset(siyuan, file)
  await replaceUnchangedBlock(siyuan, blockId, markdown, source, destination)
}
