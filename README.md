# Story Chef 🍳

Çocuklar için yapay zekâ destekli masal uygulaması. Çocuk bir karakter, mekân ve sihirli nesne seçer; uygulama ona özel bir masal yazar ve sesli okur.

## Kurulum
1. Node.js (LTS) kurulu olmalı.
2. `.env.example` dosyasını `.env` olarak kopyalayın ve Gemini anahtarınızı yazın.
3. Terminalde:
   ```
   npm install
   npm start
   ```
4. Tarayıcıda http://localhost:3000 adresini açın.

## Yapı
- `server.js`: Gemini'ye bağlanan sunucu (API anahtarı burada gizli kalır)
- `public/index.html`: uygulamanın kendisi
