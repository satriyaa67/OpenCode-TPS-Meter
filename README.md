# OpenCode TPS Meter

**Canlı token hızı, son 30 saniyelik akış grafiği ve proje geneli toplam token sayacı — OpenChamber'ın sağdaki oturum bilgi panelinde.**

**Live tokens-per-second meter, a 30-second flow chart and a project-wide token total — right inside OpenChamber's session info panel.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OpenChamber](https://img.shields.io/badge/OpenChamber-%3E%3D%202.10.0-orange)](#requirements)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-success)](#requirements)

![OpenChamber TPS Meter panel](assets/screenshot.png)

---

## Türkçe

### Ne yapar?

OpenChamber'da bir sohbet açıkken sağdaki **Session** panelinde üç satırlık bir **Tokens/sec** bölümü gösterir:

| Satır | Ne gösterir |
| --- | --- |
| **tokens/s** | O oturumun şu anki canlı token hızı (tok/s). Model akışı durunca sıfırlanır. |
| **last 30s** | Son 30 saniyenin saniyelik token grafiği (mini alan grafiği). |
| **project tokens** | O projedeki **tüm oturumların** toplam tüketimi: `input + output + reasoning + cache read + cache write`. Üzerine gelince oturum sayısı ve kırılım görünür. |

- Oturumdaki *context* toplamının kopyası değildir; projeye ait bütün oturumları (alt ajanlar, worktree'ler dahil) tarar.
- Değerler tema renkleriyle çizilir: canlı nokta yeşil, hız vurgu rengi, grafik vurgu rengi, proje toplamı bilgi rengi. Siyah-beyaz değil, tema renklerine uyumlu ve dikkat çekicidir.
- Panel özeti başlıkta da görünür: `24 tok/s · 16.5M project`.

### Özellikler

- Gerçek zamanlı akış hızı — OpenCode olay akışı (`/api/event`) üzerinden SSE ile dinlenir.
- 2 saniyelik kayan pencere + 30 saniyelik saniye-başına grafik.
- Adım sonunda gerçek token sayılarıyla kalibre edilen karakter→token oranı (oturum, model ve global).
- Proje geneli toplam token: oturum listesi 4 saniyelik önbellekle çekilir, `session.usage.updated` olayı ile anlık güncellenir.
- Sıfır bağımlılık: tek dosya, saf Node.js (CommonJS), harici paket veya derleme adımı yok.
- Windows, macOS ve Linux'ta aynı kod çalışır; platforma özel ikili dosya yoktur.
- Tüm veri loopback üzerinde kalır; hiçbir yere veri gönderilmez.

### Kurulum

1. Bu depoyu indirin veya klonlayın (klasör ya da ZIP yeterli):
   ```bash
   git clone https://github.com/satriyaa67/OpenCode-TPS-Meter.git
   ```
2. OpenChamber'ı açın: **Settings → Extensions → Install** (Ayarlar → Uzantılar) ve `OpenCode-TPS-Meter` klasörünü (veya ZIP dosyasını) seçin.
   - Klasörün kökünde `package.json` ve `service/main.js` bulunmalıdır.
3. İzin penceresini onaylayın: eklenti `service` ve `opencode` yetkilerini ister.
   - `service`: eklentinin kendi küçük yerel servisini çalıştırması için.
   - `opencode`: oturum listesini ve canlı olay akışını okuyabilmesi için.
4. Sohbeti açın, sağdaki **Session** panelinde **Tokens/sec** bölümü görünür. Kapalıysa başlığa tıklayıp açın.

> Gelişmiş: Yerel API üzerinden kurmak için `POST /api/guests` gövdesiyle `{"path":"C:\\...\\OpenCode-TPS-Meter"}` gönderip ardından `PUT /api/guests/tps-meter/capabilities` ile `{"granted":["service","opencode"]}` yapabilirsiniz. Normalde arayüz bunu kendisi yapar.

### Gereksinimler

- OpenChamber **2.10.0** veya üstü (eklenti `apiVersion: 1` manifest kullanır).
- OpenCode arka ucu (OpenChamber ile birlikte gelir).
- Node.js 18+ (OpenChamber'in host çalışma zamanı servisi başlatır; sizin ayrıca bir şey kurmanız gerekmez).

### Nasıl çalışır?

**Servis:** Host, `service/main.js` dosyasını `127.0.0.1:$OPENCHAMBER_SERVICE_PORT` üzerinde bearer token ile başlatır. Panel her saniye `GET /view?directory=...&sessionId=...` ister.

**Canlı hız:** Servis `$OPENCHAMBER_OPENCODE_URL/api/event` adresine SSE bağlantısı açar ve şu olayları dinler: `session.reasoning.delta`, `session.text.delta`, `session.tool.input.delta`, `session.step.started`, `session.step.first-token`, `session.step.ended`, `session.usage.updated`. 17 saniye sessizlik izleyicisi (watchdog) ve üstel geri çekilmeli (300 ms → 5 s) yeniden bağlanma vardır.

- Delta metinlerinin uzunluğu, karakter→token oranı ile token'a çevrilir. Oran başlangıçta 0.25'tir; her adım sonunda (`session.step.ended` gelen gerçek `output + reasoning` token sayısıyla) oturum, model ve global bazda 0.15–0.5 aralığına kalibre edilir.
- Hız, son 2 saniyedeki tokenların ortalamasıdır; 2.5 saniyeden uzun sessizlikte sıfır gösterilir.
- Grafik, saniyelik kovalardan oluşan 30 saniyelik geçmişi çizer; içinde bulunulan saniye geçen süreye göre ölçeklenir.

**Proje toplamı:** `GET /api/session?limit=1000` ile oturum listesi alınır. Geçerli oturumun `projectID` değeri (yoksa normalize edilmiş dizin yolu) ile eşleşen tüm oturumların `tokens.input + output + reasoning + cache.read + cache.write` toplamı hesaplanır.

- `session.usage.updated` olayı önbellekteki oturumun tokenlarını anında günceller; `session.step.ended` listeyi yeniden çekilmek üzere işaretler.
- Önbellek 4 saniyedir; ilk çağrıdan sonra ek istekler servisi yormaz.
- Eşleştirme önce `projectID` ile yapılır; `projectID` yoksa dizin yolu karşılaştırılır.

**Platform davranışı:** Dizin normalizasyonu `process.platform` değerine göre yapılır. Windows'ta `/` → `\`, büyük/küçük harf duyarsız ve sondaki `\` kırpılır. macOS/Linux'ta `\` → `/`, sondaki `/` kırpılır ve karşılaştırma büyük/küçük harfe duyarlıdır. `projectID` eşleşmesi her platformda aynı çalıştığı için bu fark yalnızca yedek eşleştirmeyi etkiler.

### Dosya yapısı

```
OpenCode-TPS-Meter/
├─ package.json        # OpenChamber eklenti manifesti (statusSection, service, panel)
├─ service/main.js     # Node.js servisi: SSE tüketici, hız hesabı, proje toplamı, /view
├─ assets/             # README görselleri
├─ LICENSE
└─ README.md
```

### Sorun giderme

- **"unavailable" yazıyorsa:** Settings → Extensions bölümünden Token Speed eklentisinin `opencode` ve `service` izinlerinin verildiğinden emin olun.
- **Proje toplamı eksik görünüyorsa:** Toplam yalnızca `/api/session?limit=1000` ile dönen oturumları kapsar; 1000'den fazla oturumu olan çok büyük projelerde eski oturumlar listeye girmez.
- **tokens/s değeri tahminidir:** Asıl token sayısı adım sonunda kalibre edilir; akış sırasındaki değer karakter uzunluğuna dayalı bir tahmindir.
- **Panel sürekli "Reading…" diyorsa:** OpenChamber penceresini yenileyin veya eklentiyi kapatıp açın; servis ilk istekte yeniden başlar.
- **Tüm eklentiler birden çalışmayı durdurdu ve `GET /api/guests` 500 dönüyorsa ("Invalid extensions store"):** `~/.config/openchamber/extensions.json` dosyasının başına BOM yazılmış olabilir (özellikle PowerShell ile düzenlendiyse). Dosyayı BOM'suz UTF-8 olarak yeniden kaydedin; ilk bayt `{` olmalı (`7B`), `EF BB BF` olmamalı.

### Lisans

[MIT](LICENSE) © 2026 Ersin EROL

---

## English

### What it does

With a chat open in OpenChamber, the **Session** info panel on the right gets a three-row **Tokens/sec** section:

| Row | What it shows |
| --- | --- |
| **tokens/s** | Live token rate of the current session (tok/s). Settles to zero when the model stops streaming. |
| **last 30s** | A per-second token chart for the last 30 seconds (mini area chart). |
| **project tokens** | Total consumption of **all sessions** in the project: `input + output + reasoning + cache read + cache write`. Hover to see the session count and breakdown. |

- This is not a copy of the session's context total; it scans every session that belongs to the project, including subagents and worktrees.
- Values use theme tones: green live dot, accent color for the rate and chart, info color for the project total — not plain black and white, and it follows your active theme.
- The section summary also surfaces in the header: `24 tok/s · 16.5M project`.

### Features

- Real-time streaming rate via OpenCode's event stream (`/api/event`, SSE).
- 2-second sliding rate window and a 30-second, one-second-per-bucket chart.
- Character-to-token ratio calibrated at step end from real token counts (per session, per model and global).
- Project-wide token total: session list fetched with a 4-second cache and patched live by `session.usage.updated`.
- Zero dependencies: one Node.js (CommonJS) file, no external packages, no build step.
- One codebase for Windows, macOS and Linux; no platform-specific binaries.
- Everything stays on loopback; nothing is sent anywhere.

### Installation

1. Download or clone this repository (a folder or a ZIP works):
   ```bash
   git clone https://github.com/satriyaa67/OpenCode-TPS-Meter.git
   ```
2. In OpenChamber open **Settings → Extensions → Install** and pick the `OpenCode-TPS-Meter` folder (or the ZIP).
   - The folder root must contain `package.json` and `service/main.js`.
3. Approve the capability prompt: the extension asks for `service` and `opencode`.
   - `service`: to run its own small local service.
   - `opencode`: to read the session list and the live event stream.
4. Open a chat; the **Tokens/sec** section appears in the right-hand **Session** panel. Click the header to expand or collapse it.

> Advanced: to install through the local API, `POST /api/guests` with `{"path":"/path/to/OpenCode-TPS-Meter"}`, then `PUT /api/guests/tps-meter/capabilities` with `{"granted":["service","opencode"]}`. The UI does this for you.

### Requirements

- OpenChamber **2.10.0** or newer (the extension uses an `apiVersion: 1` manifest).
- An OpenCode backend (shipped with OpenChamber).
- Node.js 18+ (the OpenChamber host spawns the service; you do not need to install anything extra).

### How it works

**Service:** the host starts `service/main.js` on `127.0.0.1:$OPENCHAMBER_SERVICE_PORT` with a bearer token. The panel requests `GET /view?directory=...&sessionId=...` once per second.

**Live rate:** the service opens an SSE connection to `$OPENCHAMBER_OPENCODE_URL/api/event` and listens for `session.reasoning.delta`, `session.text.delta`, `session.tool.input.delta`, `session.step.started`, `session.step.first-token`, `session.step.ended` and `session.usage.updated`. A 17-second watchdog and exponential backoff reconnect (300 ms → 5 s) keep the stream alive.

- Delta text length is converted to tokens with a character-to-token ratio. It starts at 0.25 and is calibrated at every step end against the real `output + reasoning` token counts (per session, per model and globally, clamped to 0.15–0.5).
- The rate is the average over the last 2 seconds; after more than 2.5 seconds of silence it reads zero.
- The chart draws 30 seconds of one-second buckets; the current second is scaled by elapsed time.

**Project total:** the service fetches `GET /api/session?limit=1000`. It matches sessions by the current session's `projectID` (falling back to the normalized directory path) and sums `tokens.input + output + reasoning + cache.read + cache.write` across all of them.

- `session.usage.updated` patches the cached session tokens immediately; `session.step.ended` marks the list dirty so it is refetched.
- The cache lives 4 seconds, so polling stays cheap.
- Matching prefers `projectID`; if it is absent, normalized directory paths are compared.

**Platform behavior:** directory normalization follows `process.platform`. On Windows, `/` becomes `\`, comparison is case-insensitive and trailing backslashes are trimmed. On macOS/Linux, `\` becomes `/`, trailing slashes are trimmed and comparison is case-sensitive. Since `projectID` matching is identical everywhere, this only affects the directory fallback.

### File layout

```
OpenCode-TPS-Meter/
├─ package.json        # OpenChamber extension manifest (statusSection, service, panel)
├─ service/main.js     # Node.js service: SSE consumer, rate math, project total, /view
├─ assets/             # README images
├─ LICENSE
└─ README.md
```

### Troubleshooting

- **Shows "unavailable":** make sure the Token Speed extension has both `opencode` and `service` granted in Settings → Extensions.
- **Project total looks low:** the total covers sessions returned by `/api/session?limit=1000`; in very large projects with more than 1000 sessions, older sessions are not included.
- **tokens/s is an estimate:** the true token count calibrates at step end; the value while streaming is derived from character length.
- **Panel stays on "Reading…":** reload the OpenChamber window or toggle the extension off and on; the service restarts on the next request.
- **All extensions suddenly stop and `GET /api/guests` returns 500 ("Invalid extensions store"):** your `~/.config/openchamber/extensions.json` may have gained a UTF-8 BOM (common after editing with PowerShell). Re-save it as UTF-8 without BOM; the first byte must be `{` (`7B`), not `EF BB BF`.

### License

[MIT](LICENSE) © 2026 Ersin EROL
