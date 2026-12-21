# Pengaturan AI di Railway

Panduan ini untuk service **backend Lex Integrity** di Railway. API key hanya disimpan di Railway Variables; jangan masukkan key ke Git, file `.env.example`, frontend, atau dokumentasi.

## Variabel yang perlu diatur

Buka Railway → project Lex Integrity → service backend → **Variables**. Tambahkan atau perbarui:

| Variable | Value |
| --- | --- |
| `OPENAI_API_KEY` | API key yang diterbitkan Griphubrouter |
| `OPENAI_BASE_URL` | `https://griphubrouter.web.id/v1` |
| `OPENAI_AGENT_MODEL` | `deepseek-v4.1-flash` |
| `OPENAI_MAX_TOKENS` | `8192` |
| `OPENAI_TEMPERATURE` | `0.2` |

Walaupun nama variabelnya `OPENAI_API_KEY`, isi dengan key Griphubrouter karena endpoint-nya memakai format OpenAI-compatible. Jangan gunakan secret key OpenAI resmi kecuali Griphubrouter menyatakan key itu berlaku untuk layanannya.

`OPENAI_MAX_TOKENS=8192` mengizinkan Chat AI menghasilkan jawaban lebih panjang. Model atau router dapat menerapkan batas output sendiri. Untuk kembali ke jawaban lebih pendek, turunkan nilai ini.

## Terapkan perubahan

Setelah menyimpan Variables, Railway biasanya memulai deployment baru. Jika tidak, buka **Deployments** lalu pilih **Redeploy** untuk service backend. Perubahan ini ada di backend Railway; frontend Vercel tidak perlu di-deploy ulang untuk perubahan provider atau batas token.

## Periksa hasil

1. Buka URL backend Railway `/health`.
2. Pastikan respons menampilkan `ai_provider` sebagai `griphubrouter` dan `chat_model` sebagai `deepseek-v4.1-flash`.
3. Buka aplikasi Lex Integrity → **Chat AI**, lalu kirim pertanyaan yang meminta analisis lengkap.
4. Jika chat gagal, periksa Railway **Deploy Logs** dan pastikan API key benar serta memiliki akses ke model tersebut. Jangan menyalin nilai key ke log atau chat.

## Variabel lain

`GEMINI_API_KEY` yang sudah ada dapat dibiarkan. Backend memprioritaskan Griphubrouter saat `OPENAI_API_KEY` tersedia. Ollama menjadi fallback untuk jalur tertentu ketika provider hosted tidak dikonfigurasi.
