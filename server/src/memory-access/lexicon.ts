import { STOP_BIGRAMS } from '../application/memory-recall.js';

// Small lexical helpers shared by the correction detector and the shadow policy. No model call is
// involved anywhere here: the request chain must not grow by a model round trip.

const WORD = /[a-z0-9_-]+|[\p{Script=Han}]+/gu;

/** Distinctive terms of a text: two-character Han fragments outside the recall stop list, plus Latin and digit words. */
export function termsOf(text: string): string[] {
  const keys = new Set<string>();
  for (const match of text.normalize('NFKC').toLowerCase().matchAll(WORD)) {
    const word = match[0];
    if (/^[a-z0-9_-]/.test(word)) {
      if (word.length >= 2) keys.add(word.slice(0, 24));
    } else {
      for (let index = 1; index < word.length; index += 1) {
        const bigram = word.slice(index - 1, index + 1);
        if (!STOP_BIGRAMS.has(bigram)) keys.add(bigram);
      }
    }
  }
  return [...keys];
}

/** Terms of `text` that also occur in `other`, by substring match on normalized text. */
export function sharedTerms(text: string, other: string) {
  const haystack = other.normalize('NFKC').toLowerCase();
  return termsOf(text).filter((term) => haystack.includes(term));
}

const CORRECTION_CUES = new RegExp([
  '不对', '不是这样', '不是这个意思', '我说的是', '我说过', '我早说过', '谁让你', '你忘了', '忘了[吗啊么]', '我是说',
  '我习惯', '我的习惯', '我不喜欢', '我不想要', '别再', '不要再', '按我的', '记住', '以后.{0,8}(?:要|别|不要|不要)',
  '\\bremind\\b', '\\bremember (?:that|to)\\b', '\\bi (?:already|told|said|prefer|meant|hate)\\b', "\\bi (?:don't|do not|didn't|did not)\\b",
  '\\bstop (?:doing|using|adding)\\b', "\\b(?:don't|do not|didn't|did not)\\b", "\\bthat'?s not what i\\b", '\\bnot what i\\b', '\\bwrong\\b',
].join('|'), 'iu');

/** Whether a user message reads as a correction of the previous answer. Deliberately conservative wording. */
export function readsAsCorrection(text: string) {
  return text.normalize('NFKC').length <= 2000 && CORRECTION_CUES.test(text.normalize('NFKC'));
}
