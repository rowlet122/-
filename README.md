# 掃除当番カレンダー

研究室の平日掃除当番を、メンバーが立候補制で登録・管理するアプリです。

- `artifact/` — Claude Artifact版（Claude.aiアカウントでのログインが必要）
- `public/`, `src/`, `wrangler.toml`, `schema.sql` — Cloudflare Workers + D1版（**アカウント不要**、名前を選ぶだけで使えます）

このREADMEはCloudflare版のデプロイ手順です。

## 必要なもの

- Node.js（ https://nodejs.org からインストール）
- 無料のCloudflareアカウント（ https://dash.cloudflare.com/sign-up ）

## デプロイ手順

リポジトリのルートで実行してください。

```bash
# 1. wrangler (Cloudflareのデプロイツール) をインストール
npm install -g wrangler

# 2. Cloudflareにログイン（ブラウザが開きます）
wrangler login

# 3. データベース(D1)を作成
wrangler d1 create lab-cleaning-roster
```

3のコマンドを実行すると、以下のような出力が出ます。

```
[[d1_databases]]
binding = "DB"
database_name = "lab-cleaning-roster"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

この `database_id` の値をコピーし、`wrangler.toml` の `REPLACE_WITH_YOUR_DATABASE_ID` の部分を書き換えてください。

```bash
# 4. テーブルを作成
wrangler d1 execute lab-cleaning-roster --remote --file=./schema.sql

# 5. デプロイ
wrangler deploy
```

デプロイが終わると `https://lab-cleaning-roster.<あなたのサブドメイン>.workers.dev` のようなURLが発行されます。これを研究室メンバーに共有してください。

## 使い方

1. 初回アクセス時、10人の名前から自分の名前を選びます（端末に自動で記憶され、次回から自動ログイン）。
2. カレンダーから日付をタップし、担当2枠への参加/取消/交代リクエスト/欠席への変更ができます。
3. 日付詳細の「やることリスト」で、その日の掃除内容をチェックできます（「すべてチェック」「すべて解除」ボタンあり）。
4. 下部タブの「統計」で、当月・通算の担当回数を確認できます。
5. 右上の📲ボタンからスマホのホーム画面にアプリとして追加できます（アイコンをタップするだけでブラウザのURLバーなしで開けます）。
6. 右上の⚙️ボタンから、次の期（学期）の期間を設定できます（下記「次の期に切り替える」参照）。

## 廃液処理・溶媒汲み出しの予約（下部タブ「予約」）

予約した人と実際に捨てに行く人が別になりがちで忘れられやすいため、予約内容をその日最初にアプリを開いた人へポップアップで知らせる機能です。

1. 「廃液・付着を予約」または「汲み出しを予約」のチップをタップ
2. 廃液・付着の場合は「付着のみ（15分）」/「廃液・付着（5分）」を選び、品目ごとの個数を＋/−で指定（日付・開始時刻は個別に変更可）。汲み出しの場合は溶媒名と実施日・開始時刻を入力
3. 「この内容で予約する」を押すと、LINEに貼り付けられる文面が自動でクリップボードにコピーされます（念のため、予約一覧の「コピー」ボタンからも手動でコピーできます）。LINEグループを設定済みなら、実施日当日の朝7:00（JST）に自動でグループへ送られます
4. 実施日になると、誰かがアプリを開いた瞬間にその日の予約内容がポップアップで表示されます。実施したら「完了にする」を押すと、以降は全員の画面でポップアップが出なくなります

設定すると、以下のタイミングでLINEやDiscord/Slackに自動通知が届くようになります。**何も設定しなくてもアプリ自体は通常通り動作します。**

- 毎朝7:00（JST）: 本日の担当がまだ1人以下なら通知
- 毎晩19:00（JST）: 明日の担当がまだ1人以下なら通知
- 廃液・付着／汲み出しの予約を作成した直後（グループに加えて、下記「LINEアカウントとの紐付け」を済ませた人全員にも個別メッセージが届きます）
- 交代リクエストが送信された直後（相手個人への個別メッセージ。下記「LINEアカウントとの紐付け」参照）

通知先は以下のどちらか一方を設定してください（両方設定した場合はLINEが優先されます）。

### 方法A: Discord/Slackの Webhook（簡単）

DiscordやSlackのチャンネルで「Incoming Webhook」のURLを発行し、次のコマンドで登録します。

```bash
wrangler secret put NOTIFY_WEBHOOK_URL
```

実行するとURLの入力を求められるので、Webhook URLを貼り付けてEnterを押してください。

### 方法B: LINE Messaging API（グループに通知したい場合）

1. [LINE Developers](https://developers.line.biz/) で Messaging API チャンネルを作成し、「チャンネルアクセストークン」を発行する
2. 作ったLINE公式アカウントを通知したいグループ（またはトーク）に招待する
3. グループのトークID（`LINE_TARGET_ID`）を取得する。LINEにはグループIDを一覧で見る方法がないため、このアプリのWebhook（`/api/line/webhook`）をそのグループに招待した状態で誰かが一言発言すると、アプリ側が記録します。以下で直近10件まで確認できます（`あなたの管理パスワード`は`wrangler secret put ADMIN_PASSWORD`で設定したもの）
   ```bash
   curl -H "x-admin-password: あなたの管理パスワード" https://<your-worker>.workers.dev/api/admin/line-debug
   ```
4. 以下を登録する（複数グループに通知したい場合は、`LINE_TARGET_ID`にカンマ区切りで複数のグループIDを入れられます。例: `Cxxxxxxx1,Cxxxxxxx2`）

```bash
wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
wrangler secret put LINE_TARGET_ID
```

### LINEアカウントとの紐付け（個別メッセージを受け取る）

交代リクエストなど「特定の1人だけに関係する通知」や、廃液・付着/汲み出し予約のリマインドを個人のLINEにもDMで届けたい場合に使う仕組みです。これを受け取るには、各メンバーが一度だけ以下の手順を行う必要があります（Messaging APIの仕組み上、Bot側からは誰にも話しかけられた相手にしかメッセージを送れないため）。

1. 公式アカウント（Botのアカウント）を友だち追加する
2. その公式アカウントとの1対1のトークを開き、**自分の名前（高井・山本など、アプリに表示されているのと同じ表記）をそのまま送信する**
3. 「〇〇さんとして登録しました」と返信が来れば完了

紐付けていない人が交代リクエストの対象になった場合は、個別メッセージは送られません（グループへの代替送信も行いません）。廃液・付着/汲み出し予約のリマインドは、紐付け済みの人全員に個別メッセージとして届きます（こちらはグループへの通知も別途届きます）。

## 通知を許可する（プッシュ通知）

アプリ右上の🔔ボタンから、スマホのOS標準の通知（LINEやDiscordを介さない、アプリ自体からの通知）を許可できます。毎週日曜7:00（JST）に「来週の掃除当番を決めましょう」という通知が届きます。ホーム画面に追加したアプリを一度も開いていなくても、通知自体は届きます。

この機能を有効にするには、初回デプロイ時に以下の追加作業が必要です。

```bash
# 依存ライブラリをインストール（初回のみ）
npm install

# D1に通知購読テーブルを追加
wrangler d1 execute lab-cleaning-roster --remote --file=./schema.sql

# VAPID秘密鍵を登録（この値は変更しないでください。wrangler.tomlの公開鍵と対になっています）
wrangler secret put VAPID_PRIVATE_KEY
```

`VAPID_PRIVATE_KEY` の入力を求められたら、次の値を貼り付けてください。

```
dQ_tbHD2uJjaQNSxD64eAMnIRb-0jP-npdp0AFbqXYE
```

登録できたら `wrangler deploy` してください。

- iPhoneの場合、Safariで直接開いただけでは通知を許可できません。先に📲ボタンでホーム画面に追加し、そのアイコンから開いた状態で🔔ボタンを押してください。
- Androidの場合はブラウザで開いたままでも通知を許可できます。

## 管理機能（次の期に切り替える・アプリ名を変える）

次の学期が始まるときや、代替わりでアプリ名を変えたいとき、コードを書き換えず、アプリの画面から変更できます。

1. 管理パスワードを設定する（まだの場合）

```bash
wrangler secret put ADMIN_PASSWORD
```

2. アプリ右上の⚙️ボタンを開く

- **期間（年度）を変える**: 新しい期間（開始日・終了日・表示名、例「2027年度前期」）を入力して「この期間で切り替える」を押す。これまでの担当記録は消えません。統計の「通算」は新しい開始日以降のみを数えます。
- **アプリ名を変える**: 「アプリ名」欄に新しい名前を入力して「アプリ名を変更する」を押す。タイトルやホーム画面アイコンの名前に反映されます（すでにホーム画面に追加している人は、一度アイコンを削除して追加し直すと新しい名前になります）。

## 更新したいとき

`public/index.html` や `src/worker.js` を編集後、再度下記を実行すれば反映されます（テーブル定義は変更していなければ3は不要です）。

```bash
git pull
npm install
wrangler d1 execute lab-cleaning-roster --remote --file=./schema.sql
wrangler deploy
```

（`package.json` に依存ライブラリが追加されたため、`npm install` が必要になりました。）
