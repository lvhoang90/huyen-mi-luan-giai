// Làm rối mã JavaScript đã build (dist/assets) để khó đọc và khó sao chép. Chỉ là rào cản, không phải bảo mật:
// bí mật thật (lời nhắc, khóa API, luật giải) luôn nằm ở máy chủ. Tắt bằng OBFUSCATE=off.
import fs from 'node:fs';
import path from 'node:path';
import JavaScriptObfuscator from 'javascript-obfuscator';

if (process.env.OBFUSCATE === 'off') { console.log('obfuscate: bỏ qua (OBFUSCATE=off)'); process.exit(0); }
const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'dist', 'assets');
const OPTS = {
  compact: true, simplify: true, sourceMap: false,
  identifierNamesGenerator: 'hexadecimal', renameGlobals: false, renameProperties: false, // giữ tên thuộc tính: dữ liệu và API dùng chúng
  stringArray: true, stringArrayEncoding: ['base64'], stringArrayThreshold: 0.75, rotateStringArray: true, shuffleStringArray: true,
  splitStrings: false, controlFlowFlattening: false, deadCodeInjection: false, selfDefending: false, debugProtection: false,
  transformObjectKeys: false, numbersToExpressions: false, unicodeEscapeSequence: false,
};
let n = 0, before = 0, after = 0;
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
  const file = path.join(dir, f), src = fs.readFileSync(file, 'utf8');
  const out = JavaScriptObfuscator.obfuscate(src, OPTS).getObfuscatedCode();
  fs.writeFileSync(file, out); n++; before += src.length; after += out.length;
}
console.log(`obfuscate: ${n} tệp, ${(before / 1024).toFixed(0)} KB -> ${(after / 1024).toFixed(0)} KB`);
