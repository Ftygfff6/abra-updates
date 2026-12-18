# أبرا OwnTV — تطبيق الشاشة (Android TV)
# Abra OwnTV — TV App (Android TV)

**أحدث إصدار / Latest version: 1.0.14**

## التثبيت / Installation

### بالعربية
1. افتح تطبيق **Downloader** على الشاشة.
2. اكتب الكود: **3479244**
3. نزّل التطبيق وثبّته. إذا طلبت الشاشة السماح بالتثبيت من Downloader فعّل السماح ثم أكمل.
4. افتح التطبيق وأدخل قائمتك بنفسك (Xtream أو M3U). لا توجد قنوات أو قوائم جاهزة داخل التطبيق.
5. التحديثات بعد ذلك من داخل التطبيق نفسه، والكود **3479244** ثابت وينزّل أحدث إصدار دائمًا.

### English
1. Open the **Downloader** app on your TV.
2. Enter the code: **3479244**
3. Download and install the app. If the TV asks to allow installs from Downloader, allow it and continue.
4. Open the app and add your own playlist (Xtream or M3U). No channels or playlists are built in.
5. Future updates come from inside the app, and code **3479244** is fixed and always downloads the latest version.

---

## التعديلات / Modifications

### بالعربية
- **نفس برنامج OwnTV** بنفس القوائم والشكل، مع تعديلات أبرا فقط، وكل شيء من اليسار (LTR) حتى يتحرك السهم الأيمن يمينًا والأيسر يسارًا، والنص العربي مقروء باتجاهه الصحيح.
- **تعليق عربي فوق الصورة:** صورة القناة من اشتراكك والتعليق من قناة أخرى أو ملف صوتيات أو رابط مباشر أو صوت الجوال عبر QR، مع صورة مصغّرة أعلى اليمين تظهر دقيقة المباراة في الصورتين، وكتم نهائي لصوت القناة الأصلي حتى تقفل الصورة الثانية بنفسك، وتأخير/تقديم ١/٥/١٠ ثوانٍ دون إيقاف الصورة.
- **صوتياتي المحفوظة:** استيراد ملف الصوتيات يحفظ كل الصوتيات الموجودة فيه للاختيار منها لاحقًا، مع بحث وترتيب.
- **مزامنة الدقيقة والثواني:** بضغطة واحدة يقرأ ساعة المباراة (الدقائق والثواني فقط) من الصورة الرئيسية والمصغّرة ويوازن الفرق بنفسه بأي مقدار، وإذا ما قدر يقرأ بوضوح يقولها صراحة ويترك التعديل اليدوي، ولا يوازن خطأ.
- **قنواتي الخمس:** خمس خانات فيديو فارغة تملؤها بنفسك برابط مباشر أو قناة من قوائمك، وتعمل كقناة رئيسية أو صورة مصغّرة بصوتها فوق قناة أخرى.
- **تأخير صوت القناة نفسها:** زر «+٥ ثوانٍ» بضغطة واحدة إذا المعلّق متقدّم على الصورة، وتعديل ±٠٫٥ ثانية حتى ±١٥ ثانية وتصفير، ويُحفظ لكل قناة تلقائيًا دون إيقاف الصورة.
- **قنوات المباريات الناقلة (LiveOnSat):** فتح أي مباراة كرة قدم اليوم أو بكرة أو القادمة يبحث تلقائيًا عن قنواتها الناقلة ويربطها بقائمتك: قنواتك في «شاهد مباشرة» للتشغيل بضغطة، وتبويب «البث» يعرض كل قناة ناقلة مع ✓ موجودة عندك أو ✗ مو موجودة عندك، والمطابقة بالعربي والإنجليزي ورقم القناة مهم.
- **إضافات المحتوى والترجمات:** تضيف بنفسك روابط manifest للإضافات (لا شيء مدمج)، كتالوجات وبحث موسوم باسم الإضافة، مواسم في الأعلى وحلقات الموسم المختار فقط تحتها، وحجم ملف كل مصدر أو «الحجم غير معروف».
- **ترجمة ذكية إنجليزي ← عربي:** من ترجمة إنجليزية مدمجة أو ملف إنجليزي من الإضافات (لا تتحول للعربية المدمجة)، يُقرأ الملف كاملًا ويُترجم مسبقًا على الجهاز بنموذج يُنزّل مرة واحدة (~٣٠MB) دون حد يومي، والعربية ثابتة عند توقيت السطر، مع تقدّم ظاهر ورسالة صريحة عند الفشل، وحفظ الترجمة المترجمة تحت «من الإضافات» بعنوان «تمت ترجمتها عن طريق الترجمة الذكية». وفي خانة «الترجمات»: «إنجليزي ← عربي» أولًا ثم «من الإضافات» باسم الإضافة ولغتها.
- **كل الصوتيات:** مفكّك FFmpeg مفعّل افتراضيًا خلف مفكّكات الشاشة لتشغيل DTS وDTS-HD وTrueHD وMP2 وAC4 وغيرها داخل التطبيق حيث لا تدعمها الشاشة، ومشغّل التعليق بنفس مسار فك الصوت. التمرير الخام (passthrough) يعتمد على الشاشة/المستقبِل.
- **الترتيب:** ترتيب القوائم والأقسام والقنوات بأربعة خيارات «أعلى / أسفل / أعلى شيء / أسفل شيء»، وتحديد أكثر من قائمة وتحريكها معًا، ويُحفظ الترتيب فورًا ويبقى بعد الإغلاق والتحديث.
- **بحث فوري** متسامح مع العربية، وبحث التطبيق يشمل إضافات السينما المفعّلة موسومة «من إضافة: الاسم».
- **تحديث داخل التطبيق** برابط مخفي وفحص SHA-256 قبل التثبيت، ويثبّت فوق الإصدار السابق مع بقاء بياناتك وقوائمك.
- **تنبيه الاشتراك الواحد:** تشغيل قناتين من نفس الاشتراك قد يُحسب اتصالين عند المزوّد؛ الصورة من الاشتراك والتعليق من مصدر خارجي هو الطريق الآمن.
- البرنامج مبني على OwnTV مفتوح المصدر برخصة GPL-3.0، والمصدر المعدّل الكامل منشور مع كل إصدار.

### English
- **The original OwnTV program** with the same menus and layout, plus Abra modifications only, fully left-to-right (LTR) so the right arrow moves right and the left arrow moves left, with Arabic text readable in its correct direction.
- **Arabic commentary over the picture:** picture from your subscription, commentary from another channel, an audio file, a direct link, or phone audio over QR, with a small picture top-right showing the match minute in both, final mute of the original channel audio until you close the second picture yourself, and 1/5/10-second delay/advance without stopping the picture.
- **My saved audios:** importing an audio file saves every audio in it for later choice, with search and reordering.
- **Minute-and-second sync:** one press reads the match clock (minutes and seconds only) from the main and mini pictures and balances any difference by itself; if it cannot read clearly it says so plainly and leaves manual adjustment, and never balances wrong.
- **My Five Channels:** five empty video slots you fill yourself with a direct link or a channel from your playlists, playable as the main channel or as a mini picture with its audio over another channel.
- **Own-channel audio delay:** one-press “+5 seconds” when the commentator is ahead of the picture, ±0.5-second steps up to ±15 seconds and reset, saved per channel automatically without stopping the picture.
- **Match broadcasters (LiveOnSat):** opening any football match today, tomorrow, or upcoming automatically finds its broadcast channels and matches them to your playlist: your channels under “Watch live” play with one press, and the “Broadcast” tab shows every broadcaster with ✓ you have it or ✗ you don't, matching in Arabic and English with channel number decisive.
- **Content and subtitle addons:** you add addon manifest links yourself (nothing built in), catalogues and search labelled by addon, seasons on top with only the chosen season's episodes below, and each source's file size or “size unknown”.
- **Smart translation English → Arabic:** from embedded English subtitles or an English addon file (never switching to embedded Arabic), the whole file is read and pre-translated on-device with a model downloaded once (~30MB) with no daily limit, Arabic stable at each line's timing, visible progress and a plain failure message, and the translated subtitle saved under “From addons” labelled “Translated by smart translation”. In the Subtitles slot: “English ← Arabic” first, then “From addons” with each addon's name and language.
- **All audio:** the FFmpeg decoder is enabled by default behind the TV decoders so DTS, DTS-HD, TrueHD, MP2, AC4 and more decode in-app where the TV cannot, and the commentary player uses the same decode path. Raw passthrough depends on the TV/receiver.
- **Reordering:** playlists, sections, and channels with four options “Up / Down / To top / To bottom”, multi-select to move several together, saved immediately and kept after closing and updating.
- **Instant Arabic-tolerant search**, and app search includes enabled cinema addons labelled “From addon: name”.
- **In-app updates** with a hidden link and SHA-256 verification before installing, installing over the previous version while keeping your data and playlists.
- **One-connection warning:** playing two channels from the same subscription may count as two connections at the provider; picture from the subscription with commentary from an external source is the safe route.
- Built on open-source OwnTV under GPL-3.0, with the complete modified source published with every release.

---

## روابط / Links
- كود Downloader / Downloader code: **3479244**
- أحدث إصدار / Latest release: https://github.com/Ftygfff6/abra-updates/releases/tag/abra-owntv-v1.0.14
