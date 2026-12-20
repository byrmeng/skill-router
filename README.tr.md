# skill-router

[English](README.md) | Türkçe

**Her projede yalnızca o projenin gerçekten ihtiyaç duyduğu Claude Code skill'lerini yükler.**

Claude Code, kurulu her skill'in açıklamasını her oturumun bağlamına ekler. Birkaç skill paketi kurunca her projede 100'den fazla açıklama bağlamda durur: Arduino kütüphanesi üzerinde çalışırken React animasyon skill'leri, doküman sitesinde Swift kuralları yüklenir. Bu hem token harcar hem de Claude'un doğru skill'i seçmesini zorlaştırır.

skill-router kurulu her şeyin kategorilere ayrılmış bir kataloğunu tutar ve her projeye kendi profilini verir; böylece o projede yalnızca ilgili skill'ler yüklenir.

## Ne diyebilirsiniz

| Ne yapar | Ne dersiniz |
|---|---|
| Her projede yalnızca gereken skill'leri yükler, gerisini gizler | "Bu proje için skill'leri ayarla" <!-- feature:profiles --> |
| Kurulu bütün skill'leri kategorilere ayırır, aynı işi yapanları gösterir | "Skill'lerimi kategorile" <!-- feature:categorize --> |
| Projeye yeni bir dil ya da çatı eklenince uygun skill'leri önerir | "Skill'lerimden hangileri artık bu projeye uyuyor?" <!-- feature:growth --> |
| Web araştırmasını Gemini aboneliğinize yaptırır; kaynakları Claude kontrol eder ★ | "Bunu Gemini'ye araştır" <!-- feature:gemini-research --> |
| Gemini bir PDF'i, resmi, sesi ya da videoyu inceler, sorularınızı yanıtlar ★ | "Bu videoyu Gemini izleyip özetlesin" <!-- feature:gemini-media --> |
| Gemini resim çizer ya da düzenler; Claude kontrol eder ★ | "Gemini bunun resmini çizsin" <!-- feature:gemini-images --> |
| Gemini, siz onaylayınca bir betikle Word, Excel ya da PowerPoint dosyası hazırlar ★ | "Gemini bundan bir Word dosyası hazırlasın" <!-- feature:gemini-documents --> |
| Gemini sahne görsellerini ve montaj kodunu yazar, Claude kontrol edip render alır, Gemini izleyip düzeltir ★ | "Bu videoyu Gemini ile yap" <!-- feature:gemini-scenes --> |
| Gemini commit edilmemiş değişikliklerde hata arar; Claude her bulguyu doğrular ve düzeltme önerir ★ | "Commit'ten önce Gemini'ye incelet" <!-- feature:gemini-review --> |
| Aynısını güvenlik açıkları için yapar; değişikliklere ya da bütün klasöre bakar ★ | "Gemini bu klasörde güvenlik açığı arasın" <!-- feature:gemini-security --> |
| Plugin'in neler yapabildiğini ve neyin eksik olduğunu gösterir | "skill-router neler yapabiliyor?" <!-- feature:features --> |

★ Gemini aboneliği ve Google'ın `agy` komutunu gerektirir (aşağıdaki Gemini bölümüne bakın). Claude Code'da `/skill-router:features` bu listeyi ve bilgisayarınızda neyin eksik olduğunu gösterir.

## Nasıl çalışır

1. **Katalog.** `scan`, tüm kullanıcı skill'lerini (`~/.claude/skills`) ve etkin plugin'leri okur; ad, açıklama, boyut ve içerik özetini (hash) `~/.claude/skill-router/catalog.json` dosyasına yazar.
2. **Kategorilere ayırma.** Claude her skill'e sabit bir [kategori listesinden](skills/skill-router/references/taxonomy.md) (workflow, language, frontend-design, security…) bir kategori ve etiketler atar: diller, çatılar (framework), proje türleri ve kapsam (`always`, `project`, `on-demand`). Yalnızca yeni veya değişmiş skill'ler yeniden kategorilenir; hangisinin değiştiğini hash gösterir.
3. **Algılama.** `detect` projeyi okur: dosya uzantıları, işaret dosyaları (`package.json`, `platformio.ini`, `pyproject.toml`…), bağımlılıklar ve README.
4. **Seçme ve uygulama.** Claude kataloğu projeyle eşleştirir, öneriyi size gösterir; onaylarsanız `apply` profili yazar.
5. **Güncel kalma.** Bir `SessionStart` kancası (hook) her oturum başında hızlıca yeniden tarar; model çağrısı yapmaz. Yeni bir skill kurduysanız Claude'a onu kategorilemesini söyler. Profili olmayan bir projeye girdiğinizde bir kez profil kurmayı önerir.
6. **Projeyle birlikte büyüme.** Her profil, projenin o anki dillerinin, çatılarının ve proje türlerinin bir anlık görüntüsünü saklar. Projeye yeni bir şey eklendiğinde (Python dosyaları, bir React bağımlılığı, bir Dockerfile…) ya da projeye uyan yeni bir skill kurduğunuzda, kanca gizli skill'ler arasından eşleşenleri bulur ve Claude bunları eklemeyi önerir. Reddederseniz bir daha önerilmez. Sonradan kurulan ve projeye uymayan skill'ler bir sonraki `refresh` ile gizlenir. `growth: "auto"` ayarında eşleşen skill'ler sorulmadan eklenir.
7. **Sizin çağırmanıza gerek kalmaz.** Profili olan bir projede kanca Claude'a kısa bir kullanım planı da verir: hangi iş türünde hangi skill'in çağrılacağı. Claude bu skill'leri kendisi çağırır; skill adı söylemeniz gerekmez.

### Neyi değiştirir

Yalnızca Claude Code'un belgelenmiş iki ayarını, projenin `.claude/settings.local.json` dosyasında (kişisel; Claude Code bunu git'e eklemez) ya da `--shared` ile `.claude/settings.json` dosyasında:

| Ayar | Etkisi |
|---|---|
| `skillOverrides` | Projenin ihtiyaç duymadığı kullanıcı skill'lerini gizler. Varsayılan değer `user-invocable-only`: Claude'un bağlamından çıkar ama `/ad` ile hâlâ çağrılabilir. `--mode off` tamamen gizler. Anahtar olarak skill'in **klasör** adı kullanılır. |
| `enabledPlugins` | Gereksiz plugin'leri yalnızca bu projede kapatır (`"plugin@marketplace": false`); kullanıcı ayarlarında kapalı olup bu projede tutulan bir plugin'i ise açar (`true`). Claude Code bir plugin içindeki tek bir skill'i gizleyemez; plugin'ler bütün olarak açılır ya da kapanır. |

Hiçbir dosya taşınmaz veya silinmez. Elle girdiğiniz değerlerin üzerine yazılmaz. `reset`, `apply`'ın yazdığını birebir geri alır; kaydı `.claude/skill-router.json` dosyasında tutulur.

### Neyi okur, neyi yazar

- **Okur:** kullanıcı ve plugin skill'lerinin `SKILL.md` başlık bilgisi (frontmatter), `plugins/installed_plugins.json` ve kullanıcı ayarlarınızdaki `enabledPlugins` anahtarı (hangi plugin'lerin global olarak kapalı olduğunu bilmek için; bunlar da kataloğa girer, böylece bir projede açılabilir). Projede: dosya adları, işaret dosyaları, `package.json` bağımlılıkları ve README'nin ilk 800 karakteri.
- **Yazar:** `~/.claude/skill-router/` (katalog ve ayarlar); projede `.claude/settings.local.json` (`--shared` ile `settings.json`) ve `.claude/skill-router.json`.
- **Asla:** ağ erişimi, script'ten model çağrısı, kullanıcı düzeyindeki ayarlarda veya herhangi bir skill'in dosyalarında değişiklik.
- **Kanca:** `router.mjs hook` komutunu çalıştıran tek bir `SessionStart` kancası (`startup`, `clear`, `compact`). Herhangi bir hatada sessizce çıkar.

## Kurulum

Claude Code ve Node.js 18+ gerekir.

```bash
claude plugin marketplace add byrmeng/skill-router
claude plugin install skill-router@skill-router
```

Ya da yerel bir kopyadan:

```bash
git clone https://github.com/byrmeng/skill-router
claude plugin marketplace add ./skill-router
claude plugin install skill-router@skill-router
```

Yeni bir oturum açın. İlk oturumda Claude'a kurulu skill'lerinizi kategorilemesi hatırlatılır; onaylayın.

## Güncelleme

Claude Code, üçüncü taraf marketplace'lerdeki plugin'leri varsayılan olarak kendiliğinden güncellemez. Bunu bir kez açabilirsiniz: `/plugin` → **Marketplaces** → `skill-router` → otomatik güncellemeyi açın. Elle güncellemek için:

```bash
claude plugin marketplace update skill-router
claude plugin update skill-router@skill-router
```

Ardından yeni bir oturum açın ya da `/reload-plugins` çalıştırın. Yeni sürümler [etiketler](https://github.com/byrmeng/skill-router/tags) sayfasındadır.

## Kullanım

Claude'a doğal dille söylemeniz yeterli:

- "Skill'lerimi kategorile" — yeni skill kurduktan sonra (kanca da hatırlatır).
- "Bu proje için skill'leri ayarla" — algılar, önerir, onay alır, uygular.
- "security-audit skill'ini bu projeye ekle" / "X'i bu projede neden göremiyorsun?"
- "Bu projede yine tüm skill'leri kullan" — sıfırlar.
- Proje büyüdüğünde bir şey söylemenize gerek yok: oturum başında Claude artık uyan skill'leri önerir.

Komut satırı aracı doğrudan da çalışır (`node scripts/router.mjs <komut>`):

| Komut | Amaç |
|---|---|
| `scan` | Kataloğu yeniler, kategorisiz skill'leri listeler |
| `pending` | Kategorilenmesi gereken skill'ler |
| `categorize --file cats.json` | Kategorileri kaydeder (`[{"id","category","tags","summary"}]`) |
| `catalog --compact` | Kategorili katalog |
| `detect [dizin]` | Proje sinyalleri |
| `apply [dizin] --keep a,b --plugins x,y [--shared] [--mode off]` | Profili yazar |
| `status [dizin]` · `reset [dizin]` · `ignore [dizin]` | Göster, geri al, öneriyi sustur |
| `suggest [dizin]` | Profilden bu yana projeye neler eklendi; artık uyan gizli skill'ler |
| `add [dizin] --skills a,b [--plugins x]` · `decline [dizin] --skills a,b` | Profile ekle / bu projede bir daha önerme |
| `refresh [dizin]` | Profili yeniden uygular (sonradan kurulan skill'leri gizler) |
| `features` | Plugin'in neler yapabildiği ve kullanmak için neyin eksik olduğu |
| `config` | `~/.claude/skill-router/config.json`: `core` (her zaman açık), `hideMode`, `suggestOnNewProject`, `growth` (`ask`/`auto`/`off`), `playbook` |

Değişiklikler bir sonraki oturumda geçerli olur (`/clear` veya yeniden başlatma). Sonucu `/context` (Skills satırı) veya `/doctor` ile görebilirsiniz.

## Gemini alt ajanı

Gemini'ye de abonesiysen Claude, uygun işleri Google'ın Antigravity CLI'ı (`agy`) üzerinden ona verebilir: web araştırması, PDF/görsel/ses okuma, görsel üretimi, Office belgeleri, kod için ikinci görüş. Böylece Claude'un kendi yükü ve kotası azalır. `agy`'nin kurulu ve Gemini hesabınla giriş yapılmış olması gerekir; `agy` yoksa Claude bir kez kurmayı önerir (resmi kurulum betiği, sen onayladıktan sonra) ve "hayır" cevabını hatırlar.

- Claude her zaman önce sorar ve Google'a gidecek dosyaları söyler. Bir iş türü için soruyu kapatmak için "araştırmayı hep Gemini'ye ver" de (belge işlerinde asla kapanmaz).
- Claude Gemini modelini işin türüne göre seçer, cevabı kontrol eder ve "Gemini'nin sonucu" olarak sunar.
- Gemini'nin neler yapabildiği büyüyen bir listedir: yeni iş türleri ve başarısızlıklar `~/.claude/skill-router/gemini.json` içine yazılır.
- Çok turlu video sahneleri: Gemini sahne görsellerini ve kurgu kodunu yazar; Claude kodu kontrol edip çalıştırır ve render alır; Gemini önizlemeyi izleyip düzeltir. Sen yalnızca Claude ile konuşursun. Render, Gemini'nin kodunu makinende ve korumanın dışında çalıştırır; bu yüzden Claude önce kodu okur.
- Commit öncesi inceleme: Gemini commit edilmemiş değişikliklerinde ya da bütün bir klasörde hata ve güvenlik açığı arar. Gidecek dosyaları önce sen görürsün. Claude sonra her bulguyu kodunda kontrol eder; hangisinin doğrulandığını, hangisinin belirsiz ya da yanlış alarm olduğunu söyler. Sen onaylamadan hiçbir şey değişmez, commit atılmaz. "Bir şey bulunmadı" demek, kod güvenli demek değildir.
- `.env*` ve anahtar dosyaları asla gönderilmez. İncelemelerde dosya içeriği de taranır; içinde şifre ya da erişim anahtarı (token) görünen dosya gönderilmez. Tarama bilinen kalıpları tanır, hepsini değil.
- Sınırlama: her iş, yalnızca onayladığın dosyaları içeren geçici bir klasörde çalışır; bir koruma kancası klasör dışına okuma/yazmayı ve işin gerektirmediği araçları engeller. Komut çalıştırabilen tek sınıf `document`'tır (Gemini makinende bir betik yazıp çalıştırır); Claude bunu söyler ve her seferinde sorar. Koruma en iyi çabayla çalışan bir katmandır, sanal ortam (sandbox) değildir.

`node scripts/gemini.mjs <komut>` (JSON çıktı):

| Komut | Amaç |
|---|---|
| `status` | agy kurulu mu? giriş yapılmış mı? kalan kota |
| `run --class <c> --prompt <metin\|@dosya> [--files a,b] [--base dizin] [--model m] [--timeout s] [--dest dizin] [--keep]` | Gemini'ye iş ver. Sınıflar: `research` `read` `quick` `deep` `code` `image` `scene` `document` |
| `run --continue <oturum> --prompt <metin\|@dosya> [--files a,b]` | `scene` işinin sonraki turu, aynı Gemini konuşmasında |
| `review prepare [dizin] [--staged \| --files a,b \| --all] [--context a,b] [--security] [--allow a,b]` | İncelemede ne gideceğini toplar ve tarar (varsayılan: commit edilmemiş her şey); hiçbir şey göndermez |
| `review send <id> [--prompt <metin\|@dosya>]` | Hazırlanan kopyayı gönderir, bulguları döndürür |
| `sessions`, `end <id>` | Açık sahne oturumlarını ve hazırlanmış incelemeleri listele; birini sil |
| `caps` | Gemini'nin bilinen yetenekleri (varsayılanlar + öğrenilenler) |
| `learn --class <c> --job "<metin>" --result ok\|fail [--note t]` | Bir yeteneği ya da başarısızlığı kaydet |
| `always --class <c> [--off]` | Bu sınıfta devretmeden önce sormayı bırak |
| `install-answer yes\|no` | "agy kurulsun mu?" cevabını hatırla |

## Sınırlar

- Plugin'ler proje başına ya hep ya hiç; bu Claude Code'un bir sınırı.
- Hesapla eşitlenen (claude.ai) skill'ler ve kurumsal politikayla gelen skill'ler yönetilmez.
- Kategoriler skill açıklamalarından çıkarılır; açıklama ne kadar iyiyse kategori de o kadar isabetli olur. Herhangi bir kaydı kendi JSON'unuzla `categorize` çalıştırarak düzeltebilirsiniz.
- Boyut tahminleri token değil, açıklamaların karakter sayısıdır.

## Geliştirme

```bash
npm test
```

Hiçbir bağımlılığı yok. Testler komut satırı aracını geçici bir `CLAUDE_CONFIG_DIR` üzerinde çalıştırır, gerçek kurulumunuza dokunmaz.

## Lisans

MIT
