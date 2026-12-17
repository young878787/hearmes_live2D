# 語音標籤完整手冊（Irodori-TTS v5）

本專案用 Irodori-TTS-v5-Small-MF + Speaker Inversion 聲線（`voices/rushia.step1250.speaker.safetensors`）合成。這份手冊整理文字內標籤、Style caption 的完整寫法、官方範例與特殊情況，方便直接複製改寫。

- 出處：官方 [inference.md](../../third_party/Irodori-TTS/docs/inference.md)、[tag_examples.md](../../third_party/Irodori-TTS/docs/tag_examples.md)、[tags.csv](../../third_party/Irodori-TTS/docs/tags.csv)、[Irodori-TTS-Server README](../../third_party/Irodori-TTS-Server/README.md)，以及程式碼 `irodori_tts/text_normalization.py`、`irodori_tts/config.py`、伺服器 `app.py` 的 `_split_text_for_speech`。
- 對照版本：Irodori-TTS `671c62b`（2026-12-10）、Irodori-TTS-Server `274f55f`（2026-12-10）。上游更新後若行為不同，以官方文件為準並修正本檔。
- 標「實測」的內容是在本機跑程式確認過的；其餘是官方文件的說法。

## 1. 速查

```text
[語氣描述]文字。[事件聲音]文字。<範圍標籤>文字</範圍標籤>
```

| 想要 | 寫法 |
| :--- | :--- |
| 有情緒（最重要） | 句首至少放一個語氣標籤：`[cheerful, animated]…` |
| 換氣、笑、嘆氣、停頓 | 在聲音該出現的位置放事件標籤：`…。[soft inhalation]…` |
| 整句輕聲／耳語 | `<soft>…</soft>`、`<whisper>…</whisper>` |
| 強調一個詞 | `<emphasis>詞</emphasis>` |
| 局部變慢／變快 | `<slow>…</slow>`、`<fast>…</fast>` |
| 整段的表演風格 | Style caption（`--style-caption`／伺服器 `irodori.style_caption`） |
| 中性朗讀 | 純文字，或 `[calm, measured narration]` |

五條鐵則：

1. **沒有標籤的文字會偏平**，即使給了 Style caption 也一樣。
2. 標籤一律**英文小寫**，其他語言不保證有效。
3. 自由標籤 `[...]` 內容不限、模型讀字面意思；範圍標籤只有 **7 個固定名稱**，拼錯會被當成文字。
4. 範圍標籤要**成對**；沒關閉的會一路作用到全文結尾。
5. 本專案用 MF 模型：**CFG 參數無效、不支援 Voice caption**，效果強弱只能靠標籤與 Style caption 的措辭。

## 2. 控制輸入總覽

| 輸入 | 指定方式（CLI／伺服器） | 作用範圍 | 本專案（MF）可用 |
| :--- | :--- | :--- | :---: |
| 文字 | `--text`／`input` | 要唸的內容，可內含標籤 | 是 |
| 標籤 | 寫在文字內 | 局部：寫在哪就作用在哪 | 是 |
| Style caption | `--style-caption`／`irodori.style_caption` | 整段的表演方式 | 是 |
| 參考聲線 | `--ref-embed`（本專案）、`--ref-wav`／`voice` | 誰在說，整段 | 是 |
| Voice caption | `--voice-caption`／`irodori.voice_caption` | 用文字描述聲線 | **否**（MF 不支援，且與參考聲線互斥） |
| 接續生成 | `--continuation-wav` + `--original-text`／`irodori.continuation_wav` + `irodori.original_text` | 接在既有音訊後面講 | 是 |

分工：**聲線來源決定誰、Style caption 決定整體怎麼演、標籤決定在哪裡發生什麼**。三者可自由組合。

## 3. 自由標籤 `[...]`

方括號內放一段簡短英文描述，不受清單限制。依用途分兩種。

### 3.1 語氣標籤（delivery）

描述**後面的話怎麼說**：情緒、態度、方式、音質、語域。

- 放在語氣開始或改變的地方，最常在句首或每句開頭。
- **沒有結尾標籤**，作用到下一個語氣標籤為止。要精確限定在某幾個字，改用範圍標籤。
- 典型是 2~3 個描述用逗號分隔：`[calm, measured narration]`、`[shy, breathy]`。只寫一個字（`[angry]`）在訓練資料中較不典型。

```text
[calm, matter-of-fact]手続きは以上です。[pause][gentle, reassuring]何かあれば、いつでも聞いてくださいね。
[hesitant, shy]あの……[soft inhale]これ、受け取ってもらえますか。
[stern, commanding]全員、持ち場に戻れ。[low, tense]時間がない。
```

### 3.2 事件標籤（event）

描述**在那個位置發出的聲音**：呼吸、笑、嘆氣、倒抽氣、停頓、啜泣等無詞的聲音。

- 放在聲音該出現的準確位置：句首、句尾，或 `、`、`…`、`。` 之後。**不要放在一個詞的中間**。
- 用一般形容詞修飾就是不同的聲音：`soft`、`sharp`、`quick`、`long`、`shaky`、`breathy`、`trailing`。`[gasp]`、`[sharp gasp]`、`[shaky gasp]`、`[quick breathy gasp]` 是四種聲音。

```text
[soft breathy chuckle]まったく、君にはかなわないな。
ええと、[brief pause]たしか三丁目の角を、[soft inhalation]右に曲がったところです。
[sharp gasp]うそ、もうこんな時間!?
今日は本当に疲れた……[long breathy sigh]
```

### 3.3 寫法規則

| 規則 | 說明 |
| :--- | :--- |
| 英文小寫 | 其他語言的標籤不保證有效 |
| 簡短 | 每個描述 1~3 個字：`[teasing]`、`[sharp gasp]`、`[soft breathy sigh]` |
| 逗號組合 | 一個標籤內 2~3 個描述最常見：`[shy, breathy, hesitant]` |
| 相鄰並用 | 同一點要兩種時，先事件再語氣：`[soft exhale][weary, breathy]もう、いいよ。` |
| 長句可用但較不穩 | `[laughing through speech]`、`[breathy sigh and inhalation]` 可以，但常見簡單的說法比精心造句可靠 |
| 拼出來的聲音照字唸 | `はぁ`、`ふふっ` 會被唸出來；`[breathy sigh]`、`[soft breathy giggle]` 才是不含字的聲音。兩者可以並用 |

### 3.4 標籤密度

以一句約 10 秒為準（官方依訓練資料的統計）：

| 類型 | 標籤數 |
| :--- | :--- |
| 旁白、朗讀、閒聊 | 1~2 |
| 角色演出、近距離／耳語 | 3~4 |
| 成人向場景 | 5~6，幾乎全是聲音 |

短句的密度較高。

## 4. 範圍標籤 `<name>…</name>`

只有以下 7 個。它們在模型裡是**專用 token**（`config.py` 的 `V5_TEXT_SPECIAL_TOKENS`，14 個開／關 token），不是一般文字。

| 標籤 | 效果 | 常用範圍 | 備註 |
| :--- | :--- | :--- | :--- |
| `<soft>` | 輕柔、安靜 | 整段或整句 | 訓練資料中最常見 |
| `<whisper>` | 耳語 | 整段、整句或一個片語 | |
| `<slow>` | 放慢、拖長 | 整段，或一個詞／片語 | 會改變預測長度 |
| `<fast>` | 加快 | 一個子句或一句 | 會改變預測長度 |
| `<forceful>` | 有力、大聲、投射 | 一個子句或一句 | |
| `<emphasis>` | 強調 | 一個詞或短語 | 要強調時優先用它 |
| `<stress>` | 重音 | 一個詞 | 最少見、最不穩定 |

規則：

- 可以包住**整段文字**；`<soft>`、`<whisper>`、`<slow>` 最常這樣用。`<emphasis>`、`<stress>` 只用在一兩個詞。
- 可以**巢狀**：`<soft><slow>…</slow></soft>`、`<forceful>こっちが<emphasis>どれだけ</emphasis>…</forceful>`。
- 裡面可以放自由標籤：`<soft>[shy, breathy]…</soft>`（範圍標籤說「哪些字」，自由標籤說「怎麼說」）。
- **開了就要關**；沒關的會作用到全文結尾。
- `<slow>`／`<fast>` 會被 Duration Predictor 算進去，自動長度會跟著變。

## 5. 常用描述（tags.csv）

`tags.csv` 共 17,425 個描述（逗號之間的一段算一個），依訓練資料出現頻率分級：tier 1 有 916 個（最常見、最可靠）、tier 2 有 3,249 個、tier 3 有 13,260 個。**模型不限於這份清單**，但越常見越穩。清單未經篩選，含性相關的發聲描述。Gradio 介面打 `[` 時會依頻率提示。

官方列出的代表：

| 類別 | 例子 |
| :--- | :--- |
| 情緒與態度 | `calm`, `cheerful`, `flustered`, `gentle`, `playful`, `serious`, `shy`, `teasing` |
| 音質與方式 | `breathy`, `breathless`, `hesitant`, `hushed`, `strained`, `trembling` |
| 旁白 | `calm narrative tone`, `measured narration`, `reflective narration` |
| 呼吸 | `audible breath`, `sharp inhale`, `soft breath`, `soft exhale`, `soft inhalation` |
| 倒抽氣與嘆氣 | `breathy sigh`, `gasp`, `sharp gasp`, `soft breathy sigh`, `soft sigh` |
| 停頓 | `brief pause`, `long pause`, `pause`, `short pause` |
| 笑 | `breathy chuckle`, `laughing`, `soft breathy chuckle`, `soft breathy giggle` |

從 tier 1 再依類別挑出的常用詞（本檔整理，非官方分類）：

| 類別 | tier 1 例子 |
| :--- | :--- |
| 停頓與遲疑 | `pause`, `brief pause`, `short pause`, `long pause`, `dramatic pause`, `brief dramatic pause`, `deliberate pause`, `brief hesitation`, `brief vocalized hesitation` |
| 笑 | `giggle`, `soft giggle`, `playful giggle`, `amused giggle`, `chuckle`, `soft chuckle`, `light breathy chuckle`, `soft nasal giggle`, `laughing`, `laughing through speech` |
| 哭與委屈 | `sniffle`, `crying`, `choked sob`, `sobbing gasp`, `tearful`, `tearful gasp`, `soft whimper`, `trembling whimper`, `wavering cry` |
| 嘆氣 | `sigh`, `gentle sigh`, `faint sigh`, `shaky sigh`, `long breathy sigh`, `long breathy sigh of relief`, `drawn-out breathy sigh` |
| 倒抽氣 | `gasp`, `quick gasp`, `sharp gasp`, `shaky gasp`, `excited gasp`, `quick startled gasp`, `high-pitched gasp`, `choked gasp` |
| 哼聲 | `soft hum`, `soft thinking hum`, `soft questioning hum`, `soft nasal hum`, `drawn-out contemplative hum` |
| 口部聲音 | `lip smack`, `kissing sound`, `wet lip smack` |
| 旁白語氣 | `calm narration`, `dramatic narration`, `suspenseful narration`, `somber narrative tone`, `warm narrative tone`, `hushed narration`, `intimate narrative tone` |
| 角色常用語氣 | `cutesy`, `cutesy tone`, `pouty`, `playfully pouting`, `playfully smug`, `playfully whiny`, `playfully indignant`, `mischievous`, `sing-song`, `coy and teasing`, `doting`, `cooing tone`, `flustered and defensive`, `higher-pitched character voice` |
| 音高與音量 | `high-pitched`, `slightly higher pitch`, `lower pitch`, `quiet`, `loud`, `half-whispered`, `murmured`, `muffled` |
| 尖叫與喊 | `shouting`, `screaming`, `calling out`, `high-pitched shriek`, `high-pitched squeal`, `high-pitched yelp`, `high-pitched squeak` |
| 語氣微調 | `slightly firmer`, `slightly softer`, `slightly teasing`, `slightly flustered`, `mildly amused`, `mildly surprised`, `gently teasing`, `gently chiding` |

查詢某個詞的等級：

```bash
grep -i "giggle" third_party/Irodori-TTS/docs/tags.csv
```

罕見的聲音可以寫，但結果較不穩，建議多生成幾個候選：`[coughing]`、`[yawning]`、`[throat clear]`、`[mouth click]`。呼吸、倒抽氣、嘆氣、停頓是出現最多、最可靠的事件。

## 6. Style caption

描述**這一整段怎麼說**（表演），日文或英文皆可，一兩句即可。上限 256 token，超過會報錯而不是截斷。

- 只放表演相關：情緒、語速、音量、抑揚、結尾方式。年齡、性別、音高、音色屬於 Voice caption，寫在 Style caption 效果較差。
- **要搭配標籤**：Style caption 定整體，標籤定位置。只給 caption、文字沒標籤，仍容易偏平。
- 可以提到事件與位置（「開頭倒抽一口氣」「最後以嘆氣收尾」），但文字裡有對應標籤時效果最好。

可涵蓋的面向（都不是必填）：情緒與態度、說話類型（旁白、對話、角色演出、近距離）、速度與節奏、音量與能量、抑揚、咬字與發聲、整段的走向（怎麼開始、中段、怎麼結束）。

六種都有效的寫法：

| 寫法 | 例子 |
| :--- | :--- |
| 描述句 | `落ち着いた、淡々としたナレーション。中程度の速度と音量を保ち、明瞭に、一定のリズムで語る。` |
| 關鍵字列表 | `遊び心、明るい、からかい調、普通の速さ、弾むようなリズム、明るい上昇調の結び、明瞭な発音` |
| 括號註記 | `（明るく快活に。弾むような抑揚で、テンポよく。最後の単語は誇らしげに長く引き伸ばして）` |
| 指示 | `自信たっぷりに、相手をからかうような芝居がかった口調で演じてください。言葉をはっきりと、大げさに。` |
| 請求 | `すごく優しくて、どこか切ない雰囲気でお願い。ささやくような静かなトーンで、ゆっくり、間を大切にしながら話してほしいな。` |
| 聽者印象 | `You hear …`／`耳に届くのは…` |

其他官方範例：

```text
明るく親しみやすい、快活な話し方。弾むようなリズムで抑揚を豊かに使い、最後は丁寧に結ぶ。
控えめで内気な様子が伝わる、静かな語り口。ためらいがちなリズムで、最後は消え入るように音量を落とす。
明るく元気な話し方。テンポはやや速めで、はきはきと発音する。
A calm, composed narrative performance delivered at a steady moderate pace with crisp articulation and natural phrasing.
An animated, cheerful, friendly conversational delivery with a bouncy rhythm and expressive pitch variation.
A slow, hushed, tender delivery with a brief pause after the first word, ending on a gentle, questioning rise.
panicked, urgent, tense, fast pace, loud, forceful projection, wide pitch swings, sharp breath between clauses
(matter-of-fact, calm; steady, even delivery at a moderate pace, clear articulation, falling finish)
Deliver this with bright, cheerful energy. Keep the pace lively and the rhythm bouncy, with clear articulation.
Can you make it sound really tired and resigned? Keep it slow and soft, and let it trail off with a sigh at the end.
```

> Voice caption（描述聲線本身）MF 不支援，本專案用 Speaker Inversion 固定聲線，不需要。需要時看官方 [inference.md#voice-caption](../../third_party/Irodori-TTS/docs/inference.md#voice-caption)。

## 7. 官方範例集

以下全部取自 `tag_examples.md`，依用途分組，可直接複製改字。

### 7.1 基本型

其他各節都是這幾種的變化。

| 型 | 文字 |
| :--- | :--- |
| 句首一個語氣標籤 | `[calm, matter-of-fact]明日の会議は、十時からに変更になりました。` |
| 語氣 + 句間換氣 | `[gentle, reassuring]大丈夫だよ。[soft inhalation]ゆっくりでいいから、話してみて。` |
| `<soft>` 包整句，裡面放語氣 | `<soft>[tender, breathy]おかえりなさい。[soft breathy sigh]今日も一日、お疲れさま。</soft>` |
| 語氣 + 強調一詞 | `[cheerful and enthusiastic]見て見て、<emphasis>ついに</emphasis>完成したんだよ!` |
| 先聲音、再語氣 | `[soft breathy giggle][playful, teasing]もう、また寝坊したの?` |
| 中間有聲音、再換語氣 | `[calm, composed]大丈夫、落ち着いて。[sharp gasp][startled, breathy]……待って、今の音、なに?` |

### 7.2 旁白與朗讀

標籤少：一個語氣定調，加停頓與偶爾的換氣。

| 用途 | 文字 |
| :--- | :--- |
| 平靜旁白 + 停頓 | `[calm, measured narration]その夜、町には雪が降りはじめた。[pause]誰も、まだ気づいていなかった。` |
| 回憶 | `[calm, reflective narrative tone]祖母の家の縁側には、いつも古い風鈴が下がっていた。[soft inhalation]夏が来るたびに、私はあの音を思い出す。` |
| 嚴肅 + 強調片語 | `[serious, composed narrative tone]事件から三年が過ぎた。[brief pause]だが、真相を知る者は、<emphasis>いまだに一人も</emphasis>現れていない。` |
| 緊張、多處停頓 | `[serious, dramatic narration]扉の向こうから、足音が近づいてくる。[long pause]一歩、また一歩。[tense pause]<slow>そして、音は止まった。</slow>` |
| 床邊故事 | `<soft>[calm, gentle narrative tone]むかしむかし、山のふもとの小さな村に、一匹の子ぎつねが住んでいました。[pause]子ぎつねは、毎晩お月さまを見上げるのが大好きでした。</soft>` |
| 沉重 | `[calm, somber narrative tone]手紙は、結局出されないまま、引き出しの奥にしまわれた。[soft exhalation]彼がそれを読むことは、もうない。` |
| 新聞播報 | `[composed, professional newsreading tone]続いて、天気予報です。明日は全国的に晴れますが、[brief pause]北日本では午後から雲が広がる見込みです。` |
| 溫暖介紹 | `[warm, smiling tone]この港町では、毎年春になると、<emphasis>色とりどりの</emphasis>旗が通りを飾ります。[soft inhalation]古くから続く、船乗りたちの祭りの合図です。` |
| 第一人稱：獨白轉旁白 | `[weary, resigned]やれやれ、また面倒なことになった。[soft sighing exhale][calm, measured narration]僕は肩をすくめて、もう一度階段を上りはじめた。` |
| 無標籤（對照用） | `図書館の三階には、誰も借りたことのない本だけを集めた棚がある。司書はそれを、静かな棚と呼んでいた。` |

### 7.3 對話與閒聊

對話型語氣、遲疑、輕笑、`<emphasis>`、`<fast>`。

| 用途 | 文字 |
| :--- | :--- |
| 邊想邊說 | `[thoughtful, conversational]うーん、そうですね、[brief pause]最近はあんまり外食しなくなったんですよ。自分で作るほうが<emphasis>楽しく</emphasis>なってきちゃって。` |
| 講趣事時輕笑 | `[amused, smiling tone]いや、それがね、[breathy chuckle]駅まで行ってから財布を忘れたことに気づいたんですよ。[light chuckle]もう笑うしかなくて。` |
| 快速片語 + 強調 | `[casual, conversational]この前おすすめしてもらった映画、観ましたよ。[soft inhalation]<fast>いやもうほんとに最初の十分で</fast>引き込まれちゃって、<emphasis>めちゃくちゃ</emphasis>良かったです。` |
| 遲疑與填充音 | `[thoughtful, hesitant]それは、えっと、[brief hesitation]なんて言えばいいのかな。[drawn-out thinking hum]うーん、[brief pause]好きというより、落ち着く、に近いかもしれないです。` |
| 禮貌開朗的主持 | `[cheerful, polite, smiling tone]本日はお越しいただき、ありがとうございます。お話を伺えるのを<emphasis>とても</emphasis>楽しみにしていました。` |
| 回顧 + 輕笑 | `[reflective, casual]まあ、若いころは勢いだけでやってたんですよね。[soft breathy chuckle]今思うと、<emphasis>よく続いたな</emphasis>って。` |
| 驚訝大笑 | `[animated, conversational]え、ちょっと待ってください、[laughing]それ本当ですか?[quick breath]<emphasis>全然</emphasis>知らなかった!` |
| 電台風（咂嘴 + 吸氣） | `[calm, conversational]じゃあ、次のお便りを読みますね。[lip smack][audible inhalation]「いつも楽しく聴いています」[brief pause]ありがとうございます。` |

### 7.4 角色演出與情緒

語氣標籤直接寫出情緒，搭配相符的呼吸與聲音。

| 情緒 | 文字 |
| :--- | :--- |
| 喜悅 | `[cheerful and energetic]やったあ!<emphasis>合格</emphasis>だって![breathy giggle]ねえ、信じられる?` |
| 暴怒轉低聲威脅 | `[furious, shouting]<forceful>ふざけるな!</forceful>[sharp inhale][low, menacing]……二度と、その名前を口にするな。` |
| 悲傷哭腔 | `[tearful, trembling]ごめんね……[shaky inhale]ちゃんと、さよならも言えなくて……[choked sob]` |
| 驚訝慌亂 | `[sharp gasp][startled, breathy]えっ、うそ……![flustered, stammering]な、なんでここにいるの?` |
| 害羞 | `[shy, hesitant]あの、これ……[soft inhalation]よかったら、受け取ってほしいな、って。` |
| 恐懼轉耳語 | `[fearful, trembling]だ、誰か……いるの?[shaky inhale]<whisper>お願い、返事をして……</whisper>` |
| 疲憊 | `[long weary sigh][weary, breathy]<slow>はあ、</slow>今日はもう無理……。一歩も動きたくない。` |
| 安靜的決心 | `[serious, composed]わかった。[brief pause][quietly determined]ここから先は、私ひとりで行く。` |
| 得意調侃 | `[playfully smug]ふふん、だから言ったでしょ?[soft breathy giggle]私の勝ちだね。` |
| 掩飾害羞（傲嬌） | `[flustered, defensive]べ、別にあなたのために作ったわけじゃないんだから![flustered, stammering]あ、余っただけ、なんだからね……` |
| 命令 | `[stern, commanding]全員、持ち場につけ。[brief pause]<forceful>これは訓練ではない!</forceful>` |
| 溫柔安撫 | `<soft>[gentle, reassuring]怖かったね。[soft inhalation]もう大丈夫、私がそばにいるから。</soft>` |
| 懷念 | `[wistful, breathy]あのころは、毎日が永遠に続くと思ってた。[soft breathy sigh]……懐かしいな。` |
| 煩躁轉放棄 | `[exasperated]だから、何度言えばわかるの![soft sighing exhale][weary, resigned]……もういい、好きにして。` |
| 大喊後喘氣 | `[shouting]<forceful>いっけええええ!</forceful>[panting][breathless, strained]はあ、はあ……やった、届いた……!` |
| 戲劇化反派 | `[breathy scoff]ふん、[confident, theatrical]面白い。ならば見せてみろ、<forceful>お前の覚悟とやらを!</forceful>` |

### 7.5 一句內切換語氣

新的語氣標籤從它的位置開始生效，常接在停頓或聲音後面。

| 用途 | 文字 |
| :--- | :--- |
| 旁白與台詞來回 | `[calm, measured narration]彼は足を止め、振り返った。[pause][cheerful and animated]「なあ、競争しようぜ!」[pause][calm, measured narration]返事を待たずに、もう走り出していた。` |
| 閒聊突然慌張 | `[casual, conversational]で、その書類なんだけど、[sharp gasp][panicked, breathless]<fast>あっ、待って、提出って今日までじゃない?</fast>` |
| 玩笑轉認真 | `[cheerful and playful]なーんてね、冗談だよ。[pause][serious, hushed tone]……でも、半分は本気。` |
| 憤怒轉哭 | `[furious, shouting]<forceful>どうして黙ってたの!</forceful>[shaky inhale][tearful, trembling]……心配、したんだから。` |
| 忍不住笑場 | `[serious, composed]では、結果を発表します。[brief pause][laughing through speech]……ごめん、だめだ、顔見たら笑っちゃう。` |
| 耳語轉正常 | `<whisper>[hushed, breathy]ねえ、起きてる?</whisper>[pause][gentle, breathy]……なんだ、寝ちゃったのか。` |
| 疲累轉興奮 | `[weary, breathy]もう歩けない……[sharp inhale][cheerful and eager]えっ、アイス買ってくれるの?行く行く!` |
| 第二句稍微堅定 | `[calm, contemplative]確かに、彼の言うことにも一理ある。[soft exhalation][slightly firmer]だが、それでも私は反対だ。` |

### 7.6 非語言聲音

咳嗽、哈欠、清喉嚨在訓練資料中少見，較不穩。

| 聲音 | 文字 |
| :--- | :--- |
| 吸氣 | `[calm, composed]では、[soft inhalation]始めましょうか。` |
| 嘆氣 | `[breathy sigh][weary, resigned]まったく、しょうがないなあ。` |
| 倒抽氣 | `[sharp gasp][startled, breathy]びっくりした……!いつからそこにいたの?` |
| 喘氣 | `[panting][breathless, strained]はあ、はあ……ま、間に合った……[long shaky exhalation]` |
| 咯咯笑 | `[cheerful and playful]えへへ、[soft breathy giggle]ばれちゃった?` |
| 輕笑 | `[amused, smiling]なるほどね。[soft breathy chuckle]君らしい答えだ。` |
| 大笑 | `[laughing]あははっ、[cheerful and animated]なにそれ、おかしすぎる!` |
| 吸鼻子、啜泣 | `[sniffle][tearful, trembling]だって……[sobbing gasp]だって、ほんとに嬉しかったんだもん……` |
| 長停頓 | `[calm, measured narration]答えは、[long pause]<emphasis>ノー</emphasis>だった。` |
| 思考的哼聲 | `[soft thinking hum][thoughtful, casual]そうだなあ、[brief pause]じゃあ、海にしようか。` |
| 哈欠 | `[long breathy yawn][sleepy, breathy]ふわあ……おはよう。もう朝?` |
| 清喉嚨 | `[deliberate throat clear][serious, composed]えー、それでは、開会の挨拶を申し上げます。` |
| 尖叫 | `[high-pitched startled shriek]きゃあっ![shaky gasp][flustered, breathless]む、虫!虫がいる!` |
| 吞口水 | `[tense, hushed]ここが、例の部屋……[audible gulp]本当に、開けるの?` |
| 咳嗽 | `[coughing][weak, breathy]ごほっ、ごほっ……ごめん、ちょっと風邪気味で。` |

### 7.7 範圍標籤

`<soft>`、`<whisper>` 通常包整句；`<emphasis>`、`<stress>` 包一兩個詞；`<slow>`、`<fast>`、`<forceful>` 包一個片語。

| 用途 | 文字 |
| :--- | :--- |
| `<emphasis>` 一個詞 | `[calm, matter-of-fact]締め切りは<emphasis>金曜日</emphasis>です。月曜日ではありません。` |
| `<soft>` 整句 | `<soft>[gentle, breathy]眠れないの?[soft inhalation]じゃあ、少しだけお話ししようか。</soft>` |
| `<whisper>` 整句 | `<whisper>[hushed, breathy]ここだけの話なんだけど、[soft inhale]あの二人、付き合ってるらしいよ。</whisper>` |
| `<slow>` 一個片語 | `[calm, reassuring]いいですか、<slow>ゆっくり、深く、</slow>息を吸ってください。` |
| `<fast>` 一個片語 | `[flustered, breathless]<fast>ごめんごめんごめん、今すぐ行くから!</fast>あと五分だけ待ってて!` |
| `<forceful>` 一句 | `[stern, commanding]何度でも言う。<forceful>絶対に、あきらめるな!</forceful>` |
| `<stress>` 對比的詞 | `[calm, matter-of-fact]私が頼んだのは<stress>赤</stress>で、青じゃないんです。` |
| `<soft>` 只包後半 | `[cheerful and reassuring]よく頑張ったね!<soft>……本当に、えらいよ。</soft>` |
| 巢狀：`<soft>` 內含 `<slow>`、`<emphasis>` | `<soft>[weary, resigned]<slow>全部、もう、</slow>どうでもよくなっちゃった。[soft breathy sigh]<emphasis>ほんの少し</emphasis>だけ、休ませて。</soft>` |
| 巢狀：`<forceful>` 內含 `<fast>`、`<emphasis>` | `[urgent, commanding]<forceful><fast>逃げろ、早く!</fast>橋が<emphasis>落ちる</emphasis>ぞ!</forceful>` |
| 慢與快 | `[drawn-out, realizing]<slow>へえ、そうなんだ。</slow>[quick gasp]<fast>あ、いけない、もう行かなきゃ。</fast>` |
| 耳語轉調侃 | `<whisper>ここだけの話なんだけど、</whisper>[playful, teasing]実はもう知ってたんだ。` |
| 大喊 + 巢狀 | `[alarmed, urgent shouting]<forceful><fast>早く逃げて!</fast></forceful>` |

### 7.8 近距離與耳語（ASMR 類）

`<soft>` 或 `<whisper>` 包整句、breathy 語氣、頻繁換氣。

| 用途 | 文字 |
| :--- | :--- |
| 耳語問候 | `<whisper>[gentle, intimate]こんばんは。[soft inhale]今日も一日、よく頑張りましたね。</whisper>` |
| 掏耳開場 | `<soft>[gentle, breathy]それじゃあ、耳かき、はじめていきますね。[soft inhalation]<slow>力を抜いて、</slow>楽にしていてください。[soft breathy exhale]</soft>` |
| 調侃 | `[soft breathy exhale]<soft>[teasing, breathy]ふふ、くすぐったい?[soft breathy giggle]動いちゃだめだよ。</soft>` |
| 哄睡 + 長停頓 | `<whisper>[tender, breathy]<slow>目を閉じて……[long pause]ゆっくり、息を吐いて……</slow>[soft breathy exhalation]そう、上手。</whisper>` |
| 寵溺 | `<soft>[affectionate, breathy]お疲れさま。[soft inhale]ほら、こっちにおいで。[breathy sigh]頭、なでてあげる。</soft>` |
| 倒數 | `<whisper>[gentle, soothing]<slow>じゅう……きゅう……はち……</slow>[soft inhale]だんだん、まぶたが重くなってきます。</whisper>` |
| 先笑再說 | `[soft breathy giggle]<soft>[playful, teasing, breathy]あれ、顔が赤いよ?[soft inhale]もしかして、照れてるの?</soft>` |
| 剛睡醒 | `<soft>[sleepy, breathy]ん……[soft nasal hum]おはよう。[long breathy yawn]あと五分だけ、このままでいさせて……</soft>` |
| 安慰 | `<soft>[tender, breathy]泣いてもいいんだよ。[soft inhalation]<slow>ずっと、</slow>ここにいるから。[soft breathy sigh]</soft>` |
| 貼耳 | `<whisper>[breathy, intimate]ねえ、聞こえる?[audible breath]こんなに近くで話すの、はじめてだね。[soft breathy giggle]</whisper>` |

### 7.9 長文（30~40 秒）

標籤分散在全文。注意第 9 節：經伺服器切句時，句首語氣標籤不會延續到後面的區塊。

| 用途 | 文字 |
| :--- | :--- |
| 旁白 | `[calm, reflective narrative tone]駅前の時計台は、私が生まれるずっと前から、五分だけ遅れている。[pause]町の人は誰もそれを直そうとしない。待ち合わせには五分遅れて来るのが、この町の礼儀だからだ。[soft inhalation]けれど、あの日だけは違った。[brief pause]<slow>時計は、ぴたりと正しい時刻を指していた。</slow>[long pause][serious, composed narrative tone]そしてその朝、彼女は町からいなくなった。[soft exhalation]鞄ひとつと、<emphasis>書きかけの地図</emphasis>だけを持って。` |
| 脫口秀獨白 | `[casual, conversational]はい、というわけで今週も始まりました。[soft inhalation]いやあ、急に寒くなりましたね。[breathy chuckle]僕、先週まで半袖で過ごしてたんですけど、さすがに昨日、<emphasis>押し入れの奥から</emphasis>こたつを出しました。[brief pause][thoughtful, conversational]で、こたつって、出した瞬間に生活が変わるじゃないですか。[drawn-out thinking hum]なんていうか、[brief pause]<fast>もう全部こたつの中で済ませたくなる</fast>んですよね。[light chuckle][amused, smiling tone]今日の収録も、実はこたつからお届けしています。` |
| 輕聲哄睡 | `<soft>[gentle, breathy]今日は、眠れるまでそばにいますね。[soft inhalation]まずは、肩の力を抜いて。[soft breathy exhale]<slow>吸って……[long pause]吐いて……</slow>[soft breathy sigh]そう、とっても上手です。[pause][tender, breathy]今日あったことは、いったん全部、枕の横に置いておきましょう。[soft inhale]明日の朝、また拾えばいいんですから。[soft breathy giggle]<slow>だんだん、体があたたかくなってきます。</slow>[long pause]おやすみなさい。[soft breathy exhalation]</soft>` |
| 情緒一直變的獨白 | `[cheerful and animated]ねえ聞いて、今日ね、帰り道で<emphasis>すっごく</emphasis>大きな虹を見たの![quick breath]写真撮ろうと思ったんだけど、[flustered, stammering]あ、あれ、スマホ、どこだっけ……[sharp gasp][panicked, breathless]<fast>うそ、ない、ないない!</fast>[shaky inhale][tearful, trembling]どうしよう、あの中に、おばあちゃんとの写真、全部入ってるのに……[sniffle][pause][hesitant]……え?[brief pause]ポケットの、中?[long breathy exhale][flustered and defensive]し、知ってたし!ちょっと確かめただけだもん!` |
| 旁白與台詞交錯 | `[calm, measured narration]老人は、火のそばに腰を下ろすと、ゆっくりと語りはじめた。[pause][weary, breathy]「わしが若いころ、この森には、<emphasis>声を盗む鳥</emphasis>がおってな」[pause][calm, measured narration]子どもたちは顔を見合わせた。[brief pause][curious]「声を盗まれたら、どうなるの?」[pause][serious, hushed tone]<slow>「二度と、自分の名前を呼べなくなる」</slow>[long pause][calm, measured narration]薪がはぜる音だけが、しばらく部屋に残った。[soft exhalation]その夜、誰も、口笛を吹こうとはしなかった。` |

### 7.10 成人向（NSFW）

> 本節含性相關的文字內容，官方將其作為標籤用法的技術文件收錄。

結構與 7.8 相同，差別是呼吸與發聲標籤更密（約 10 秒 5~6 個，幾乎都是聲音），常用描述如 `breathy moan`、`sharp gasp`、`panting`、`wet kissing sound` 都在 tier 1。

| 用途 | 文字 |
| :--- | :--- |
| 邀請 | `<soft>[teasing, breathy]ねえ、どこ見てるの?[soft breathy giggle]……いいよ、もっと近くで見ても。</soft>` |
| 耳邊挑逗 + 親吻聲 | `<whisper>[teasing, intimate]耳、弱いんだ?[soft inhale]じゃあ、もっとしてあげる。[wet kissing sound]</whisper>` |
| 害羞 + 呻吟 | `[shy, breathy]あ、んっ……[sharp gasp]そこ、だめ……[breathy moan][breathy, pleading]声、出ちゃうから……` |
| 猶豫 | `[breathy, flustered]ま、待って……[shaky gasp]まだ、心の準備が……[soft breathy moan]んんっ……` |
| 喘息哀求 | `[breathless, trembling]はあっ、はあっ……[sharp gasp]もう、だめ……[breathy, pleading]<emphasis>お願い</emphasis>、やめないで……[shaky breathy exhale]` |
| 事後 | `<soft>[breathy, exhausted]はあ……はあ……[long breathy exhale]すごかった……[soft breathy giggle]ねえ、もう一回、する?</soft>` |
| 接吻 | `[wet mouth sound]<soft>[breathy, teasing]んっ……[wet kissing sound]ふふ、キスだけで、こんなになっちゃうんだ。[soft breathy giggle]</soft>` |
| 高潮 | `[breathy, trembling, overwhelmed]あっ、あっ、んんっ……![sharp gasp]だめ、もう、<forceful>いっちゃう……っ!</forceful>[high-pitched breathy moan][panting]` |
| 哄誘 | `<whisper>[breathy, coaxing]いい子だから、力を抜いて。[soft inhale]<slow>ゆっくり、ね。</slow>[breathy sigh]そう、上手だよ。</whisper>` |
| 調侃後順從 | `[playful, teasing, breathy]あれ、もう我慢できないの?[soft breathy giggle]<soft>[breathy, intimate]しょうがないなあ……いいよ、おいで。</soft>` |

## 8. 特殊情況

### 8.1 長度與語速

- Duration Predictor 依文字、標籤、聲線、Style caption 決定長度；停頓、事件、`<slow>`／`<fast>` 都會算進去。
- 整體變慢／變快：`--duration-scale`（`1.1`~`1.2` 較放鬆、`0.9` 較快）；伺服器用 `irodori.duration_scale` 或 `speed`。
- 直接指定秒數：`--seconds`。太短會趕或吃字，太長會多出靜音或拉長的音。
- 生成前先看長度（只跑 Duration Predictor，很快）：CLI `--predict-seconds`；伺服器 `POST /v1/audio/speech/duration`，回應會列出每個切句區塊的預測秒數。
- 單次生成上限 60 秒。更長的文字在句界切開，用接續生成（8.3）保持連貫。

### 8.2 文字中的擬聲 vs 事件標籤

| 寫法 | 結果 |
| :--- | :--- |
| `はぁ……` | 唸出「はぁ」 |
| `[breathy sigh]` | 只有嘆氣聲，沒有字 |
| `[long weary sigh][weary, breathy]<slow>はあ、</slow>今日はもう無理……` | 兩者並用：先嘆氣聲，再拖長唸出「はあ」 |

### 8.3 接續生成（continuation）

`--original-text` 要盡量準確，**包含描述既有音訊說法的標籤**。兩段文字直接相接，標點要自己補在第一段結尾或第二段開頭。`--ref-embed` 可與接續生成並用（程式只禁止它和參考音同時給）；下列指令組合尚未實測。

```bash
uv run --no-sync python infer.py \
  --checkpoint ../../AI_models/Irodori-TTS-v5-Small-MF/model.safetensors \
  --codec-repo ../../AI_models/Semantic-DACVAE-Japanese-32dim/weights.pth \
  --ref-embed ../../voices/rushia.step1250.speaker.safetensors \
  --continuation-wav ../../outputs/previous.wav \
  --original-text "[calm, reflective]あの日のことは、今でもよく覚えています。" \
  --text "[pause]駅のホームで、[soft inhalation]彼女は何も言わずに手を振っていました。" \
  --output-wav ../../outputs/continuation.wav
```

- 既有音訊與新音訊共用 60 秒視窗，放不下時只取既有音訊的最後一段；新段最長 59 秒。
- 伺服器的接續請求不會切句。

### 8.4 台詞引號與旁白切換

`「」` 內外各自放語氣標籤即可切換（見 7.5、7.9）。注意：**全文整個被同一對 `「」`、`『』`、`（）`、`【】`、`()` 包住時，正規化會剝掉這對外層括號**（實測：`「[shy]あの……」` → `[shy]あの……`）；句首有標籤時（`[shy]「あの」と言った。`）不會剝。

## 9. 解析與正規化細節（實測）

推論前文字會經過 `normalize_text(text, preserve_tags=True)`：先把所有 `[...]` 與 `<...>` 原樣保護起來，再對其餘文字做替換與 NFKC，最後放回標籤。

| 輸入 | 正規化後 | 說明 |
| :--- | :--- | :--- |
| `[Shy, Breathy]あの～` | `[Shy, Breathy]あのー` | 標籤內容**原樣保留**（不轉小寫，所以要自己寫小寫）；`～`、`〜` 轉 `ー` |
| `［soft breathy giggle］もう？` | `[soft breathy giggle]もう?` | 全形括號經 NFKC 變半形，離線推論仍有效；但**伺服器切句會把它切壞**（見下節），一律用半形 |
| `＜soft＞おやすみ。＜／soft＞` | `<soft>おやすみ。</soft>` | 同上，用半形 |
| `<happy>やった!</happy>` | 原樣 | 不是 7 個範圍標籤之一：不會成為專用 token，被當一般文字切詞，可能被唸出或被忽略 |
| `[n]こんにちは` | 原樣 | 舊版的 `[n]` 換行記號在保留標籤模式下**不會被刪**，會被當成內容為 `n` 的自由標籤；不要用 |
| `？`、`！` | `?`、`!` | 全形問號驚嘆號轉半形，不影響 |
| `.....`、`...` | `……`、`…` | 刪節號統一 |

其他：

- 自由標籤的辨識是「一對方括號、中間沒有其他方括號」，所以不能巢狀（`[[x]]`）。
- 範圍標籤在模型裡是專用 token，大小寫或空白不同（`<Soft>`、`< soft >`）就不是同一個 token。
- 標籤數量沒有上限，但整段文字有 1024 token 上限（`max_text_len`），超過會報錯，不會截斷。

## 10. 伺服器切句與標籤

伺服器（`POST /v1/audio/speech`）預設開啟切句，各區塊**獨立合成**再串接。

切句規則（`_split_text_for_speech`）：

- 只在 `。、，,．.!！?？` 與換行切，且目前區塊的非空白字數要達到 `chunk_min_chars`（**伺服器預設 150**）；標籤不算字數。
- 不會切在半形 `[...]` 裡面（描述可以含逗號）。
- 切點上還開著的範圍標籤，會在本塊尾自動補關閉、下一塊開頭自動補開啟。
- 只剩標籤沒有文字的尾巴（例如句尾的 `[soft breathy giggle]`）併回前一塊。
- **句首的語氣標籤只留在第一塊**，不會延續。

實測（`chunk_min_chars=1`）：

```text
輸入：<soft>[tender, breathy]おかえりなさい。[soft breathy sigh]今日も一日、お疲れさま。ゆっくり休んでね。</soft>
切成：<soft>[tender, breathy]おかえりなさい。</soft>
      <soft>[soft breathy sigh]今日も一日、</soft>
      <soft>お疲れさま。</soft>
      <soft>ゆっくり休んでね。</soft>          ← 後三塊沒有 [tender, breathy]

輸入：［shy, breathy］あの、これ。（全形括號）
切成：［shy,  /  breathy］あの、  /  これ。   ← 標籤被切壞
```

同一段在預設 `chunk_min_chars=150` 下不會被切。

對策（依需求擇一）：

- 長文在每句開頭**重複語氣標籤**。
- 請求加 `"irodori": {"chunking_enabled": false}`，整段一次生成（上限約 60 秒）。
- 不要把 `chunk_min_chars` 或 `first_sentence_chunk_min_chars` 調太小；本專案定案不設 `first_sentence_chunk_min_chars`（理由見 README「部署」）。
- 標籤一律用半形括號。

伺服器請求範例：

```bash
curl http://127.0.0.1:8088/v1/audio/speech -H "Content-Type: application/json" -d '{
  "model": "irodori-tts", "voice": "rushia", "response_format": "wav",
  "input": "[soft breathy giggle][playful, teasing]もう、また寝坊したの?",
  "irodori": {"style_caption": "明るく親しみやすい、快活な話し方。", "chunking_enabled": false}
}' --output out.wav
```

## 11. MF 模型的限制

- **CFG 已蒸餾進權重**：`--cfg-scale-tag`、`--cfg-scale-style`、伺服器的 `cfg_scale_*` 等全部無效。官方疑難排解中「調高 tag／style scale」的建議對本專案不適用。
- **不支援 Voice caption**。
- Style caption、標籤、參考聲線、接續生成、長度選項的用法與 RF 模型相同。
- 要調強弱只能改輸入本身：換更常見的描述（查 tier）、加更明確的語氣詞、在 Style caption 寫得更具體、多加對應事件標籤；或改用 RF 40 步模型（較慢，見 README 實測表）。

## 12. 效果不對時（MF 適用版）

| 症狀 | 試試 |
| :--- | :--- |
| 唸得很平 | 句首加語氣標籤、在該有聲音的地方加事件標籤；加 Style caption |
| 某個標籤沒效果 | 改用更常見的說法（查 `tags.csv` 的 tier）；把事件標籤移到準確位置；換 seed 多生成幾個 |
| 範圍標籤被唸出來或沒作用 | 檢查拼字：只有 7 個、要半形、要有關閉標籤 |
| 用了參考聲線後 Style caption 效果弱 | 加標籤；Style caption 寫得更具體（MF 無法調 speaker CFG） |
| 太快或太慢 | `--duration-scale`，或對該段用 `<slow>`／`<fast>` |
| 吃字、唸錯 | 縮短文字；罕見詞改寫成假名；多生成幾個候選 |
| 經伺服器後只有第一句有情緒 | 見第 10 節：每句重複語氣標籤，或關閉切句 |

生成本身是隨機的：重要的句子用 `--num-candidates N` 一次生成多個、`--seed` 重現。

## 13. 本專案的已知狀態

- 已驗證（記錄在 README「情緒與語氣標籤手冊」）：官方 9 個範例與 2 種 Style caption 用法，用本專案聲線在伺服器上合成，ASR 確認標籤**沒有被唸出來**；`<slow>`／`<fast>` 有改變長度。
- 未驗證：**情緒與語氣是否到位沒有做過人工聽測**，標籤強度要靠耳朵調。
- 推測（未驗證）：官方說明參考音的說法會滲入結果（平穩的參考會把輸出拉向平穩）。本專案的 speaker embedding 是用 neutral 語料訓練的，強烈情緒若出不來，可能與此有關；屆時優先加強標籤與 Style caption 措辭。
