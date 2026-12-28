# Muse からの予約操作

Mac mini で記事を OneDrive に保存した後、Muse のスクリプトから候補を取得し、記事ごとの日時または一定間隔で note 公開を予約します。画面側にも同じ予約が表示されます。

## 接続とキー

接続先は `https://blog-vercel-dun.vercel.app/api/muse`、認証ヘッダーは `Authorization: Bearer <専用キー>` です。専用キーは Vercel の Production 環境変数 `MUSE_API_KEY` と Muse の Secure Vault に同じ値を登録し、チャットやスクリプトには書きません。キーは 32 文字以上必要です。環境変数の変更後は Vercel の再デプロイが必要です。

Muse は Secure Vault から実行時だけ `MUSE_API_KEY` を環境変数としてスクリプトに渡してください。生成済みキーの扱い方や環境変数への受け渡しは Muse の Secure Vault の手順に従います。

## 候補の取得

`GET https://blog-vercel-dun.vercel.app/api/muse?resource=articles&account=blog_main&status=candidate&limit=30`

`account` は `blog_main`、`cookie`、`taishi` のいずれかです。`folderPath` は記事ルート内の対象フォルダで、空欄はルート直下です。サブフォルダは再帰走査しません。返された `folders` から対象フォルダを選び、必要な範囲だけ取得してください。`limit` は最大 100 件です。

`candidate` は、投稿済みフォルダに含まれず、同アカウントの予約・投稿履歴にも存在しない記事です。履歴外で手動公開した記事までは判別できないため、自動予約前に運用側で対象フォルダと公開履歴を確認してください。失敗など判定できない履歴は `needs_review` として候補から除外します。記事の並び順は OneDrive の最終更新日時の新しい順です。

## 記事ごとの予約日時

`POST https://blog-vercel-dun.vercel.app/api/muse?resource=reservations`

本文の例：

```json
{
  "requestId": "muse_20270102_001",
  "noteTarget": "blog_main",
  "folderPath": "",
  "items": [
    {"articleId": "記事ID_A", "publishAt": "2027-01-02T16:43:00+09:00"},
    {"articleId": "記事ID_B", "publishAt": "2027-01-02T17:08:00+09:00"}
  ]
}
```

予約日時には必ずタイムゾーンを含めます。1回の予約は最大 50 件です。`requestId` は予約単位で一意にし、通信エラー後の再送では同じ内容と同じ `requestId` を使ってください。別の内容に再利用するとエラーになります。結果の `success`、`reservations`、`dispatchFailures` を確認し、各 `reservationId` と `publishAt` を保存してください。作成時に結果を受信できなかった場合は、同じ要求を再送します。

## 一定間隔の予約

上記と同じ API に、各記事の `articleId` に加えて開始日時と間隔を渡します。個別の `publishAt` を指定した記事はその時刻が優先されます。

```json
{
  "requestId": "muse_20270102_002",
  "noteTarget": "blog_main",
  "startAt": "2027-01-02T16:43:00+09:00",
  "intervalMinutes": 30,
  "items": [{"articleId": "記事ID_A"}, {"articleId": "記事ID_B"}]
}
```

## 予約確認・取消・検査

- 予約一覧：`GET https://blog-vercel-dun.vercel.app/api/muse?resource=reservations&account=blog_main`。絞り込みには `id` または `requestId` を指定できます。公開後は `publishedUrl`、失敗時は `error` を確認します。
- 取消：`DELETE https://blog-vercel-dun.vercel.app/api/muse?resource=reservations` に `{"reservationId":"予約ID","noteTarget":"blog_main"}` を送信します。投稿処理が始まった予約は取り消せません。
- 本文取得：`GET https://blog-vercel-dun.vercel.app/api/muse?resource=article&account=blog_main&folderPath=対象フォルダ&id=記事ID`。
- 簡易検査：`POST https://blog-vercel-dun.vercel.app/api/muse?resource=dry-run` に `{"articleId":"記事ID","noteTarget":"blog_main","folderPath":""}` を送信します。リンクの存在は検出しますが、リンク切れ・本文品質・生データ混入の完全な判定はできません。

同じ API を使う Python スクリプトは `/Users/user/LocalGit/Blog_Vercel_muse_20261228/scripts/muse_reservations.py`、機械可読仕様は `/Users/user/LocalGit/Blog_Vercel_muse_20261228/docs/muse-openapi.yaml` です。スクリプトの `--help` で引数を確認できます。

予約の一括登録と一覧のまとめ取得を使い、短い間隔での連続取得を避けてください。投稿予定が近い予約では既存の投稿ワークフローが早めに起動します。予約一覧に `queued` と表示された後は、自動取消を受け付けません。
