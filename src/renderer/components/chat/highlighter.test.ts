import { describe, expect, it } from 'vitest';
import { CharLru, languageFromPath, resolveLanguage } from './highlighter';

describe('CharLru', () => {
  it('按 key 总字符数淘汰最久没用的，命中会刷新', () => {
    const lru = new CharLru<number>(6);
    lru.set('aa', 1);
    lru.set('bb', 2);
    lru.set('cc', 3);
    expect(lru.get('aa')).toBe(1); // aa 变成最新
    lru.set('dd', 4); // 超额 → 淘汰 bb
    expect(lru.get('bb')).toBeUndefined();
    expect([lru.get('aa'), lru.get('cc'), lru.get('dd')]).toEqual([1, 3, 4]);
  });

  it('重复 set 不重复计数，超过上限的单项不缓存', () => {
    const lru = new CharLru<number>(4);
    lru.set('ab', 1);
    lru.set('ab', 2);
    lru.set('cd', 3);
    expect([lru.get('ab'), lru.get('cd')]).toEqual([2, 3]);
    lru.set('toolong', 4);
    expect(lru.get('toolong')).toBeUndefined();
    expect(lru.get('ab')).toBe(2);
  });
});

describe('languageFromPath', () => {
  it('按扩展名与路径分隔符识别常见语言', () => {
    expect(languageFromPath('src/main/process.ts')).toBe('typescript');
    expect(languageFromPath(String.raw`D:\project\fynvra\App.tsx`)).toBe('tsx');
    expect(languageFromPath('scripts/build.mts')).toBe('typescript');
    expect(languageFromPath('styles/app.css')).toBe('css');
    expect(languageFromPath('README.MD')).toBe('markdown');
    expect(languageFromPath('native/helper.hpp')).toBe('cpp');
    expect(languageFromPath('config/settings.yml')).toBe('yaml');
  });

  it('识别特殊文件名并在未知或无扩展名时返回 null', () => {
    expect(languageFromPath('docker/Dockerfile')).toBe('dockerfile');
    expect(languageFromPath('Dockerfile.prod')).toBe('dockerfile');
    expect(languageFromPath('/home/user/.zshrc')).toBe('bash');
    expect(languageFromPath('.eslintrc.json')).toBe('json');
    expect(languageFromPath('.gitignore')).toBeNull();
    expect(languageFromPath('Makefile')).toBeNull();
    expect(languageFromPath('')).toBeNull();
  });

  it('支持 .env 环境变量文件、env 别名及备份后缀回退识别', () => {
    expect(resolveLanguage('env')).toBe('dotenv');
    expect(resolveLanguage('dotenv')).toBe('dotenv');
    expect(languageFromPath('.env')).toBe('dotenv');
    expect(languageFromPath('.env.local')).toBe('dotenv');
    expect(languageFromPath('.env.example')).toBe('dotenv');
    expect(languageFromPath('cloud.env')).toBe('dotenv');
    expect(languageFromPath('config/business.env.local')).toBe('dotenv');
    expect(languageFromPath('cloud.env.bak-20261214')).toBe('dotenv');
    expect(languageFromPath('cloud.local.yaml.bak-20261214')).toBe('yaml');
    expect(languageFromPath('Dockerfile.prod.example')).toBe('dockerfile');
    expect(languageFromPath('.gitignore.bak')).toBeNull();
  });
});
