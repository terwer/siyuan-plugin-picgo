import { Buffer } from "buffer"
import type { IConfig, IPicGo } from "../types"

const jpegQuality = { q90: 0.9, q80: 0.8, q70: 0.7 } as const
const gifOptions = { lossless: "-O3", low: "-O2 --lossy=30", medium: "-O2 --lossy=60", high: "-O2 --lossy=120" } as const

export async function compressUploadImages(ctx: IPicGo): Promise<void> {
  const config = ctx.getConfig<IConfig["uploadCompression"]>("uploadCompression")
  if (config?.enabled !== true) return

  for (const image of ctx.output) {
    try {
      const original = image.buffer ?? (image.base64Image ? Buffer.from(image.base64Image, "base64") : undefined)
      if (!original?.length) continue
      const compressed = await compressImage(original, image.extname || getExtension(image.fileName), config)
      if (!compressed) continue
      const buffer = Buffer.from(await compressed.arrayBuffer())
      image.buffer = buffer
      if (image.base64Image !== undefined) image.base64Image = buffer.toString("base64")
    } catch (error) {
      ctx.log.warn(`图片压缩失败，继续上传原图 (${image.fileName ?? image.extname}): ${String(error)}`)
    }
  }
}

function getExtension(name?: string): string {
  return name?.match(/\.[^.]+$/)?.[0] ?? ""
}

export async function compressImageFile(file: File, config?: IConfig["uploadCompression"]): Promise<File | undefined> {
  const result = await compressImage(Buffer.from(await file.arrayBuffer()), getExtension(file.name), config)
  return result && new File([result], file.name, { type: result.type })
}

async function compressImage(original: Buffer, extension: string, config?: IConfig["uploadCompression"]) {
  const ext = extension.toLowerCase()
  const jpeg = config?.jpeg ?? "q80"
  const gif = config?.gif ?? "lossless"
  const png = config?.png ?? "reencode"
  const configuredScale = config?.scale
  const scale = typeof configuredScale === "number" && configuredScale >= 0.1 && configuredScale <= 3 ? configuredScale : 1
  let compressed: Blob | undefined
  if (ext === ".gif" && gif !== "off" && Object.prototype.hasOwnProperty.call(gifOptions, gif)) {
    if (typeof Worker === "function" && typeof URL.createObjectURL === "function") {
      const resize = scale !== 1 ? ` --scale ${scale}` : ""
      compressed = await compressGif(Uint8Array.from(original).buffer, `${gifOptions[gif]}${resize}`)
    }
  } else {
    const isJpeg = (ext === ".jpg" || ext === ".jpeg") && jpeg !== "off" && Object.prototype.hasOwnProperty.call(jpegQuality, jpeg)
    const isPng = ext === ".png" && png === "reencode" && !isAnimatedPng(original)
    if (!isJpeg && !isPng) return
    const mime = isJpeg ? "image/jpeg" : "image/png"
    compressed = await compressCanvas(new Blob([Uint8Array.from(original)], { type: mime }), scale, isJpeg ? jpegQuality[jpeg] : undefined)
    if (compressed?.type !== mime) return
  }
  if (compressed?.size && (scale !== 1 || compressed.size < original.length)) return compressed
}

function isAnimatedPng(bytes: Buffer): boolean {
  // APNG 的 acTL 必须在首个 IDAT 前；Canvas 重编码会丢失动画。
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const type = bytes.toString("ascii", offset + 4, offset + 8)
    if (type === "acTL") return true
    if (type === "IDAT") return false
    offset += bytes.readUInt32BE(offset) + 12
  }
  return false
}

async function compressCanvas(input: Blob, scale: number, quality?: number): Promise<Blob | undefined> {
  if (typeof document === "undefined" || typeof createImageBitmap !== "function") return
  const bitmap = await createImageBitmap(input)
  try {
    const canvas = document.createElement("canvas")
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext("2d")
    if (!context) return
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return await new Promise(resolve => canvas.toBlob(blob => resolve(blob ?? undefined), input.type, quality))
  } finally {
    bitmap.close()
  }
}

async function compressGif(input: ArrayBuffer, options: string): Promise<Blob | undefined> {
  const { default: gifsicle } = await import("gifsicle-wasm-browser")
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const files = await Promise.race([
      gifsicle.run({
        input: [{ file: input, name: "input.gif" }],
        command: [`${options} input.gif -o /out/output.gif`],
      }),
      // 库未能启动 Worker 时可能不返回结果，避免阻塞此次上传。
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("GIF 压缩超时")), 30_000) }),
    ])
    return files?.[0]
  } finally {
    clearTimeout(timer)
  }
}
