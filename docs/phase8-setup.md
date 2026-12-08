# Phase 8 手順書: サーバーレスで動かす（Lambda + EventBridge + S3 + CloudFront）

> api と worker を、常駐する ECS タスクではなく Lambda に移し、静的な画面を S3 + CloudFront から配信する。worker は EventBridge から 1分ごとに `run_once()` を 1回だけ呼び出す。
> 先にコンソールの手作業で Lambda・EventBridge・S3・CloudFront を体験し、そのあと CDK とパイプラインに組み込む。
> 仕組みの解説は [phase8-study.md](phase8-study.md)、ZIP 方式や DynamoDB による完全サーバーレスなどは [phase8-appendix.md](phase8-appendix.md)。

## ゴール

- Lambda の関数・イベント・ハンドラー・コールドスタートを説明でき、コンソールで作成・実行できる
- EventBridge のスケジュールで Lambda を定期実行し、常駐 worker との違いを説明できる
- 非公開の S3 バケットから OAC 経由で CloudFront 配信し、API Gateway + Lambda と同じドメインで振り分けられる
- VPC 内の Lambda に NAT ゲートウェイが必要になる理由と、Secrets Manager の読み方を説明できる
- Phase 2〜8 の 1か月稼働コストを比較し、サーバーレス化で下がる費用と残る費用を説明できる

## 環境

| 項目 | 値 |
|---|---|
| リージョン | `ap-southeast-2`（シドニー） |
| 手元 | Docker（Phase 1）、AWS CLI（`aws login --profile study`）、Node.js（`infra/`） |
| イメージの置き場所 | Phase 7 の ECR リポジトリ `statuspage`（`StatuspageRegistry`） |
| コンピューティング | AWS Lambda（コンテナイメージ・ARM64・メモリ 512 MB） |
| 定期実行 | Amazon EventBridge（`rate(1 minute)` → worker Lambda） |
| 入口・配信 | CloudFront（HTTPS・CloudFront Functions で IP 制限）+ S3（OAC）+ API Gateway（HTTP API） |
| ネットワーク | `StatuspageNetwork` の VPC + `StatuspageApp` 内に Lambda 用プライベートサブネットと NAT ゲートウェイ 1個 |
| ログ | CloudWatch Logs（保存は 1週間） |
| CI/CD | Phase 7 のパイプライン `statuspage`（`Source → Test → Build → Deploy`）をそのまま使う |

### 作るもの

| 場所 | もの | 作り方 |
|---|---|---|
| AWS | Lambda 関数 `statuspage-manual-hello`、EventBridge ルール `statuspage-manual-tick` | 手順 2 で手作業 → 手順 4 で消す |
| AWS | S3 バケット `statuspage-manual-<ランダム英数>`、CloudFront ディストリビューション（OAC） | 手順 3 で手作業 → 手順 4 で消す |
| AWS | Lambda 用プライベートサブネット、NAT ゲートウェイ 1個、Lambda（api・worker）、EventBridge ルール、API Gateway（HTTP API）、S3 バケット（静的画面）、CloudFront（OAC・CloudFront Functions）、ロググループ | 手順 5 で CDK（`StatuspageApp` の中身を ECS からサーバーレスに置き換える） |

### Phase 7 から変わるコード

| ファイル | 変わること |
|---|---|
| `app/pyproject.toml`・`app/uv.lock` | `awslambdaric`（Lambda コンテナ用ランタイム）、`mangum`（FastAPI アダプタ）、`boto3`（Secrets Manager 読み取り）を追加 |
| `app/statuspage/config.py` | `DB_SECRET_ID` があるとき、起動時に Secrets Manager から DB パスワードを取得してキャッシュする。`ORIGIN_VERIFY_TOKEN` を読む |
| `app/statuspage/db.py` | Lambda 環境（`AWS_LAMBDA_FUNCTION_NAME` があるとき）は接続プールを最小限（`NullPool` または `pool_size=1`）にする |
| `app/statuspage/api.py` | `ORIGIN_VERIFY_TOKEN` が設定されているとき、`X-Origin-Verify` ヘッダーが一致しないリクエストを `403` で拒否するミドルウェアを追加 |
| `app/statuspage/lambda_handler.py` | 新規。`api_handler`（Mangum で FastAPI をラップ）と `worker_handler`（`init_db()` + `worker.run_once()`） |
| `app/frontend/index.html` | 新規。S3 + CloudFront で配信する静的なステータスページ（`fetch('/api/targets')` で一覧を取得し 30秒ごとに自動更新） |
| `infra/lib/app-stack.ts` | ECS Fargate と ALB をやめ、Lambda 用サブネット + NAT ゲートウェイ、Lambda（api・worker）、EventBridge、API Gateway（HTTP API）、S3 + `BucketDeployment`、CloudFront（OAC + CloudFront Functions）に置き換える |

- `StatuspageNetwork`・`StatuspageDatabase`・`StatuspageRegistry`・`StatuspagePipeline` は Phase 7 のまま変更しない
- `app/Dockerfile` の既定 `CMD`（`uvicorn ...`）はそのまま残す。手元の `docker compose up` も引き続き動く
- デプロイで `-c appVersion=<コミット SHA>` と `-c allowedCidrs=...` を渡す仕組みは Phase 6・7 と同じ

### 費用（目安）

| 場面 | 動いているもの | 料金 |
|---|---|---|
| 手作業（手順 2〜3） | Lambda（VPC 外）・EventBridge・S3・CloudFront（既定ドメイン） | **ほぼ $0**（無料枠内） |
| CDK（手順 5〜8） | NAT ゲートウェイ 1個（約 $0.059 / 時間）、RDS（約 $0.02 / 時間）、Lambda・API Gateway・S3・CloudFront（ほぼ $0） | **約 $0.08 / 時間**（NAT ゲートウェイと RDS が大半） |
| 片付け後（手順 10〜11） | ECR（イメージ保存量）・RDS のストレージ（インスタンス停止） | 月に数十円〜数百円ほど |

- 課金されるものを作る手順（手順 5）の前に、構成と費用をもう一度確かめる
- NAT ゲートウェイは `StatuspageApp` の中にあるため、学習を終えるときの `statuspage-destroy` で忘れずに消す（放置すると 1か月で約 $43 かかる）

---

## 0. 始める前に

> 📖 **先に読む**
> - [study §1 サーバーレスとは](phase8-study.md#1-サーバーレスとは)：全体
>
> 読んだら考える：Phase 7 の api と worker は、1時間のうち実際に処理している時間と待機している時間はどちらが長いか。サーバーレスにすると何の料金が変わるか

1. `git pull` して、`app/statuspage/lambda_handler.py` と `app/frontend/index.html` があることを確認する
2. Docker が動いていることを確認する（`docker version`）
3. Budgets の月次コスト予算と、クレジットの残高を確認する
4. Phase 7 の手順 12 の状態か確認する（`StatuspageApp` がない、RDS が停止）
5. RDS：`statuspage-db` を「開始」し、「利用可能」になるまで待つ（手順 5 から使う）

- [ ] 完了

## 1. ローカルで静的画面とテストを確かめる

> 📖 **先に読む**
> - [study §5 API Gateway（HTTP API）と FastAPI](phase8-study.md#5-api-gatewayhttp-apiと-fastapi)：「FastAPI を Lambda で動かす（Mangum）」
> - [study §6 S3 と CloudFront（静的配信と入口の統合）](phase8-study.md#6-s3-と-cloudfront静的配信と入口の統合)：「静的ファイルと動的 API を分ける」
>
> 読んだら考える：Phase 7 までの `GET /`（Jinja2）と、Phase 8 の `app/frontend/index.html`（S3）では、HTML に監視対象のデータを埋め込む場所（サーバー側・ブラウザ側）がどう変わるか

1. `app/` で pytest を実行し、Lambda ハンドラーや `X-Origin-Verify` のテストを含めて全件通ることを確かめる

```bash
cd app
uv sync --locked
uv run pytest
```

2. `infra/` でテストと synth が認証情報なしで通ることを確かめる

```bash
cd ../infra
npm ci
npm test
npx cdk synth
```

3. [app/frontend/index.html](../app/frontend/index.html) を読み、ブラウザが `fetch('/api/targets')` で API を呼んで表を組み立てる流れを確認する

- [ ] 完了

## 2. コンソールで Lambda と EventBridge を動かす（手作業）

> 📖 **先に読む**
> - [study §2 AWS Lambda の仕組み](phase8-study.md#2-aws-lambda-の仕組み)：全体
> - [study §4 EventBridge（定期実行）](phase8-study.md#4-eventbridge定期実行)：全体
>
> 読んだら考える：Lambda のテスト実行（同期呼び出し）と EventBridge からの定期実行（非同期呼び出し）は、何が違うか

課金：無料枠内（ほぼ $0）。

1. コンソールで「Lambda」→「関数の作成」

| 項目 | 値 |
|---|---|
| 作成方法 | 一から作成 |
| 関数名 | `statuspage-manual-hello` |
| ランタイム | Python 3.13 |
| アーキテクチャ | `arm64` |
| 実行ロール | 基本的な Lambda アクセス権限で新しいロールを作成 |

2. 「コード」タブで、既定の `lambda_function.py` を次の内容に書き換えて「Deploy」する

```python
import datetime
import json


def lambda_handler(event, context):
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    print(f"hello from lambda at {now}, event={json.dumps(event)}")
    return {"statusCode": 200, "time": now}
```

3. 「テスト」タブ → 新しいイベント（名前 `test1`、中身 `{}`）を作成し、「テスト」を2回続けて押す
   - 実行結果のログ（`INIT_START`、`START`、`END`、`REPORT`）を見比べる
4. 関数の画面の上部で「トリガーを追加」→ ソースに **EventBridge (CloudWatch Events)** を選ぶ

| 項目 | 値 |
|---|---|
| ルール | 新規ルールの作成 |
| ルール名 | `statuspage-manual-tick` |
| ルールタイプ | スケジュール式 |
| スケジュール式 | `rate(1 minute)` |

5. 2〜3分ほど待ち、「モニタリング」タブ →「CloudWatch Logs を表示」を開き、1分おきに自動で動いたログを確認する

- トリガーを追加すると、関数の「設定」→「アクセス権限」→「リソースベースのポリシーステートメント」に、EventBridge からの呼び出し許可が自動で付く

考えること：

- 手順 3 の 1回目と 2回目の `REPORT` 行を比べて、`Init Duration` の有無や `Duration` はどう違ったか
- 手順 5 で EventBridge から呼ばれたとき、ログに出た `event` の中身には何が入っていたか

- [ ] 完了

## 3. コンソールで S3 + CloudFront（OAC）を作る（手作業）

> 📖 **先に読む**
> - [study §6 S3 と CloudFront（静的配信と入口の統合）](phase8-study.md#6-s3-と-cloudfront静的配信と入口の統合)：「S3 の非公開と OAC」
>
> 読んだら考える：S3 バケットの「パブリックアクセスをすべてブロック」をオンにしたまま、どうやってブラウザに HTML を届けられるか

課金：無料枠内（ほぼ $0）。

1. コンソールで「S3」→「バケットを作成」
   - バケット名：`statuspage-manual-<英小文字と数字のランダム文字列>`（S3 のバケット名は世界中で一意）
   - リージョン：`ap-southeast-2`
   - パブリックアクセスをすべてブロック：**オンのまま**
2. 作ったバケットに、手元の [app/frontend/index.html](../app/frontend/index.html)（または簡単な `index.html`）をアップロードする
3. バケット内の `index.html` の「オブジェクト URL」をブラウザで開き、アクセス拒否（`AccessDenied`）になることを確かめる
4. コンソールで「CloudFront」→「ディストリビューションを作成」

| 項目 | 値 |
|---|---|
| オリジンドメイン | 手順 1 で作った S3 バケット |
| オリジンアクセス | **Origin access control settings（推奨）** →「コントロール設定を作成」（既定のまま作成） |
| デフォルトルートオブジェクト | `index.html` |
| ウェブアプリケーションファイアウォール（WAF） | セキュリティ保護を有効にしない |

5. 作成直後に画面上部に出る黄色いバナーの「ポリシーをコピー」を押し、S3 バケットの「アクセス許可」→「バケットポリシー」に貼り付けて保存する
6. ディストリビューションのステータスが「デプロイ中」から日時表示に変わるまで数分待ち、「ディストリビューションドメイン名」（`https://xxxx.cloudfront.net`）をブラウザで開く
   - HTTPS でページが表示されること（まだ API がないので一覧はエラー表示でよい）を確かめる

- S3 バケットは非公開のまま、CloudFront のディストリビューションからだけ読める形（OAC）になっている
- CloudFront の画面で「オリジン」→「Origin access」を見ると、作成された OAC を確認できる

- [ ] 完了

## 4. 手作業の片付け

> 📖 **先に読む**
> - [study §7 VPC 内の Lambda とネットワーク](phase8-study.md#7-vpc-内の-lambda-とネットワーク)：全体
>
> 読んだら考える：手順 2 の Lambda は VPC の外にあった。次の手順 5 で RDS に繋ぐ Lambda を VPC の中に入れると、何が新しく必要になるか

手作業で作ったものを、作ったのと逆の順で消す。

1. CloudFront → 手順 3 のディストリビューション →「無効化」→ ステータスが更新されたら「削除」
   - 左メニュー「オリジンアクセス」から、手順 3 で作った OAC も削除する
2. S3 → 手順 3 のバケット →「空にする」→「削除」
3. EventBridge →「ルール」→ `statuspage-manual-tick` を削除（先にターゲットを外してから削除）
4. Lambda → 関数 `statuspage-manual-hello` を削除
5. CloudWatch →「ロググループ」→ `/aws/lambda/statuspage-manual-hello` を削除
6. IAM →「ロール」→ `statuspage-manual-hello-role-xxxx` を削除

- CloudFront の無効化には数分かかる。その間に EventBridge・Lambda・S3 の片付けを進められる
- RDS は手順 5 で使うので、止めない

- [ ] 完了

## 5. CDK とパイプラインに組み込む

> 📖 **先に読む**
> - [study §6 S3 と CloudFront（静的配信と入口の統合）](phase8-study.md#6-s3-と-cloudfront静的配信と入口の統合)：「1つの入口（CloudFront）で 2つのオリジンを振り分ける」「IP アドレス制限とオリジン保護」
> - [study §8 Lambda の権限・秘密・DB 接続](phase8-study.md#8-lambda-の権限秘密db-接続)：全体
> - [study §9 コンテナイメージによる Lambda デプロイ](phase8-study.md#9-コンテナイメージによる-lambda-デプロイ)：全体
>
> 読んだら考える：Phase 7 の `StatuspagePipeline` や `StatuspageRegistry` を作り直さずに Phase 8 の Lambda をデプロイできるのはなぜか

課金：NAT ゲートウェイ 1個 + RDS（合計 約 $0.08 / 時間）。

1. コードを読み、手順 2・3 の手作業や Phase 7 との違いを対応させる

| ファイル | 読むところ |
|---|---|
| `app/statuspage/lambda_handler.py` | `api_handler`（Mangum）と `worker_handler`（`worker.run_once()`） |
| `app/statuspage/config.py` | `DB_SECRET_ID` が渡されたときの Secrets Manager 読み取り |
| `app/statuspage/api.py` | `X-Origin-Verify` ヘッダーの検証ミドルウェア |
| `app/frontend/index.html` | S3 から配られる静的な HTML と `fetch('/api/targets')` |
| `infra/lib/app-stack.ts` | Lambda 用サブネット + NAT ゲートウェイ、Lambda 2つ（コンテナイメージ）、EventBridge ルール、API Gateway（HTTP API）、S3 + `BucketDeployment`、CloudFront（OAC + ビヘイビア + CloudFront Functions + カスタムヘッダー） |

2. パラメータストアの `/statuspage/allowed-cidrs` が、今の自分の IP アドレスか確かめる（Phase 6 手順 4）
3. 「CodePipeline」→ `statuspage` →「変更をリリース」。変数 `CREATE_APP` を `true` にして実行する
   - Build の段で新しい依存（`awslambdaric`・`mangum`・`boto3`）を含むイメージが ECR に push され、Deploy の段で `StatuspageApp` が作られる
4. デプロイが終わったら、CloudFront の URL と API Gateway の直接 URL を調べる

macOS：

```bash
CF_URL=$(aws cloudformation describe-stacks --stack-name StatuspageApp --profile study --query "Stacks[0].Outputs[?OutputKey=='CloudFrontUrl'].OutputValue" --output text)
API_URL=$(aws cloudformation describe-stacks --stack-name StatuspageApp --profile study --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
echo "CloudFront: $CF_URL"
curl -i "$CF_URL/healthz"
curl -i "$API_URL/healthz"
```

Windows（PowerShell）：

```powershell
$cfUrl = aws cloudformation describe-stacks --stack-name StatuspageApp --profile study --query "Stacks[0].Outputs[?OutputKey=='CloudFrontUrl'].OutputValue" --output text
$apiUrl = aws cloudformation describe-stacks --stack-name StatuspageApp --profile study --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text
Write-Output "CloudFront: $cfUrl"
curl.exe -i "$cfUrl/healthz"
curl.exe -i "$apiUrl/healthz"
```

5. ブラウザで `$CF_URL`（`https://xxxx.cloudfront.net/`）を開き、HTTPS でステータスページが表示され、Phase 7 までの監視対象と記録が出ることを確認する
6. コンソールで次のリソースを確認する
   - Lambda：api・worker の 2関数（パッケージタイプ「イメージ」、VPC 設定、環境変数にパスワードの値がないこと）
   - EventBridge：1分ごとのルールが worker Lambda を指していること
   - CloudFront：オリジン 2つ（S3 と API Gateway）、ビヘイビア、関連付けられた CloudFront Function

考えること：

- 手順 4 で `$CF_URL/healthz` と `$API_URL/healthz` の応答はどう違ったか。それはなぜか
- Phase 7 の ECS デプロイと比べて、初回デプロイにかかった時間はどうだったか（CloudFront の作成時間を含む）

- [ ] 完了

## 6. 実験 A：コールドスタートとウォームスタートを観察する

> 📖 **実験のあとに読む**
> - [study §3 コールドスタートとウォームスタート](phase8-study.md#3-コールドスタートとウォームスタート)：全体

予想してから実行する。

1. しばらくアクセスしていない状態（またはデプロイ直後）から、`$CF_URL/api/targets` を続けて 5回叩き、それぞれの応答時間と `X-Served-By` を測る

macOS：

```bash
for i in 1 2 3 4 5; do
  curl -s -o /dev/null -w "#$i code=%{http_code} total=%{time_total}s\n" "$CF_URL/api/targets"
done
```

Windows（PowerShell）：

```powershell
1..5 | ForEach-Object {
  $ms = (Measure-Command { $r = Invoke-WebRequest "$cfUrl/api/targets" }).TotalMilliseconds
  "#$($_) code=$($r.StatusCode) total=$([math]::Round($ms / 1000, 3))s"
}
```

2. CloudWatch →「ロググループ」→ api Lambda のロググループを開き、最新のログストリームで `INIT_START`・`START`・`END`・`REPORT` 行を見る
   - 1回目と 2〜5回目の `Init Duration`・`Duration`・`Billed Duration`・`Max Memory Used` を比べる

考えること：

- 1回目と 2回目以降で、応答時間と `REPORT` 行の中身はどう違ったか
- 2回目以降、Secrets Manager や `init_db()` は毎回やり直されていたか
- 同時アクセスが複数来たり、しばらく放置したあとにアクセスしたりすると何が起きそうか

- [ ] 完了

## 7. 実験 B：EventBridge で 1分ごとに動く worker を観察する

> 📖 **実験のあとに読む**
> - [study §4 EventBridge（定期実行）](phase8-study.md#4-eventbridge定期実行)：全体

予想してから実行する。

1. 3〜5分ほど待ち、CloudWatch →「ロググループ」→ worker Lambda のロググループを開く
2. 1分おきに記録された `START` 〜 `REPORT` を見て、1回あたりの `Duration` と `Billed Duration`、ログに出た監視結果を確認する
3. ブラウザで `$CF_URL` を開き、最終チェック時刻が 1分おきに更新されていることを確かめる
4. （余裕があれば）EventBridge のルールを一時的に「無効化」して 2分待ち、ログが止まることを確認したあと「有効化」に戻す

考えること：

- worker Lambda が 1回の監視で使った実行時間（`Billed Duration`）は何秒（何ミリ秒）だったか。残りの約 59秒は何をしていたか
- 1か月（43,200回）実行したとき、Lambda の無料枠（月 100万回・40万 GB秒）に収まるか計算してみる
- Phase 7 の ECS worker で見た `SIGTERM` の終了ログは、Phase 8 の worker には出るか。なぜか

- [ ] 完了

## 8. 実験 C：フロントと API を変えて自動デプロイする

> 📖 **実験のあとに読む**
> - [study §6 S3 と CloudFront（静的配信と入口の統合）](phase8-study.md#6-s3-と-cloudfront静的配信と入口の統合)：「1つの入口（CloudFront）で 2つのオリジンを振り分ける」

予想してから実行する（Phase 6・7 の自動デプロイ実験と同じ流れ）。

1. ブランチを作り、`app/frontend/index.html` の `<h1>` の文字を変える（例：`Status (Serverless)`）

```bash
git switch -c change-title-serverless
git commit -am "Phase 8: 実験C 静的画面の見出しを変える"
git push -u origin change-title-serverless
```

2. GitHub でプルリクエストを作り、GitHub Actions のテストが通ったらマージする
3. CodePipeline `statuspage` の進み方（Source → Test → Build → Deploy）を見る
4. 終わったら、ブラウザで `$CF_URL` を開き見出しが変わったこと、`curl -s "$CF_URL/healthz"` の `version` が新しいコミット SHA に変わったことを確かめる
5. 手元を `main` に戻してブランチを消す

```bash
git switch main
git pull
git push origin --delete change-title-serverless
git branch -D change-title-serverless
```

考えること：

- Phase 7 の実験 B（ECS ローリング更新）と比べて、Deploy の段の時間はどう変わったか
- `app/frontend/index.html` は S3 にあるのに、ブラウザをすぐ再読み込みしても古いキャッシュが残らず新しい見出しが出たのはなぜか（`BucketDeployment` の設定）
- `/healthz` を続けて叩いたとき、Phase 7 のように古いバージョンと新しいバージョンが長い間混ざることはあったか

- [ ] 完了

## 9. 実験 D：Phase 2〜8 のコストを比較する

> 📖 **実験のあとに読む**
> - [study §10 費用とコスト比較](phase8-study.md#10-費用とコスト比較)：全体

予想してから計算・確認する。

1. AWS コンソールの「Billing and Cost Management」→「Cost Explorer」（または請求ダッシュボード）を開き、ここまでの Phase でどのサービスにいくらかかっているかを確認する
2. 実験 B で実測した worker Lambda の実行時間・メモリ、および Phase 2〜8 の構成を使って、「1か月（730時間）ずっと動かした場合」の概算を比べる

| 構成 | コンピューティング | 入口・ネットワーク | DB | 合計の予想 |
|---|---|---|---|---|
| Phase 2（EC2 1台・SQLite） | | | | |
| Phase 4〜6（ALB + EC2 3台 + RDS） | | | | |
| Phase 7（ALB + ECS Fargate 3タスク + RDS） | | | | |
| Phase 8 本編（CF + API GW + Lambda + NAT + RDS） | | | | |
| 参考（CF + API GW + Lambda + DynamoDB、NAT なし） | | | | |

考えること：

- サーバーレスにしたのに、Phase 8 本編の月額が Phase 7 と大きく変わらない一番の原因はどの 2つのリソースか
- 「完全に 0 円近く」にするには、どの部品を何に変える必要があるか。それにはどんなトレードオフ（書き換えの手間や機能差）があるか

- [ ] 完了

## 10. 毎回の終わりに

> 📖 **先に読む**
> - [study §7 VPC 内の Lambda とネットワーク](phase8-study.md#7-vpc-内の-lambda-とネットワーク)：「なぜ NAT ゲートウェイが必要になるか」
>
> 読んだら考える：Phase 8 で `StatuspageApp` を消し忘れると、Lambda はアクセスがなくても何が課金され続けるか

### 学習を終えるとき

1. 「CodePipeline」→ `statuspage-destroy` →「変更をリリース」。変数 `CONFIRM_DESTROY` を `true` にする
   - NAT ゲートウェイ・Elastic IP・CloudFront・API Gateway・Lambda・S3 バケット（静的画面）がすべて消える
2. RDS：`statuspage-db` を「アクション」→「一時的に停止」（最長 7日）

### 学習を始めるとき

1. 場所が変わったら、パラメータストアの `/statuspage/allowed-cidrs` を更新する
2. RDS：「開始」→「利用可能」になるまで待つ
3. 「CodePipeline」→ `statuspage` →「変更をリリース」。変数 `CREATE_APP` を `true` にする

- NAT ゲートウェイは `StatuspageApp` の中にあるので、`statuspage-destroy` が `Succeeded` になったことと、VPC の「NAT ゲートウェイ」に稼働中のものが残っていないことを毎回確認する
- 1週間以上空けるときは、RDS を停止したままにしない（7日で自動で起動する）

- [ ] 理解した

## 11. Phase 8 の片付け

> 📖 **先に読む**
> - [study §11 ほかの Phase とのつながり](phase8-study.md#11-ほかの-phase-とのつながり)：「この構成の弱点と、解決する Phase」
>
> 読んだら考える：もし夜中に worker Lambda がエラーで失敗し続けていたら、今の構成ではどうやって気づけるか。どう改善できるか

Phase 9（運用・監視）でも、ここまでのスタックとパイプラインを使う。手順 10 の「学習を終えるとき」の状態にしておく。

1. `statuspage-destroy` で `StatuspageApp` を消す（`CONFIRM_DESTROY` を `true`）
2. RDS を停止する
3. 手順 4 の手作業のもの（`statuspage-manual-*` の Lambda・EventBridge・S3・CloudFront・OAC・IAM ロール）と、稼働中の NAT ゲートウェイが残っていないことを確かめる

- `StatuspageRegistry`（ECR の `statuspage`）、`StatuspagePipeline`、接続、パラメータストアの値は残す

- [ ] `StatuspageApp` を削除（NAT ゲートウェイも消えたことを確認）
- [ ] RDS を停止
- [ ] 手作業のものが残っていない
