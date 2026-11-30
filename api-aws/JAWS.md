# ジョーズくん連携（MGダッシュボードのデータ）

ジョーズくんの外部APIから、1時間ごとにデータを取ってS3に保存します。
鍵はこのLambdaの環境変数にだけ入れます。ブラウザやGitHubには出しません。

## 仕組み
```
ジョーズくん外部API  ←(1時間ごと・Bearer 鍵)─  Lambda  →  S3 jaws/latest.json
                                                  ↑
             KPIダッシュボード（管理者のブラウザ・WRITE_TOKEN）
```
- **定期取得**：EventBridgeが1時間ごとにLambdaを呼び、`jaws/latest.json` と `jaws/history/日付_時.json` に保存します。
- **読み取り**：管理者のダッシュボードだけが、WRITE_TOKENでLambdaに頼んで読みます。READ_TOKENでは読めません（生徒名・担当MG名が入っているため）。
- **生徒の結び付け**：`managementId`（SnsClubの管理ID）→ 空の生徒は `id`（ジョーズのID）。名前では結び付けない（途中で変わる・同じ名前の人がいるため）。担当MGは `mgId`。
- **本番URL**：`GET https://app.levela.co.jp/advances-course-task/api/external/v1/dashboard`（`Authorization: Bearer 鍵`）。200ならOK、401は鍵か `Bearer ` の付け方が違う。

## 1. 鍵を作る（大河さん）
```
KEY="jaws_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
echo "$KEY"                               # 鍵。下の手順2でだけ使う。人に送らない
printf %s "$KEY" | shasum -a 256          # 64桁のハッシュ。これだけをジョーズくん側に送る
```

## 2. AWSに上げる（AWSを管理している人）
いつもと同じ `sam deploy` に、鍵を1つ足すだけです。
```
sam build && sam deploy --parameter-overrides \
  ReadToken=… WriteToken=… SalesApiKey=… \
  JawsApiKey=jaws_……
```
- Lambdaのタイムアウトは120秒に延ばしています（ジョーズくん側が十数秒かかることがあるため）。
- 1時間ごとの取得は、デプロイと同時に自動で始まります。

## 3. 動いているか確かめる
- **手動で1回取る**：AWSのLambdaコンソールで「テスト」に `{"jaws":"refresh"}` を入れて実行 → `{"ok":true,...}` が返ればOK。
- **ダッシュボード**：管理者モードで開くと、ブラウザのコンソールに「[ジョーズくん] 生徒◯名／MG◯名」と出ます。

## うまくいかないとき
| 表示 | 対処 |
|---|---|
| `JAWS_API_KEY が未設定です` | 手順2で `JawsApiKey` を入れてデプロイし直す |
| `status:401` / `403` | ジョーズくん側にハッシュがまだ登録されていない、または鍵が違う |
| `90秒以内に返りませんでした` | ジョーズくん側が混んでいる。次の1時間後の取得を待つ |
| `status:404` | ジョーズくん側の本番公開（PR #27のマージ）がまだ |
