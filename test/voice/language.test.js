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
      .mockResolvedValue({ rate: 48000, pcm: Buffer.alloc(48000 * 8, 5) });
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
test.each([
  [
    '現在氣溫是 5.4°C，濕度是 53%，今晚降雨機率是 0%。',
    '现在气温是五点四摄氏度，湿度是百分之五十三，今晚降雨几率是百分之零。',
  ],
  ['我已經跑完 45 個測試。', '我已经跑完四十五个测试。'],
  ['這次有四十五個測試。', '这次有四十五个测试。'],
  ['總共有 10,000 個測試。', '总共有一万个测试。'],
  ['總共有 12,345,678 筆資料。', '总共有一千二百三十四万五千六百七十八笔资料。'],
  ['總共有 100,010,005 筆資料。', '总共有一亿零一万零五笔资料。'],
  ['目前的編號為 12345。', '目前的编号为一二三四五。'],
  ['請記住編號 0012345。', '请记住编号零零一二三四五。'],
  ['現在氣溫是 5.4°C。', '現在氣溫是攝氏五點四度。'],
  ['今天降到 -2°C。', '今天降到零下二攝氏度。'],
  ['今天降到 -2°C。', '今天降到攝氏零下兩度。'],
  ['現在是 50°F。', '現在是華氏五十度。'],
  ['我先檢查一下這個檔案。', '我先检查下这个档案。'],
  ['平均需要 250 毫秒。', '平均需要兩百五十毫秒。'],
  ['還有 ２ 個測試。', '还有两个测试。'],
  ['現在還有 2 個測試。', '现在还有两个测试。'],
  ['剩餘 2 分鐘。', '剩余两分钟。'],
  ['還需要 2 小時。', '还需要两个小时。'],
  ['通過了 ４５ 個測試。', '通过了四十五个测试。'],
  ['還有 32 GB。', '还有三十二 GB。'],
  ['已經通過 100% 的測試。', '已经通过百分之百的测试。'],
  ['不需要再安裝 Tailscale。', '不需要再安装 Tail Scale。'],
  ['降到 -1.5°C。', '降到负一点五摄氏度。'],
])('checks spoken Mandarin numbers in %s', (text, heard) => {
  expect(heardMandarin(text, heard, 0.65)).toBe(true);
  expect(heardMandarin(heard, text, 0.65)).toBe(true);
});
test.each([
  ['濕度是 53%。', '濕度是百分之三十五。'],
  ['今天通過了四十五個測試。', '今天通过了十五个测试。'],
  ['剩餘兩分鐘。', '剩余三分钟。'],
  ['這次是一萬個測試。', '这次是十万个测试。'],
  ['剩餘 10,000 個測試。', '剩余一千个测试。'],
  ['這次的編號是 01234。', '这次的编号是一二三四。'],
  ['今天降到 -2°C。', '今天降到攝氏兩度。'],
  ['現在氣溫是 5.4°C。', '現在氣溫是華氏五點四度。'],
  ['今天通過了 ４５ 個測試。', '今天通过了十五个测试。'],
  ['通過了四十五個測試。', '通过了 １５ 个测试。'],
  ['完成了 ５０％ 的更新。', '完成了百分之五的更新。'],
  ['剩餘 2 分鐘。', '剩余两秒钟。'],
  ['今天通過了 45 個測試。', '今天通過了十五個測試。'],
  ['請安裝 Tailscale。', '請安裝 Tail。'],
  ['溫度是 5.4°C。', '溫度是五點四。'],
  ['溫度是 5.4°C。', '溫度是五點四華氏度。'],
  ['已經通過 10% 的測試。', '已經通過 10 的測試。'],
  ['已經通過全部的測試。', '已經通過全部的。'],
])('rejects an incomplete Mandarin reading of %s', (text, heard) =>
  expect(heardMandarin(text, heard, 0.65)).toBe(false)
);
test('Mandarin progress skips transcription and recovers from silent audio without sending it to the player', async () => {
  const voice = cfg('zh');
  const text = '我先檢查一下設定。';
  const asr = vi.fn();
  vi.stubGlobal('fetch', asr);
  const pcm = Buffer.alloc(48000 * 4, 5);
  const synth = vi
    .spyOn(workers, 'englishTake')
    .mockResolvedValueOnce({ pcm: Buffer.alloc(48000 * 40), rate: 48000 })
    .mockResolvedValue({ pcm, rate: 48000 });
  const play = vi.fn(),
    onLine = vi.fn();
  await speakJob({ requests: [text], harness: 'codex', progress: true }, voice, {
    play,
    onLine,
    log: vi.fn(),
    isAlive: () => true,
  });
  expect(asr).not.toHaveBeenCalled();
  expect(synth).toHaveBeenCalledTimes(2);
  expect(synth.mock.calls[0][5]).toBe(true);
  expect(onLine).toHaveBeenCalledWith(text);
  expect(play).toHaveBeenCalledOnce();
});
test('rejects repeated silent Mandarin takes even with verification disabled', async () => {
  const asr = vi.fn();
  vi.stubGlobal('fetch', asr);
  vi.spyOn(workers, 'englishTake').mockResolvedValue({
    pcm: Buffer.alloc(48000 * 2, 0),
    rate: 48000,
  });
  const play = vi.fn();
  const result = await speakJob(
    { requests: ['測試。'], harness: 'codex' },
    { ...cfg('zh'), verifyTakes: false },
    { play, log: vi.fn(), isAlive: () => true }
  );
  expect(result).toBe(false);
  expect(play).not.toHaveBeenCalled();
  expect(asr).not.toHaveBeenCalled();
});
test('automatic Mandarin final starts with the first complete sentence and verifies each take', async () => {
  const parts = ['我先檢查一下設定。', '接著會重新跑一次測試。'];
  const synth = vi
    .spyOn(workers, 'englishTake')
    .mockResolvedValue({ pcm: Buffer.alloc(48000 * 6, 7), rate: 48000 });
  const heard = [...parts];
  const asr = vi.fn(async () => Response.json({ text: heard.shift() }));
  vi.stubGlobal('fetch', asr);
  const onLine = vi.fn();
  await speakJob({ requests: [parts.join('')], harness: 'codex' }, cfg('zh'), {
    play: vi.fn(),
    onLine,
    log: vi.fn(),
    isAlive: () => true,
  });
  expect(synth.mock.calls.map((c) => c[1])).toEqual(parts);
  expect(onLine.mock.calls.flat()).toEqual(parts);
  expect(asr).toHaveBeenCalledTimes(2);
});
