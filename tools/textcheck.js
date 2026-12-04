// 文字檢查：網站收意見時、每晚檢查設定檔時，用的是同一套規則。
// 這個檔案 AI 不能改。
'use strict';

// 字元白名單：只允許中文、注音、英文字母、數字、一般空白和少數標點。
// 不在名單裡的一律擋（不可見字元、雙向覆寫、假冒英文的西里爾字母、組合符號、點字空白……）
const ALLOWED_CHARS = /^[\p{Script=Han}\p{Script=Bopomofo}A-Za-z0-9 ，。、！？：；「」『』（）—…～·・,.!?:;'"()+\-%/~]*$/u;
const DOTS = /[。．｡・·]/g;
const URLISH = /(:\/\/|https?|www|\.[a-z]{2,}|點\s*(com|net|org|tw|io|me|cc|xyz|app|gg|co)\b)/i;
const CODEISH = /[<>{}[\]`$\\|]/;
const CN_DIGITS = { '〇': '0', '零': '0', '一': '1', '二': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9' };
const CONTACT_WORDS = /(@|\b(line|ig|insta(gram)?|discord|telegram|tg|wechat|fb|facebook|youtube|yt|tiktok|twitch|dc)\b|賴|微信|臉書|抖音|私訊|加我)/i;

// 把輸入法常打出來的全形英數字、全形空白換成一般的，再檢查、再存。
// 中文標點（，。！？）保持原樣。
function tidy(v) {
  if (typeof v !== 'string') return v;
  return v.replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
          .replace(/[\u3000\u00A0]/g, ' ')
          .trim();
}

function makeChecker(blockedWords) {
  const BLOCKED = blockedWords.map(w => w.normalize('NFKC').toLowerCase());
  // 回傳問題描述；沒問題回傳 null
  return function checkText(v, max) {
    if (typeof v !== 'string' || !v.trim()) return '必須是非空白文字';
    if ([...v].length > max) return `超過 ${max} 字`;
    const n = v.normalize('NFKC');
    // 原文和正規化後的文字都要在白名單裡：① 𝐀 Ⅻ ㍿ 這類「看起來像一般字」的特殊字元，原文就擋掉
    if (!ALLOWED_CHARS.test(v) || !ALLOWED_CHARS.test(n)) {
      const bad = [...v, ...n].find(ch => !ALLOWED_CHARS.test(ch));
      return `含有不允許的字元 U+${bad.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
    }
    const dotted = n.replace(DOTS, '.');
    if (URLISH.test(dotted)) return '疑似含網址';
    if (CODEISH.test(n)) return '含有程式符號';
    // 數字之間夾任何符號或空白都不算隔開（0912/345/678、0912~345~678）；中文字和英文字母才算隔開
    const digits = [...n].map(ch => CN_DIGITS[ch] || ch).join('').replace(/[^\p{L}\p{N}]/gu, '');
    if (/\d{6,}/.test(digits)) return '疑似含電話或帳號（長串數字）';
    // 「l i n e」「I G」這種把字母拆開打的，先黏回去再比對
    const joined = n.replace(/\b([a-z])\s+(?=[a-z]\b)/gi, '$1');
    if ([n, joined, n.replace(/\s+/g, '')].some(x => CONTACT_WORDS.test(x))) return '疑似含聯絡方式';
    const flat = n.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
    for (const w of BLOCKED) if (flat.includes(w)) return `含有禁用詞「${w}」`;
    return null;
  };
}

module.exports = { makeChecker, tidy };
