import { Buffer } from "buffer"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { IConfig, IImgInfo, IPicGo } from "../types"
import { compressImageFile, compressUploadImages } from "./uploadCompression"

const { run } = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock("gifsicle-wasm-browser", () => ({ default: { run } }))

function context(output: IImgInfo[], changes?: Partial<NonNullable<IConfig["uploadCompression"]>>) {
  const config = { enabled: true, gif: "medium", ...changes }
  return { output, getConfig: () => config, log: { warn: vi.fn() } } as unknown as IPicGo
}

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

describe("上传前压缩", () => {
  it("关闭时不加载压缩器或替换数据", async () => {
    const original = Buffer.from("original gif")
    const image = { extname: ".gif", buffer: original }
    await compressUploadImages(context([image], { enabled: false }))
    expect(run).not.toHaveBeenCalled()
    expect(image.buffer).toBe(original)
  })

  it("较小的 GIF 结果会替换上传字节和缓存的 Base64，但保留文件名", async () => {
    vi.stubGlobal("Worker", function Worker() {})
    run.mockResolvedValue([{
      size: 3,
      arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
    }])
    const image = { fileName: "animation.GIF", base64Image: Buffer.from("original gif").toString("base64") }
    const ctx = context([image])
    await compressUploadImages(ctx)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: ["-O2 --lossy=60 input.gif -o /out/output.gif"],
    }))
    expect(ctx.output[0].buffer).toEqual(Buffer.from([1, 2, 3]))
    expect(image.base64Image).toBe("AQID")
    expect(image.fileName).toBe("animation.GIF")
  })

  it.each([
    [0.5, " --scale 0.5", "gif", 3],
    [0.5, " --scale 0.5", "larger gif output", 17],
    [1, "", "larger gif output", undefined],
    [1.5, " --scale 1.5", "larger gif output", 17],
    [0.1, " --scale 0.1", "gif", 3],
    [3, " --scale 3", "larger gif output", 17],
    [0.09, "", "larger gif output", undefined],
    [3.01, "", "larger gif output", undefined],
    [0, "", "larger gif output", undefined],
  ])("按 %sx 缩放 GIF，并保留显式缩放的结果", async (scale, option, contents, expectedSize) => {
    vi.stubGlobal("Worker", function Worker() {})
    run.mockResolvedValue([new Blob([contents], { type: "image/gif" })])
    const input = new File(["original gif"], "animation.gif", { type: "image/gif" })
    const output = await compressImageFile(input, { enabled: false, jpeg: "q80", png: "reencode", gif: "lossless", scale })
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: [`-O3${option} input.gif -o /out/output.gif`],
    }))
    expect(output?.size).toBe(expectedSize)
  })

  it.each([
    [".jpg", 0.5, "image/jpeg", 1920, 1080, 960, 540],
    [".png", 1.5, "image/png", 1080, 1920, 1620, 2880],
    [".jpg", 1, "image/jpeg", 320, 200, 320, 200],
    [".jpg", 0.1, "image/jpeg", 4000, 1, 400, 1],
  ])("%s 按 %sx 等比缩放", async (extname, scale, mime, width, height, expectedWidth, expectedHeight) => {
    const bitmap = { width, height, close: vi.fn() }
    const drawImage = vi.fn()
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage }),
      toBlob: (callback: BlobCallback) => callback(new Blob(["ok"], { type: mime })),
    }
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap))
    vi.stubGlobal("document", { createElement: () => canvas })
    await compressUploadImages(context([{ extname, buffer: Buffer.from("original image") }], {
      scale,
    }))
    expect([canvas.width, canvas.height]).toEqual([expectedWidth, expectedHeight])
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, expectedWidth, expectedHeight)
    expect(bitmap.close).toHaveBeenCalledOnce()
  })

  it("编码错误或结果不够小时仍使用原图", async () => {
    vi.stubGlobal("Worker", function Worker() {})
    run.mockRejectedValueOnce(new Error("encoder failed")).mockResolvedValueOnce([{ size: 999 }])
    const original = Buffer.from("original gif")
    const images = [{ extname: ".gif", buffer: original }, { extname: ".gif", buffer: original }]
    const ctx = context(images)
    await compressUploadImages(ctx)
    expect(ctx.log.warn).toHaveBeenCalledTimes(1)
    expect(images.every(image => image.buffer === original)).toBe(true)
  })
})
