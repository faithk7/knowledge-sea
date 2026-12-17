import type { ExportAdapter, ExportTargetCapabilities, ExportTargetDescriptor, ExportTargetId } from "./types";

export const EXPORT_TARGET_CAPABILITIES: Record<"wechat-mp" | "x-article" | "baidu-ku", ExportTargetCapabilities> = {
  "wechat-mp": {
    label: "微信公众号",
    description: "生成带内联样式的 HTML，可复制到微信公众号编辑器或下载存档。",
    modes: ["copy-html", "download-html"],
    supportsNotes: true,
    requiresBrowser: true,
    writesRemote: false,
    usesCredentials: false,
  },
  "x-article": {
    label: "X Articles",
    description: "生成适配 X Articles 编辑器的富文本 HTML 与栅格化图表 PNG，可一键复制标题/正文并逐张复制或下载图片。",
    modes: ["copy-html", "download-html"],
    supportsNotes: true,
    requiresBrowser: true,
    writesRemote: false,
    usesCredentials: false,
  },
  "baidu-ku": {
    label: "如流知识库 (Ku)",
    description: "通过 vendored Ku MDSL 脚本与 ku CLI 覆盖发布并回读验证。",
    modes: ["publish"],
    supportsNotes: true,
    requiresBrowser: false,
    writesRemote: true,
    usesCredentials: true,
  },
};

const adapters = new Map<ExportTargetId, ExportAdapter>();

export function registerExportAdapter(adapter: ExportAdapter): void {
  adapters.set(adapter.id, adapter);
}

export function getExportAdapter(id: ExportTargetId): ExportAdapter | undefined {
  return adapters.get(id);
}

export function listExportTargets(): ExportTargetDescriptor[] {
  return (Object.entries(EXPORT_TARGET_CAPABILITIES) as Array<[ExportTargetId, ExportTargetCapabilities]>).map(([id, capabilities]) => ({ id, ...capabilities }));
}

registerExportAdapter({
  id: "wechat-mp",
  capabilities: EXPORT_TARGET_CAPABILITIES["wechat-mp"],
  async export(document, options) {
    const { exportWeChatMp } = await import("./wechat-mp");
    const result = await exportWeChatMp(document, options ?? {});
    return { artifacts: result.artifacts, audit: result.audit };
  },
});

registerExportAdapter({
  id: "x-article",
  capabilities: EXPORT_TARGET_CAPABILITIES["x-article"],
  async export(document, options) {
    const { exportXArticle } = await import("./x-article");
    const result = await exportXArticle(document, options ?? {});
    return { artifacts: result.artifacts, audit: result.audit };
  },
});

registerExportAdapter({
  id: "baidu-ku",
  capabilities: EXPORT_TARGET_CAPABILITIES["baidu-ku"],
});
