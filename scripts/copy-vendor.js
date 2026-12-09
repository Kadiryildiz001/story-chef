// Capacitor'ın tarayıcı dosyalarını public/vendor klasörüne kopyalar.
// (Projede derleme aracı kullanmadığımız için eklentileri <script> ile yüklüyoruz.)
import fs from 'node:fs';
import path from 'node:path';

const out = path.resolve('public/vendor');
fs.mkdirSync(out, { recursive: true });
const files = [
  ['node_modules/@capacitor/core/dist/capacitor.js', 'capacitor.js'],
  ['node_modules/@capacitor-community/text-to-speech/dist/plugin.js', 'text-to-speech.js'],
  ['node_modules/@capacitor/app/dist/plugin.js', 'app.js']
];
for (const [from, to] of files) {
  fs.copyFileSync(path.resolve(from), path.join(out, to));
  console.log('kopyalandı:', to);
}
