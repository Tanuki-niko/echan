// Canonicalize only for Mandarin verification. Keep the original script in
// the bubble and let Vox pronounce the unexpanded text.
import { simplifyMandarin } from './vox.js';

const digits = '零一二三四五六七八九';
const digitString = (/** @type {string} */ value) =>
  Array.from(value, (d) => digits[Number(d)]).join('');

/** Use Mandarin's four-digit groups. Only the leading tens can omit 一.
 * @param {string} value @param {boolean} [leading] @returns {string} */
function integer(value, leading = true) {
  if (value.startsWith('0') || value.length > 12) return digitString(value);
  if (value.length > 4) {
    const size = value.length > 8 ? 8 : 4;
    const top = integer(value.slice(0, -size), leading) + (size === 8 ? '亿' : '万');
    const rest = value.slice(-size).replace(/^0+/, '');
    if (!rest) return top;
    return top + (rest.length < size ? '零' : '') + integer(rest, false);
  }
  let spoken = '',
    gap = false;
  for (const [i, d] of Array.from(value).entries()) {
    if (d === '0') {
      gap = true;
      continue;
    }
    if (gap) spoken += '零';
    gap = false;
    const power = value.length - i - 1;
    if (!(leading && !i && d === '1' && power === 1)) spoken += digits[Number(d)];
    if (power) spoken += ' 十百千'[power];
  }
  return spoken;
}

/** @param {string} value */
function number(value) {
  const [whole, part] = value.split('.');
  return integer(whole) + (part ? '点' + digitString(part) : '');
}

/** @param {string} text */
function normalize(text) {
  return (
    simplifyMandarin(text)
      .toLowerCase()
      .replaceAll('两', '二')
      .replaceAll('零下', '负')
      .replace(/百分之百(?![一二三四五六七八九十])/g, '百分之一百')
      .replace(/(?<=\d),(?=\d{3}\b)/g, '')
      .replace(/(?<!\w)[−-](?=\.?\d)/g, '负')
      .replace(/(?<![\d.])\.(?=\d)/g, '0.')
      .replace(/(\d+(?:\.\d+)?)\s*%/g, '百分之$1')
      .replace(/°\s*c\b/g, '摄氏度')
      .replace(/°\s*f\b/g, '华氏度')
      // Group long counts and their digit-by-digit readings identically.
      // Leading zeros remain significant for identifiers.
      .replace(/(?<![点零一二三四五六七八九])[零一二三四五六七八九]{5,}/g, (s) =>
        Array.from(s, (d) => digits.indexOf(d)).join('')
      )
      .replace(/(\d{4})(?=年)/g, digitString)
      .replace(/\d+(?:\.\d+)?/g, number)
      .replace(/([零一二三四五六七八九十百千万亿])\s*个(?=\s*小时)/g, '$1')
      .replace(
        /(摄氏|华氏)\s*(负?[零一二三四五六七八九十百千万亿]+(?:点[零一二三四五六七八九]+)?)\s*度/g,
        '$2$1度'
      )
      .replace(/tail[\s-]*scale/g, 'tailscale')
  );
}

const clean = (/** @type {string} */ s) => s.replace(/[^\p{Script=Han}a-z0-9]/gu, '');
const amount =
  /(?:负)?(?:百分之)?[零一二三四五六七八九十百千万亿]+(?:点[零一二三四五六七八九]+)?(?:摄氏度|华氏度|毫秒|秒|分钟|小时|[kmgt]b)?/g;
/** @param {string} text */
const figures = (text) => (text.replace(/\s/g, '').match(amount) ?? []).join('|');

/** @param {string} input @param {string} heard @param {number} minCoverage */
export function checkMandarin(input, heard, minCoverage) {
  // Check for digits after compatibility folding, before converting them to Han.
  input = input.normalize('NFKC');
  heard = heard.normalize('NFKC');
  const expected = normalize(input),
    actual = normalize(heard);
  const got = clean(actual);
  if (!got || got.length < clean(expected).length * minCoverage) return false;
  // Count an unambiguous Han quantity even without Arabic digits, but
  // do not treat a conversational filler like 一下 as a reported count.
  const quantity =
    /[零一二三四五六七八九十百千万亿]{2,}|[零一二三四五六七八九十百千万亿]\s*(?:个|项|条|次|笔|名|份|件|张|百分|秒|分钟|小时|摄氏度|华氏度)/;
  if (
    (/\d/.test(input + heard) || quantity.test(expected) || quantity.test(actual)) &&
    figures(expected) !== figures(actual)
  )
    return false;
  let offset = 0;
  for (const sentence of expected.split(/[。！？!?]|\.(?=\s|$)/u)) {
    const end = clean(sentence).match(/(?:\p{Script=Han}{1,2}|[a-z]+)$/u)?.[0];
    if (!end) continue;
    let pos = got.indexOf(end, offset);
    if (end.endsWith('了') || end.endsWith('啦')) {
      const alt = got.indexOf(end.slice(0, -1) + (end.endsWith('了') ? '啦' : '了'), offset);
      if (alt !== -1 && (pos === -1 || alt < pos)) pos = alt;
    }
    if (pos < 0) return false;
    offset = pos + end.length;
  }
  return true;
}
