// Pure-JS BERT WordPiece tokenizer.
//
// Originally mirrored the behavior of @huggingface/transformers' tokenizer for
// Xenova/all-MiniLM-L6-v2. Inputs that produce the same token IDs as
// transformers will also produce bit-identical embeddings from our
// downstream onnxruntime-node inference.
//
// Tokenizer config bundled at ./tokenizer_config.json shows:
//   do_lower_case: true, strip_accents: null (=> default true for lowercase),
//   tokenize_chinese_chars: true, model_max_length: 512,
//   [CLS]/[SEP]/[PAD]/[UNK]/[MASK] special tokens
// That 512 is the stock bert-base-uncased config nomic's tokenizer still
// ships (tokenizer_class: BertTokenizer) — a WordPiece vocab has no
// intrinsic length limit; 512 was only ever a convention matching original
// BERT's trained position range. It leaked in as MAX_LEN when the Nose was
// MiniLM (2026 v1), which really was capped at 512, and was never revisited
// when nomic-embed-text-v1.5 swapped in — nomic was specifically trained
// with extended position handling for up to 8192 tokens. Left at 512, this
// silently truncated (not erred) every embed past ~400-500 words: proven
// 2026-08-15 by two transcripts differing only in a fact placed after word
// 400 coming back bit-for-bit identical (cosine=1.000000). See
// test/tokenizer.test.js for the regression proof, both at this cap and
// verified empirically against the real bundled ONNX export.
//
// Vocab loaded from ./vocab.txt — one token per line, index = token ID.

const fs = require('fs');
const path = require('path');

const VOCAB_PATH = path.join(__dirname, 'vocab.txt');
const MAX_LEN = 8192;
const MAX_WORDPIECE_CHARS = 100;

let _vocab = null;
let _specialIds = null;

function _loadVocab() {
  if (_vocab) return _vocab;
  const text = fs.readFileSync(VOCAB_PATH, 'utf8');
  // Tolerate CRLF: split on \n then strip trailing \r. The bundled vocab.txt
  // has been observed CRLF-converted by git's autocrlf on a Windows
  // checkout; without this strip, every
  // token registers with a trailing \r and all lookups (including the special
  // [CLS]/[SEP]/[UNK]/[PAD] tokens) return undefined.
  const tokens = text.split('\n').map((t) => (t.endsWith('\r') ? t.slice(0, -1) : t));
  // Trailing newline => empty final element; drop it
  if (tokens[tokens.length - 1] === '') tokens.pop();
  const vocab = new Map();
  for (let i = 0; i < tokens.length; i++) {
    vocab.set(tokens[i], i);
  }
  // Validate BEFORE committing module state. Earlier this assigned _vocab
  // first, so a vocab missing special tokens would throw on first call but
  // leave a partially-populated _vocab cached; subsequent calls then bypassed
  // the throw and silently returned undefined IDs, eventually exploding in
  // embedText's BigInt() conversion. Compute -> validate -> commit.
  const specialIds = {
    cls: vocab.get('[CLS]'),
    sep: vocab.get('[SEP]'),
    pad: vocab.get('[PAD]'),
    unk: vocab.get('[UNK]'),
  };
  if (specialIds.cls === undefined || specialIds.sep === undefined ||
      specialIds.pad === undefined || specialIds.unk === undefined) {
    throw new Error('vocab.txt missing one of [CLS]/[SEP]/[PAD]/[UNK]');
  }
  _vocab = vocab;
  _specialIds = specialIds;
  return vocab;
}

// Strip Unicode accents via NFD decomposition + drop combining marks.
// Matches BERT's default behavior when do_lower_case=true and strip_accents=null.
function _stripAccents(s) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Whitespace + Unicode-category-aware punctuation splitting.
// BERT considers punctuation to be: ASCII !"#$%&'()*+,-./:;<=>?@[\]^_`{|}~
// AND any Unicode-category P*.
function _isPunctuation(cp) {
  // ASCII punctuation ranges (matches BERT impl)
  if ((cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64) ||
      (cp >= 91 && cp <= 96) || (cp >= 123 && cp <= 126)) return true;
  // Unicode categories P* — quick heuristic via String#match
  const ch = String.fromCodePoint(cp);
  return /\p{P}/u.test(ch);
}

function _isWhitespace(cp) {
  if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) return true;
  const ch = String.fromCodePoint(cp);
  return /\s/u.test(ch);
}

function _isControl(cp) {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false; // whitespace, not control
  if (cp < 0x20) return true;
  if (cp >= 0x7f && cp <= 0x9f) return true;
  return false;
}

// CJK ranges per BERT (tokenize Chinese chars as individual tokens)
function _isChineseChar(cp) {
  return (cp >= 0x4E00 && cp <= 0x9FFF) ||
         (cp >= 0x3400 && cp <= 0x4DBF) ||
         (cp >= 0x20000 && cp <= 0x2A6DF) ||
         (cp >= 0x2A700 && cp <= 0x2B73F) ||
         (cp >= 0x2B740 && cp <= 0x2B81F) ||
         (cp >= 0x2B820 && cp <= 0x2CEAF) ||
         (cp >= 0xF900 && cp <= 0xFAFF) ||
         (cp >= 0x2F800 && cp <= 0x2FA1F);
}

// BasicTokenizer.tokenize: clean + lowercase + split on punctuation + whitespace.
function _basicTokenize(text) {
  // 1. Clean: replace invalid + control chars with space; normalize whitespace
  let cleaned = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === 0 || cp === 0xfffd || _isControl(cp)) continue;
    if (_isWhitespace(cp)) {
      cleaned += ' ';
    } else {
      cleaned += ch;
    }
  }

  // 2. Add whitespace around CJK chars
  let cjkSpaced = '';
  for (const ch of cleaned) {
    const cp = ch.codePointAt(0);
    if (_isChineseChar(cp)) {
      cjkSpaced += ' ' + ch + ' ';
    } else {
      cjkSpaced += ch;
    }
  }

  // 3. Whitespace-split + lowercase + strip accents + split on punctuation
  const words = cjkSpaced.split(/\s+/).filter(Boolean);
  const out = [];
  for (let w of words) {
    w = w.toLowerCase();
    w = _stripAccents(w);
    // Split on punctuation: emit punctuation chars as their own tokens
    let buf = '';
    for (const ch of w) {
      const cp = ch.codePointAt(0);
      if (_isPunctuation(cp)) {
        if (buf) { out.push(buf); buf = ''; }
        out.push(ch);
      } else {
        buf += ch;
      }
    }
    if (buf) out.push(buf);
  }
  return out;
}

// WordpieceTokenizer.tokenize: greedy longest-match against vocab,
// prefix continuation pieces with '##'.
function _wordpieceTokenize(token, vocab, unkToken) {
  if (token.length > MAX_WORDPIECE_CHARS) return [unkToken];
  const chars = Array.from(token);
  const sub = [];
  let start = 0;
  while (start < chars.length) {
    let end = chars.length;
    let cur = null;
    while (start < end) {
      let piece = chars.slice(start, end).join('');
      if (start > 0) piece = '##' + piece;
      if (vocab.has(piece)) { cur = piece; break; }
      end -= 1;
    }
    if (cur === null) return [unkToken];
    sub.push(cur);
    start = end;
  }
  return sub;
}

// A long text is read in pieces, so that the work stops where the cut is: tokenizing all of a 16 MB text to keep its
// first 2,048 tokens took 21 s and 979 MB. A piece ends just BEFORE a character that ends a word anyway (a space,
// punctuation, a CJK character), so reading in pieces gives the same tokens. A run with none of those for a whole piece
// is one word far over MAX_WORDPIECE_CHARS, which is one [UNK] however long it is.
const PIECE = 4096;
// PIECE must stay above MAX_WORDPIECE_CHARS: an unbroken run that fills a piece is taken to be one [UNK], which is true only
// of a run too long to be a word (elifant#53: smaller pieces gave different tokens than reading the whole text).
if (!(PIECE > MAX_WORDPIECE_CHARS)) throw new Error(`tokenizer: PIECE (${PIECE}) must be above MAX_WORDPIECE_CHARS (${MAX_WORDPIECE_CHARS})`);
const BOUNDARY = /[\p{Zs}\p{Zl}\p{Zp}\t\n\r\p{P}$+<=>^`|~\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

function* _words(text) {
  const next = new RegExp(BOUNDARY.source, 'gu');
  let start = 0;
  while (start < text.length) {
    let end = text.length;
    if (end - start > PIECE) {
      end = start + PIECE;
      while (end > start && !BOUNDARY.test(text[end])) end--;
      if (end === start) {
        next.lastIndex = start + PIECE;
        const hit = next.exec(text);
        // text[start] may itself be the boundary this piece was cut before: keep it, then the unbroken run is one word.
        if (BOUNDARY.test(text[start])) { yield* _basicTokenize(text[start]); start += 1; continue; }
        yield 'x'.repeat(MAX_WORDPIECE_CHARS + 1);
        start = hit ? hit.index : text.length;
        continue;
      }
    }
    yield* _basicTokenize(text.slice(start, end));
    start = end;
  }
}

/**
 * Tokenize a string of text into BERT WordPiece tokens + IDs + attention mask.
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {number} [opts.maxLength=8192]  truncate to this length (never pads)
 * @returns {{tokens: string[], ids: number[], attentionMask: number[], truncated: boolean}}
 */
function tokenize(text, opts = {}) {
  const vocab = _loadVocab();
  const unkToken = '[UNK]';
  const maxLen = Math.min(opts.maxLength || MAX_LEN, MAX_LEN);

  // Two-stage: BasicTokenizer -> WordpieceTokenizer, stopping at the cut. Two slots are reserved for [CLS] and [SEP].
  const tokens = [];
  let truncated = false;
  read: for (const w of _words(String(text))) {
    for (const piece of _wordpieceTokenize(w, vocab, unkToken)) {
      if (tokens.length >= maxLen - 2) { truncated = true; break read; }
      tokens.push(piece);
    }
  }

  const finalTokens = ['[CLS]', ...tokens, '[SEP]'];

  // Convert to IDs
  const ids = finalTokens.map(t => vocab.has(t) ? vocab.get(t) : _specialIds.unk);
  const attentionMask = ids.map(() => 1);
  return { tokens: finalTokens, ids, attentionMask, truncated };
}

module.exports = { tokenize };
