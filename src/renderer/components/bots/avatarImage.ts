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

function loadImageFromFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('load failed'));
    };
    image.src = url;
  });
}

/** 读取并裁剪本地图片文件为 256×256 PNG data URL */
export async function readBotAvatarFile(file: File): Promise<ReadAvatarImageResult> {
  if (file.size > MAX_BOT_AVATAR_FILE_BYTES) {
    return { ok: false, reason: 'too-large' };
  }
  try {
    const image = await loadImageFromFile(file);
    const dataUrl = cropAvatarImageToDataUrl(image, image.naturalWidth, image.naturalHeight);
    return dataUrl ? { ok: true, dataUrl } : { ok: false, reason: 'unreadable' };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}
