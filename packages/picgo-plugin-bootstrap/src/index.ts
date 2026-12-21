// noinspection TypeScriptValidateJSTypes

/*
 *            GNU GENERAL PUBLIC LICENSE
 *               Version 3, 29 June 2007
 *
 *  Copyright (C) 2022-2024 Terwer, Inc. <https://terwer.space/>
 *  Everyone is permitted to copy and distribute verbatim copies
 *  of this license document, but changing it is not allowed.
 */

import { App, Dialog, IObject, Plugin, confirm } from "siyuan"
import { simpleLogger } from "zhi-lib-base"
import { ImageItem, SiyuanPicGo, type SiyuanPicgoPostApi } from "zhi-siyuan-picgo"
import { isDev, siyuanApiToken, siyuanApiUrl } from "./Constants"
import { ILogger } from "./appLogger"
import { showPage } from "./dialog"
import { PageRoute } from "./pageRoute"
import { initStatusBar, updateStatusBar } from "./statusBar"
import { initTopbar } from "./topbar"
import { destroyPluginShell, openPluginShell } from "./shell"
import { PasteEventAdapter, type PasteTakeoverConfig } from "./paste/PasteEventAdapter"
import { PasteUploadTransaction } from "./paste/PasteUploadTransaction"
import { icons } from "./utils/svg"
import { configureLogging } from "./logging"
import { EditorScopeTracker } from "./editorScope"
import type { EditorScope } from "./utils/pageUtil"
import { compressAndReplaceImage, localizeAndReplaceImage } from "./imageCompression"

// Configure the zhi loggers before the plugin and its bundled libraries log.
configureLogging()

export default class PicgoPlugin extends Plugin {
  private logger: ILogger
  public statusBarElement: any
  private readonly pasteEventAdapter: PasteEventAdapter
  private readonly editorScopeTracker = new EditorScopeTracker()
  private picgoPostApi?: SiyuanPicgoPostApi
  private siyuanApi?: any
  private pasteTakeoverSnapshot?: PasteTakeoverConfig

  constructor(options: { app: App; id?: string; name: string; displayName?: string; i18n: IObject }) {
    super({
      ...options,
      // 与 plugin.json 中的默认 displayName 保持一致；宿主传入时优先使用宿主值。
      displayName: options.displayName ?? "PicGo picbed",
      // 思源 i18n 文件均为字符串表，与 Plugin 基类声明对齐。
      i18n: options.i18n as unknown as Record<string, string>,
    })

    this.logger = simpleLogger("index", "picgo-plugin", isDev)
    this.pasteEventAdapter = new PasteEventAdapter()
  }

  onload() {
    initTopbar(this)
    initStatusBar(this)
    this.addCommand({
      langKey: "openPicgoDialogFallback",
      langText: "PicGo 旧版 Dialog 调试入口",
      hotkey: "",
      callback: () => this.openDialogFallback(PageRoute.Page_Home),
    })
  }

  openSetting() {
    openPluginShell(this, PageRoute.Page_Setting)
  }

  openDialogFallback(pageKey: PageRoute = PageRoute.Page_Home) {
    showPage(this, pageKey)
  }

  /**
   * 当前编辑器页签的上传范围（整篇文档或聚焦块）。
   */
  public getEditorScope(): EditorScope {
    return this.editorScopeTracker.getScope()
  }

  onLayoutReady() {
    // onEvent
    this.onEvent()
  }

  onunload() {
    // offEvent
    this.offEvent()
    destroyPluginShell()
  }

  // ================
  // private methods
  // ================

  private async onEvent() {
    await this.prewarmPicGoRuntimeForPaste()
    this.eventBus.on("paste", this.picturePasteEventListener)
    this.eventBus.on("open-menu-image", this.pictureBlockEventListener)
    this.eventBus.on("loaded-protyle-static", this.editorScopeTracker.handleProtyleEvent)
    this.eventBus.on("switch-protyle", this.editorScopeTracker.handleProtyleEvent)
  }

  private offEvent() {
    this.eventBus.off("paste", this.picturePasteEventListener)
    this.eventBus.off("open-menu-image", this.pictureBlockEventListener)
    this.eventBus.off("loaded-protyle-static", this.editorScopeTracker.handleProtyleEvent)
    this.eventBus.off("switch-protyle", this.editorScopeTracker.handleProtyleEvent)
  }

  /**
   * 添加图片粘贴事件
   */
  protected readonly picturePasteEventListener = async (e: CustomEvent) => {
    const picgoPostApi = this.picgoPostApi
    const siyuanApi = this.siyuanApi
    const pasteTakeoverSnapshot = this.pasteTakeoverSnapshot
    if (!picgoPostApi || !siyuanApi || !pasteTakeoverSnapshot) {
      return
    }
    const ctx = picgoPostApi.ctx()

    // PicGo 3.0: use the prewarmed facade snapshot only. Paste event
    // handling must remain synchronous until the takeover/default-prevention
    // decision has been made, so no legacy localStorage or async config reads
    // are allowed here.
    const takeover = this.pasteEventAdapter.tryTakeoverFromSnapshot(e, pasteTakeoverSnapshot)

    if (!takeover.taken || !takeover.snapshot) {
      if (takeover.reason === "multiple-files-unsupported") {
        await siyuanApi.pushErrMsg({
          msg: "仅支持一次性上传单张图片",
          timeout: 7000,
        })
      } else if (takeover.reason === "default-prevention-unavailable") {
        await siyuanApi.pushErrMsg({
          msg: "当前思源粘贴事件不支持默认行为阻断，已取消 PicGo 自动接管，避免双上传。",
          timeout: 7000,
        })
      } else {
      }
      return
    }

    const transaction = new PasteUploadTransaction({
      ctx,
      picgoPostApi,
      siyuanApi,
      logger: this.logger,
      notifyInfo: (msg) => this.noticeInfo(msg),
      notifySuccess: (msg) => this.noticeSuccess(siyuanApi, msg),
      notifyError: (msg) => this.noticeError(siyuanApi, msg),
    })

    await transaction.execute(takeover.snapshot)
  }

  /**
   * 块菜单事件
   */
  protected readonly pictureBlockEventListener = async (e: CustomEvent) => {
    // 获取菜单信息
    const detail = e.detail

    const pageId = detail?.protyle?.block.rootID
    if (!pageId) {
      this.logger.error("无法获取文档 ID")
      return
    }

    // 获取块菜单上下文
    const context: any = detail?.menu?.menus
    if (!context) {
      this.logger.error("获取图片菜单失败")
      return
    }

    const elem = detail.element as HTMLElement
    const img = elem instanceof HTMLImageElement ? elem : elem?.querySelector("img")
    const imageUrl = img?.getAttribute("src")
    if (!img || !imageUrl) return
    const alt = img.getAttribute("alt")

    // 使用 PicGo 插件上传
    context.push({
      iconHTML: `<span class="iconfont-icon">${icons.iconTopbar}</span>`,
      label: this.i18n.uploadToBed,
      click: async () => {
        const picgoPostApi = await this.getReadyPicGoPostApi()
        const siyuanApi = picgoPostApi.siyuanApi

        const nodeId = this.getDataNodeIdFromImgWithSrc(imageUrl)
        if (!nodeId) {
          this.noticeError(siyuanApi, "未找到图片块 ID，无法上传图片")
          return
        }

        const that = this
        if (/^(http|https):\/\//i.test(imageUrl)) {
          confirm("温馨提示", "已经是远程图片，是否仍然上传？", async (dialog: Dialog) => {
            await that.doSelectedPictureUpload(picgoPostApi, siyuanApi, pageId, nodeId, imageUrl, false, alt)
          })
        } else {
          await this.doSelectedPictureUpload(picgoPostApi, siyuanApi, pageId, nodeId, imageUrl, true, alt)
        }
      },
    })

    const blockId = img.closest("[data-node-id]")?.getAttribute("data-node-id")
    if (!blockId) return
    if (/^https?:\/\//i.test(imageUrl)) {
      context.push({
        iconHTML: `<span class="iconfont-icon">${icons.iconTopbar}</span>`,
        label: this.i18n.localizeAndReplaceImage ?? "保存为本地资源并替换",
        click: async () => {
          let siyuanApi = this.siyuanApi
          try {
            this.noticeInfo(this.i18n.localizeImageProgress ?? "正在保存图床图片...")
            siyuanApi = (await this.getReadyPicGoPostApi()).siyuanApi
            await localizeAndReplaceImage(siyuanApi, blockId, imageUrl)
            this.noticeSuccess(siyuanApi, this.i18n.localizeImageSuccess ?? "图片已保存为本地附件并替换")
          } catch (error) {
            const message = `${this.i18n.localizeImageError ?? "保存或替换图片失败"}：${String(error)}`
            if (siyuanApi) this.noticeError(siyuanApi, message)
            else this.noticeInfo(message)
          }
        },
      })
    }
    for (const [target, label] of [
      ["assets", this.i18n.compressAndReplaceLocal ?? "本地压缩并替换"],
      ["picgo", this.i18n.compressAndReplaceUpload ?? "压缩后上传并替换"],
    ] as const) {
      context.push({
        iconHTML: `<span class="iconfont-icon">${icons.iconTopbar}</span>`,
        label,
        click: async () => {
          try {
            this.noticeInfo(this.i18n.compressImageProgress ?? "正在压缩图片...")
            const api = await this.getReadyPicGoPostApi()
            const result = await compressAndReplaceImage(api, blockId, imageUrl, img.src, target)
            if (!result) {
              this.noticeSuccess(api.siyuanApi, this.i18n.compressImageUnchanged ?? "未生成更小的图片，已保留原图。请检查该格式的压缩设置。")
              return
            }
            const size = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`
            const status = result.compressedSize < result.originalSize
              ? this.i18n.compressImageSuccess ?? "图片已压缩并替换"
              : this.i18n.compressImageResized ?? "图片已缩放并替换"
            this.noticeSuccess(api.siyuanApi, `${status}：${size(result.originalSize)} → ${size(result.compressedSize)}`)
          } catch (error) {
            const message = `${this.i18n.compressImageError ?? "压缩或替换失败"}：${String(error)}`
            if (this.siyuanApi) {
              this.siyuanApi.pushErrMsg({ msg: message, timeout: 7000 })
            }
            this.noticeInfo(message)
          }
        },
      })
    }
  }
  // ===================================================================================================================

  private async prewarmPicGoRuntimeForPaste() {
    try {
      const picgoPostApi = await this.getReadyPicGoPostApi()
      this.picgoPostApi = picgoPostApi
      this.siyuanApi = picgoPostApi.siyuanApi
      this.pasteTakeoverSnapshot = picgoPostApi.getPasteTakeoverSnapshot()
    } catch (e) {
      this.picgoPostApi = undefined
      this.siyuanApi = undefined
      this.pasteTakeoverSnapshot = undefined
      this.logger.error("PicGo paste takeover snapshot unavailable; paste takeover disabled", e)
    }
  }

  private async getReadyPicGoPostApi(): Promise<SiyuanPicgoPostApi> {
    if (this.picgoPostApi) {
      return this.picgoPostApi
    }
    const siyuanConfig = {
      apiUrl: siyuanApiUrl,
      password: siyuanApiToken,
    }
    const picgoPostApi = await SiyuanPicGo.getInstance(siyuanConfig as any, isDev)
    this.picgoPostApi = picgoPostApi
    this.siyuanApi = picgoPostApi.siyuanApi
    this.pasteTakeoverSnapshot = picgoPostApi.getPasteTakeoverSnapshot()
    return picgoPostApi
  }

  private getDataNodeIdFromImgWithSrc(srcValue: string) {
    const imgElement = document.querySelector(`img[src="${srcValue}"]`)
    if (imgElement) {
      const parentDiv = imgElement.closest("div[data-node-id]")
      if (parentDiv) {
        const dataNodeId = parentDiv.getAttribute("data-node-id")
        return dataNodeId
      } else {
        throw new Error("Parent div element with data-node-id attribute not found.")
      }
    } else {
      throw new Error("Image element with specified src attribute not found.")
    }
  }

  private noticeInfo(msg: string) {
    updateStatusBar(this, msg)
  }

  private noticeSuccess(siyuanApi: any, msg: string) {
    siyuanApi.pushMsg({
      msg: msg,
      timeout: 3000,
    })
    updateStatusBar(this, msg)
  }

  private noticeError(siyuanApi: any, msg: string) {
    siyuanApi.pushErrMsg({
      msg: msg,
      timeout: 7000,
    })
    updateStatusBar(this, `图片上传出错，错误原因：${msg}`)
  }

  // ===================================================================================================================
  private async doSelectedPictureUpload(
    picgoPostApi: any,
    siyuanApi: any,
    pageId: string,
    blockId: string,
    imageUrl: string,
    isLocal: boolean,
    alt?: string,
    title?: string
  ) {
    try {
      this.noticeInfo("正在上传图片到 PicGo 图床...")

      // pageId: string
      // attrs: any
      // 每次都要最新
      picgoPostApi.ctx().reloadConfig()
      const attrs = await siyuanApi.getBlockAttrs(pageId)
      let url = imageUrl
      if (isLocal) {
        url = `${siyuanApiUrl}/${imageUrl}`
      }
      const imageItem = new ImageItem(imageUrl, url, isLocal, alt ?? "", title ?? "")
      imageItem.blockId = blockId
      // 直接替换
      await picgoPostApi.uploadSingleImageToBed(pageId, attrs, imageItem, true, false)
      this.noticeSuccess(siyuanApi, "🎉图片上传成功")
    } catch (e) {
      this.noticeError(siyuanApi, "😭图片上传失败，错误信息：" + e)
    }
  }
}
