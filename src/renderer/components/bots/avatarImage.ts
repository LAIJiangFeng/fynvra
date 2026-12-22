import { isBotAvatarDataUrl } from '@fynvra/core';

/** 上传头像文件的大小上限：5 MB */
export const MAX_BOT_AVATAR_FILE_BYTES = 5 * 1024 * 1024;
/** 上传头像经本地 canvas 裁剪缩放后的边长 */
export const BOT_AVATAR_IMAGE_SIZE = 256;

export type ReadAvatarImageResult =
  | { ok: true; dataUrl: string }
  | { ok: false; reason: 'too-large' | 'unreadable' };

/** 按居中正方形裁剪并缩放到 256×256 PNG data URL */
export function cropAvatarImageToDataUrl(
  source: CanvasImageSource,
  width: number,
  height: number,
  createCanvas: () => HTMLCanvasElement = () => document.createElement('canvas')
): string | null {
  if (width <= 0 || height <= 0) return null;
  const side = Math.min(width, height);
  const sx = Math.floor((width - side) / 2);
  const sy = Math.floor((height - side) / 2);
  const canvas = createCanvas();
  canvas.width = BOT_AVATAR_IMAGE_SIZE;
  canvas.height = BOT_AVATAR_IMAGE_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, BOT_AVATAR_IMAGE_SIZE, BOT_AVATAR_IMAGE_SIZE);
  ctx.drawImage(source, sx, sy, side, side, 0, 0, BOT_AVATAR_IMAGE_SIZE, BOT_AVATAR_IMAGE_SIZE);
  const dataUrl = canvas.toDataURL('image/png');
  return isBotAvatarDataUrl(dataUrl) ? dataUrl : null;
}

/** 读取并裁剪本地图片文件为 256×256 PNG data URL */
export async function readBotAvatarFile(file: File): Promise<ReadAvatarImageResult> {
  if (file.size > MAX_BOT_AVATAR_FILE_BYTES) {
    return { ok: false, reason: 'too-large' };
  }
  try {
    // CSP 的 img-src 不放行 blob:，所以不能用 createObjectURL
    const bitmap = await createImageBitmap(file);
    try {
      const dataUrl = cropAvatarImageToDataUrl(bitmap, bitmap.width, bitmap.height);
      return dataUrl ? { ok: true, dataUrl } : { ok: false, reason: 'unreadable' };
    } finally {
      bitmap.close();
    }
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}
