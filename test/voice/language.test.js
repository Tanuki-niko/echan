import { test, expect, vi, afterEach } from 'vitest';
import { loadConfig } from '../../src/voice/config.js';
import { toSpeech } from '../../src/voice/speech.js';
import { approvalLine } from '../../src/daemon/approval.js';
import { heardMandarin, sayLine, speakJob } from '../../src/voice/say.js';
import { selectProgress } from '../../src/voice/hook.js';
import { bubbleLines } from '../../src/daemon/avatar.js';
import * as workers from '../../src/voice/english.js';

const cfg = (language = 'ja') =>
  loadConfig('stub', {
    read: () =>
      JSON.stringify({
        progress: true,
        tts: { language, model: 'irodori-tts-v5-pdd2', jev: false, gapMs: 0 },
      }),
  });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
test('only an explicit language selects a worker', () => {
  expect(loadConfig('stub', { read: () => '{}' }).language).toBe('ja');
  expect(cfg('invalid').language).toBe('ja');
  expect(cfg('zh').language).toBe('zh');
  expect(cfg('en').language).toBe('en');
  expect(toSpeech('Only English.', cfg('ja'))).toEqual([]);
  expect(toSpeech('Only English.', cfg('zh'))).toEqual(['Only English.']);
  expect(toSpeech('完成。Next step.', cfg('en')).join(' ')).toContain('Next step.');
});
test.each(['**password:**', '**API_KEY：**', '<b>token</b>＝', '[pin：](docs)', '`password＝`'])(
  'Mandarin retains Traditional text and redacts %s',
  async (label) => {
    const text = '軟體更新完成了。Look! ' + label + ' testvalue';
    const config = cfg('zh');
    const picked = selectProgress(
      { harness: 'dsh', event: 'post_tool', raw: { last_assistant_message: text } },
      config,
      { isPlaying: () => false, readState: () => ({}) }
    );
    expect(picked.ok).toBe(true);
    if (!picked.ok) return;
    const parts = vi.fn();
    const bubble = await bubbleLines(picked.redacted.repeat(6), config, {
      harness: 'codex',
      parts,
      log: vi.fn(),
    });
    expect(parts).not.toHaveBeenCalled();
    const script = sayLine('[whisper] ' + text, config);
    expect(script).toMatchObject({ ok: true, tag: '[囁き]' });
    for (const output of [picked.requests, picked.redacted, bubble, script]) {
      expect(JSON.stringify(output)).toContain('軟體');
      expect(JSON.stringify(output)).not.toContain('testvalue');
    }
    expect(toSpeech('你回來啦。'.repeat(50), config).every((line) => line.length <= 60)).toBe(true);
    expect(
      toSpeech('軟體更新完成了。', { ...config, maxChars: 5 }).join('').length
    ).toBeLessThanOrEqual(5);
  }
);
test.each(['en', 'zh'])(
  'does not switch away from %s on mixed text, uses the selected ASR language',
  async (lang) => {
    const text = '軟體更新完成了。Hello!';
    const synth = vi
      .spyOn(workers, 'englishTake')
      .mockResolvedValue({ rate: 48000, pcm: Buffer.alloc(48000 * 8) });
    const fetch = vi.fn(async () =>
      Response.json({ text: lang === 'zh' ? '软体更新完成了。Hello!' : text })
    );
    vi.stubGlobal('fetch', fetch);
    const onLine = vi.fn();
    await speakJob({ requests: [text], reply: text, tags: ['[囁き]'], harness: 'say' }, cfg(lang), {
      play: vi.fn(),
      onLine,
      isAlive: () => true,
      log: vi.fn(),
    });
    expect(synth).toHaveBeenCalledOnce();
    expect(synth.mock.calls[0][0]).toMatchObject({ language: lang });
    expect(synth.mock.calls[0][1]).toBe(text);
    expect(synth.mock.calls[0][2]).toBe(true);
    expect(onLine).toHaveBeenCalledWith('[囁き]' + text);
    expect(/** @type {any} */ (fetch.mock.calls)[0][1].body.get('language')).toBe(lang);
  }
);
test('Mandarin checks tolerate script variants but catch missing lines', () => {
  expect(heardMandarin('回來了。熱茶！', '回来了 热茶', 0.65)).toBe(true);
  expect(heardMandarin('回來了。熱茶！', '回来了', 0.5)).toBe(false);
  expect(heardMandarin('熱茶。熱茶！', '热茶', 0.5)).toBe(false);
  expect(heardMandarin('剛泡了兩杯熱茶。', '热茶', 0.65)).toBe(false);
  expect(heardMandarin('晚安。', '', 0.65)).toBe(false);
});
test.each(['Bash', 'Write', 'Read', 'WebFetch', 'private'])(
  'approval for %s only speaks a category',
  (tool_name) => {
    const raw = { tool_name, tool_input: 'private' };
    for (const harness of ['codex', 'claude']) {
      const en = approvalLine(raw, harness, 'en');
      const zh = approvalLine(raw, harness, 'zh');
      expect(en).toContain('permission');
      expect(zh).toContain(harness === 'codex' ? '確認' : '允許');
      expect(en + zh).not.toContain('private');
    }
  }
);
test('Mandarin ASR can hear sentence-final 了 as 啦 but must retain the ending', () => {
  expect(heardMandarin('好好休息了。', '好好休息啦！', 0.65)).toBe(true);
  expect(heardMandarin('好好休息了。', '好好休息！', 0.65)).toBe(false);
  expect(heardMandarin('好了嗎？', '好啦嗎', 0.65)).toBe(false);
});
test.each([
  '「API_KEY」：「sample hiddenword」',
  '『pin』＝『sample hiddenword』',
  '“password”：“sample hiddenword”',
  '‘token’：‘sample hiddenword’',
  '**「API_KEY」：** <code>sample hiddenword</code>',
])('masks quoted assignments for Mandarin %s', async (assignment) => {
  const text = '測試。' + assignment + '。晚安。';
  const config = cfg('zh');
  const picked = selectProgress(
    { harness: 'dsh', event: 'post_tool', raw: { last_assistant_message: text } },
    config,
    { isPlaying: () => false, readState: () => ({}) }
  );
  expect(picked.ok).toBe(true);
  if (!picked.ok) return;
  const lines = await bubbleLines(text, config, { harness: 'codex', log: vi.fn() });
  for (const output of [
    picked.requests,
    picked.redacted,
    lines,
    toSpeech(text, config),
    sayLine(text, config),
  ]) {
    expect(JSON.stringify(output)).toContain('晚安');
    expect(JSON.stringify(output)).not.toMatch(/sample|hiddenword/);
  }
});
test('manual direct speech retains button labels and skips stage directions', () => {
  expect(sayLine('請點選[設定]，然後按[確定]。', cfg('zh'))).toMatchObject({
    requests: ['請點選設定，然後按確定。'],
  });
  expect(
    sayLine('[whisper] Press [Enter] to continue. [soft inhale] Done.', cfg('en'))
  ).toMatchObject({ requests: ['Press Enter to continue. Done.'] });
});
test('Mandarin keeps spaces between English sentences in mixed text', () => {
  const text = '更新成功。Go now. Try later.';
  expect(toSpeech(text, cfg('zh'))).toEqual([text]);
  expect(sayLine(text, cfg('zh'))).toMatchObject({ requests: [text] });
});
