import { defaultBotAvatar } from '@fynvra/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  BOT_AVATAR_IMAGE_SIZE,
  cropAvatarImageToDataUrl,
  MAX_BOT_AVATAR_FILE_BYTES,
  readBotAvatarFile,
} from './avatarImage';
import { BOT_AVATAR_IMAGES, BotAvatar } from './BotAvatar';

describe('BotAvatar', () => {
  it('按 kind 渲染预设或上传图片，未存 avatar 时使用 defaultBotAvatar', () => {
    const fallbackHtml = renderToStaticMarkup(
      <BotAvatar bot={{ id: 'assistant' }} className="size-8" />
    );
    const expectedDefault = defaultBotAvatar({ id: 'assistant' });
    expect(fallbackHtml).toContain(`background-color:${expectedDefault.color}`);
    expect(fallbackHtml).toContain(BOT_AVATAR_IMAGES.assistant);

    const dataUrl = 'data:image/png;base64,UPLOADED';
    const imageHtml = renderToStaticMarkup(
      <BotAvatar avatar={{ kind: 'image', dataUrl, color: '#26262E' }} className="size-14" />
    );
    expect(imageHtml).toContain('background-color:#26262E');
    expect(imageHtml).toContain(dataUrl);
  });
});

describe('avatarImage', () => {
  it('文件超过 5 MB 时直接返回 too-large', async () => {
    const file = { size: MAX_BOT_AVATAR_FILE_BYTES + 1 } as File;
    await expect(readBotAvatarFile(file)).resolves.toEqual({ ok: false, reason: 'too-large' });
  });

  it('按居中正方形裁剪并缩放到 256×256 PNG', () => {
    const clearRect = vi.fn();
    const drawImage = vi.fn();
    const toDataURL = vi.fn(() => 'data:image/png;base64,CROPPED');
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ clearRect, drawImage }),
      toDataURL,
    } as unknown as HTMLCanvasElement;
    const source = {} as CanvasImageSource;

    const result = cropAvatarImageToDataUrl(source, 800, 400, () => canvas);
    expect(result).toBe('data:image/png;base64,CROPPED');
    expect(canvas.width).toBe(BOT_AVATAR_IMAGE_SIZE);
    expect(canvas.height).toBe(BOT_AVATAR_IMAGE_SIZE);
    expect(drawImage).toHaveBeenCalledWith(source, 200, 0, 400, 400, 0, 0, 256, 256);
    expect(toDataURL).toHaveBeenCalledWith('image/png');
  });

  it('使用 createImageBitmap 解码并裁剪上传图片，结束后释放 bitmap', async () => {
    const close = vi.fn();
    const bitmap = { width: 400, height: 200, close };
    const createImageBitmap = vi.fn(async () => bitmap);
    const clearRect = vi.fn();
    const drawImage = vi.fn();
    const toDataURL = vi.fn(() => 'data:image/png;base64,CROPPED');
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ clearRect, drawImage }),
      toDataURL,
    } as unknown as HTMLCanvasElement;
    const createElement = vi.fn(() => canvas);

    vi.stubGlobal('createImageBitmap', createImageBitmap);
    vi.stubGlobal('document', { createElement });

    try {
      const file = new File(['mock'], 'avatar.png', { type: 'image/png' });
      await expect(readBotAvatarFile(file)).resolves.toEqual({
        ok: true,
        dataUrl: 'data:image/png;base64,CROPPED',
      });
      expect(createImageBitmap).toHaveBeenCalledWith(file);
      expect(createElement).toHaveBeenCalledWith('canvas');
      expect(drawImage).toHaveBeenCalledWith(bitmap, 100, 0, 200, 200, 0, 0, 256, 256);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
