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

export function replaceSelectedImage(markdown: string, source: string, destination: string): string {
  const literal = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const target = new RegExp(`(!\\[(?:\\\\.|[^\\]\\\\])*\\]\\()(${literal}|<${literal}>)(?=[\\t )])`, "g")
  if (Array.from(markdown.matchAll(target)).length !== 1) {
    throw new Error("无法唯一定位当前块中的图片链接，未替换文档")
  }
  return markdown.replace(target, (_, prefix, link) => (
    `${prefix}${link.startsWith("<") ? `<${destination}>` : destination}`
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
  const response = await fetch(url)
  if (!response.ok) throw new Error(`读取原图失败（HTTP ${response.status}）`)
  const original = await response.blob()
  const sourceName = url.pathname.split("/").pop() ?? ""
  const name = /\.(?:jpe?g|png|gif)$/i.test(sourceName)
    ? sourceName
    : `image${extensionByMime[original.type] ?? ""}`
  const input = new File([original], name, { type: original.type })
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
  const data = await siyuan.uploadAsset(form)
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
  if (response) {
    if (!response.ok) throw new Error(`读取原图失败（HTTP ${response.status}）`)
    return response.blob()
  }

  const result = await siyuan.forwardProxy(url.href, [], "", "GET", undefined, "text", "base64", 30_000)
  if (!result || result.status < 200 || result.status >= 300 || typeof result.status !== "number") {
    throw new Error(`思源代理读取原图失败${result?.status ? `（HTTP ${result.status}）` : ""}`)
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
  const mime = original.type.split(";")[0].trim().toLowerCase()
  const extension = Object.hasOwn(localImageExtensions, mime) ? localImageExtensions[mime] : undefined
  const suffix = extension ?? ((!mime || mime === "application/octet-stream")
    ? url.pathname.match(/\.(?:jpe?g|png|gif|webp|avif|bmp|ico|tiff?|apng)$/i)?.[0].toLowerCase()
    : undefined)
  if (!original.size || !suffix) throw new Error("图床未返回支持的图片文件")

  const unique = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const file = new File([original], `remote-image-${unique}${suffix}`, { type: original.type })
  const destination = await saveLocalAsset(siyuan, file)
  await replaceUnchangedBlock(siyuan, blockId, markdown, source, destination)
}
