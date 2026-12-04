import { describe, expect, it } from 'vitest'
import { detectLocale } from './i18n'

describe('detectLocale', () => {
  it('ignores the C locale and falls back to the system language', () => {
    expect(detectLocale({ LANG: 'C.UTF-8' }, () => 'zh-Hans')).toBe('zh-CN')
    expect(detectLocale({ LANG: 'C.UTF-8' }, () => 'en-US')).toBe('en')
    expect(detectLocale({ LC_ALL: 'POSIX' }, () => '')).toBe('zh-CN')
  })

  it('prefers an explicit setting over the system language', () => {
    expect(detectLocale({ FLUXAGENT_LANG: 'en', LANG: 'zh_CN.UTF-8' }, () => 'zh-Hans')).toBe('en')
    expect(detectLocale({ LANG: 'en_US.UTF-8' }, () => 'zh-Hans')).toBe('en')
  })
})
