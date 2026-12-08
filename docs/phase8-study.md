# Phase 8 知識まとめ: サーバーレスで動かす（Lambda + EventBridge + S3 + CloudFront）

> Phase 8 で出てきた知識を体系的にまとめたもの。手順は [phase8-setup.md](phase8-setup.md)。

## 目次

1. [サーバーレスとは](#1-サーバーレスとは)
2. [AWS Lambda の仕組み](#2-aws-lambda-の仕組み)
3. [コールドスタートとウォームスタート](#3-コールドスタートとウォームスタート)
4. [EventBridge（定期実行）](#4-eventbridge定期実行)
5. [API Gateway（HTTP API）と FastAPI](#5-api-gatewayhttp-apiと-fastapi)
6. [S3 と CloudFront（静的配信と入口の統合）](#6-s3-と-cloudfront静的配信と入口の統合)
7. [VPC 内の Lambda とネットワーク](#7-vpc-内の-lambda-とネットワーク)
8. [Lambda の権限・秘密・DB 接続](#8-lambda-の権限秘密db-接続)
9. [コンテナイメージによる Lambda デプロイ](#9-コンテナイメージによる-lambda-デプロイ)
10. [費用とコスト比較](#10-費用とコスト比較)
11. [ほかの Phase とのつながり](#11-ほかの-phase-とのつながり)
12. [理解度チェック](#12-理解度チェック)

---

## 1. サーバーレスとは

### 常時起動のむだ

Phase 2〜7 では、EC2 や ECS Fargate のタスクを **24時間ずっと動かし続けて** いた。

| 部品 | 実際に働いている時間 | 残りの時間 |
|---|---|---|
| api | リクエストが来た数ミリ秒だけ | ずっと待っている（課金は続く） |
| worker | 60秒のうち 1秒未満（監視の1回分） | 残り約 59秒はずっと寝ている（課金は続く） |

### サーバーレスの考え方

**サーバーレス**（Serverless）は、「サーバーが存在しない」という意味ではなく、**サーバーの管理や待機を AWS に任せ、処理が動いた分だけ課金される** 仕組み。

| 特徴 | 常時起動（EC2 / ECS Fargate） | サーバーレス（Lambda / S3 / CloudFront） |
|---|---|---|
| 動かす単位 | インスタンス・タスク（ずっと動かす） | 関数・リクエスト（来たときだけ動く） |
| 待機中の料金 | かかる（時間課金） | **無料**（実行回数と実行時間だけ） |
| 台数の増減 | Auto Scaling / サービス設定で管理 | リクエスト数に合わせて自動で増減 |
| OS・ミドルウェア | EC2 は自分、Fargate は AWS | AWS に任せる |
| 得意な場面 | 常に一定の負荷がある、長時間処理 | 定期バッチ、アクセスに波がある API |

### Phase 7 からの役割の置き換わり

| Phase 7（ECS Fargate）の役目 | Phase 8（サーバーレス）で代わるもの |
|---|---|
| ALB（入口・振り分け） | **CloudFront**（入口・HTTPS・IP 制限・振り分け）+ **API Gateway** |
| api の Jinja2 画面（`GET /`） | **S3** に置いた静的な HTML/JS を **CloudFront** から配信 |
| api の ECS サービス（2タスク常駐） | **Lambda**（HTTP リクエストが来たときだけ動く） |
| worker の ECS サービス（1タスク常駐・`run_forever`） | **EventBridge**（1分ごとの合図）+ **Lambda**（`run_once` を1回実行） |

---

## 2. AWS Lambda の仕組み

**AWS Lambda** は、イベント（きっかけ）に応じてコードを実行するサービス。

### 関数・ハンドラー・イベント

| 言葉 | 意味 |
|---|---|
| **関数**（Function） | Lambda に登録する処理の単位（このプロジェクトでは `api` と `worker` の2つ） |
| **ハンドラー**（Handler） | 実行が始まるときに Lambda が呼ぶ関数（例：`def handler(event, context):`） |
| **イベント**（Event） | 関数を呼び出したきっかけのデータ（API Gateway からの HTTP リクエスト、EventBridge からの時刻通知など、JSON 形式） |
| **コンテキスト**（Context） | 実行環境の情報（リクエスト ID、残り実行時間など） |
| **トリガー**（Trigger） | 関数を呼び出す仕組み（EventBridge のスケジュール、API Gateway など） |

### 主な設定項目

| 設定 | 意味 | このプロジェクトでの考え方 |
|---|---|---|
| **メモリ** | 128 MB〜10,240 MB。**CPU の強さもメモリに比例して増える** | 512 MB（Python + FastAPI / SQLAlchemy が余裕で動く大きさ） |
| **タイムアウト** | 1回の実行で許される最大時間（最大 15分） | api：30秒、worker：45秒（1分間隔に収める） |
| **アーキテクチャ** | `x86_64` または `arm64`（Graviton2） | `arm64`（手元・CodeBuild・ECR のイメージとそろえ、料金も約2割安い） |
| **同時実行数** | 同じ瞬間に並行して動かせる関数の数 | リクエストごとに自動で増える。必要に応じて上限（予約済み同時実行数）を付けられる |

### 同期呼び出しと非同期呼び出し

| 種類 | 例 | 動き | 失敗したとき |
|---|---|---|---|
| **同期呼び出し** | API Gateway、コンソールのテスト | 呼び出し元が結果（応答）を待つ | エラーをそのまま呼び出し元に返す |
| **非同期呼び出し** | EventBridge のスケジュール | 呼び出し元は渡したらすぐ終わる。Lambda が裏で実行する | 既定で最大2回、自動でリトライする |

---

## 3. コールドスタートとウォームスタート

Lambda はリクエストのたびに毎回まっさらな環境を作るわけではなく、**実行環境（小さなコンテナのような箱）をしばらく残して使い回す**。

| 状態 | 起きること | 応答時間 |
|---|---|---|
| **コールドスタート**（Cold Start） | 新しい実行環境を立ち上げ、コード・ライブラリを読み込み（初期化）、ハンドラーを実行する | 遅い（数百ミリ秒〜数秒） |
| **ウォームスタート**（Warm Start） | すでに立ち上がっている実行環境を再利用し、ハンドラーだけをすぐ実行する | 速い（数ミリ秒〜数十ミリ秒） |

### 初期化フェーズとハンドラーフェーズ

Lambda の実行は大きく2段階に分かれる。

| 段階 | いつ動くか | 書くもの |
|---|---|---|
| **初期化（Init）** | コールドスタートのときだけ 1回 | `import`、DB エンジンの生成、Secrets Manager からの秘密取得・キャッシュ |
| **呼び出し（Invoke）** | リクエスト・イベントのたび | ハンドラー関数の中身（API の応答、`worker.run_once()`） |

- 関数の外（モジュールレベル）に書いた変数や接続は、ウォームスタートのあいだ **次の呼び出しに引き継がれる**
- ただし、実行環境はしばらく使われないといつ消えてもおかしくない。ファイルやメモリに「消えては困るデータ」を保存してはいけない（**ステートレス**に保つ）
- CloudWatch Logs の `REPORT` 行には、次のように2つの時間が出る
  - `Init Duration`：初期化にかかった時間（**コールドスタートのときだけ表示される**）
  - `Duration`：ハンドラーの実行にかかった時間
  - `Billed Duration`：課金対象の時間（1ミリ秒単位。コンテナイメージでは初期化の時間も課金対象）

---

## 4. EventBridge（定期実行）

**Amazon EventBridge** は、AWS のサービスやアプリの間でイベントを受け渡す仕組み。その機能のうち、決まった間隔や時刻に関数を呼ぶのが **スケジュール**（Cron のクラウド版）。

### ルールと Scheduler

| 仕組み | 特徴 |
|---|---|
| **EventBridge ルール**（スケジュール式） | `rate(1 minute)` や `cron(...)` でターゲット（Lambda など）を呼ぶ。CDK の `events.Rule` で簡潔に書ける |
| **EventBridge Scheduler** | タイムゾーン指定（JST など）や1回限りの予約もできる新しい仕組み |

このプロジェクトの worker は「1分ごとに1回動かす」だけなので、`rate(1 minute)` を使う。

| Phase 1〜7 の worker | Phase 8 の worker |
|---|---|
| `run_forever()` が `while` ループで 60秒待ち続ける | ループを持たない。EventBridge が 1分ごとに Lambda を呼ぶ |
| `SIGTERM` を受けて正常終了する処理が必要 | `run_once()` を 1回実行して終わるだけ |
| 待機中も課金される | 動いた 1秒未満の分だけ課金される |

- EventBridge が Lambda を呼ぶには、Lambda 側に **リソースベースポリシー**（「EventBridge から呼ばれてよい」という許可）が必要。コンソールや CDK でターゲットに紐づけると自動で設定される

---

## 5. API Gateway（HTTP API）と FastAPI

Lambda 関数単体には、ふつう HTTP のルーティングやパスごとの整理をする機能はない。HTTP リクエストを受け取り、イベント（JSON）に変換して Lambda に渡し、Lambda の返り値を HTTP レスポンスに戻すのが **Amazon API Gateway**。

### HTTP API と REST API

| | **HTTP API**（このプロジェクト） | REST API |
|---|---|---|
| 料金 | 安い（REST API の約 3分の1） | 高い |
| 遅延 | 少ない | やや多い |
| 機能 | Lambda 連携・JWT 認証・CORS など必要十分 | 使用量プラン（API キー管理）、リクエスト変換、WAF の直接連携など高機能 |

（REST API や Lambda 関数 URL との比較は [付録 B](phase8-appendix.md#b-api-gateway-の-rest-api-と-lambda-関数-url)）

### FastAPI を Lambda で動かす（Mangum）

Phase 1〜7 の `api.py` は FastAPI（ASGI：Python の非同期 Web 規格）で書かれており、普段は `uvicorn` が HTTP リクエストを受け取っている。Lambda には `uvicorn` を常駐させないため、代わりに **Mangum**（アダプタ）を使う。

| 流れ | 動き |
|---|---|
| 1. リクエスト到着 | API Gateway が HTTP リクエストを JSON の `event` にして Lambda に渡す |
| 2. 変換 | **Mangum** が API Gateway の `event` を ASGI のリクエストに変換し、FastAPI（`app`）に渡す |
| 3. 処理 | FastAPI が普段どおりルート（`/api/targets` や `/healthz`）を実行する |
| 4. 返却 | Mangum が FastAPI のレスポンスを API Gateway 用の JSON に戻して返す |

この仕組みにより、Phase 1 から書き続けてきた `app/statuspage/api.py` のエンドポイントをほぼそのまま Lambda で動かせる。

---

## 6. S3 と CloudFront（静的配信と入口の統合）

### 静的ファイルと動的 API を分ける

Phase 1〜7 では、`GET /` の HTML も FastAPI（Jinja2）が毎回サーバー側で作って返していた。Phase 8 では役割を分ける。

| 種類 | 内容 | 置き場所 |
|---|---|---|
| **静的コンテンツ** | HTML・CSS・JavaScript（誰が見ても同じ枠組み） | **S3**（オブジェクトストレージ） |
| **動的 API** | DB を読み書きする JSON API（`/api/targets` など） | **API Gateway + Lambda** |

ブラウザはまず S3 の `index.html` を受け取り、ページ内の JavaScript（`fetch('/api/targets')`）で API を呼んで最新の監視結果を描画する。

### S3 の非公開と OAC

S3 バケットをそのままインターネットに公開する必要はない。

| 仕組み | 役割 |
|---|---|
| **パブリックアクセスをすべてブロック** | S3 バケットへの直接アクセスを完全に禁止する |
| **CloudFront**（CDN：コンテンツ配信ネットワーク） | 世界中のエッジロケーション（利用者に近い拠点）からコンテンツを高速に配信する |
| **OAC**（Origin Access Control） | 「この CloudFront ディストリビューションからのアクセスだけ」を S3 バケットポリシーで許可する仕組み |

- 利用者は CloudFront の URL（`https://xxxx.cloudfront.net`）に **HTTPS** でアクセスする（既定ドメインなら ACM 証明書を自分で作らずに HTTPS になる）
- 独自ドメインを使う場合は `us-east-1` に証明書が必要になる（[付録 E](phase8-appendix.md#e-aws-waf-と独自ドメイン)）

### 1つの入口（CloudFront）で 2つのオリジンを振り分ける

CloudFront の **ビヘイビア**（パスごとのルール）を使うと、1つのドメインの後ろに S3 と API Gateway の両方を置ける。

| パス（ビヘイビア） | オリジン（転送先） | キャッシュ |
|---|---|---|
| `/api/*`、`/healthz`、`/docs`、`/openapi.json` | **API Gateway（HTTP API）** | 無効（`CACHING_DISABLED`：常に最新の DB 結果を返す） |
| 既定（`/*`、`index.html`） | **S3 バケット**（OAC 経由） | 有効（静的ファイルなのでエッジでキャッシュする） |

- フロント（`/`）と API（`/api/*`）が **同じドメイン（同一オリジン）** になるため、ブラウザの **CORS**（異なるドメイン間の通信制限）に引っかからずに `fetch('/api/targets')` できる
- S3 の `index.html` を更新したとき、CloudFront に古いキャッシュが残ることがある。デプロイ時に **キャッシュの無効化**（Invalidation：`/*`）を行うと、すぐ新しいファイルが配られる

### IP アドレス制限とオリジン保護

Phase 4〜7 では ALB のセキュリティグループで自分の IP アドレス（`allowedCidrs`）だけに絞っていた。CloudFront にはセキュリティグループを付けられないため、次の2段で守る。

| 守る場所 | 仕組み | 役割 |
|---|---|---|
| CloudFront の入口 | **CloudFront Functions** | リクエストがエッジに届いた瞬間に送信元 IP（`event.viewer.ip`）を確認し、`allowedCidrs` 以外を `403 Forbidden` で拒否する（無料枠が大きく、固定費なし） |
| API Gateway の直叩き防止 | **カスタムヘッダー**（`X-Origin-Verify`） | CloudFront から API Gateway へ送るときだけ秘密の合言葉ヘッダーを付け、api Lambda 側で一致を確認する（API Gateway の URL を直接叩かれても `403` で拒否） |

（本番でより高度な防御をする場合は **AWS WAF** を使う。[付録 E](phase8-appendix.md#e-aws-waf-と独自ドメイン)）

---

## 7. VPC 内の Lambda とネットワーク

### VPC Lambda の大切なルール

Lambda 関数は、既定では **AWS が管理する VPC の外** で動く。VPC の外ならインターネットへ自由に出られるが、プライベートサブネットにある RDS（`statuspage-db`）には届かない。

RDS に繋ぐには Lambda を **VPC に接続（VPC Lambda）** する必要がある。ここで Phase 7 の ECS Fargate との決定的な違いが出る。

| | ECS Fargate（Phase 7） | VPC 内の Lambda（Phase 8） |
|---|---|---|
| パブリック IP を付けられるか | 付けられる（`assignPublicIp: true`） | **付けられない**（AWS の仕様） |
| パブリックサブネットに置くと | IGW 経由で外に出られる | パブリック IP がないため **外に出られない** |
| 外に出るために必要なもの | なし（パブリック IP のみ） | **NAT ゲートウェイ**（プライベートサブネットから外へ出る出口） |

### なぜ NAT ゲートウェイが必要になるか

このプロジェクトの Lambda 関数は、VPC の中と外の両方にアクセスする必要がある。

| 通信先 | 場所 | 誰が使うか |
|---|---|---|
| RDS（`statuspage-db`、5432 番） | VPC の中（プライベートサブネット） | api・worker |
| Secrets Manager（`statuspage/db-app`） | VPC の外 | api・worker（起動時に DB パスワードを読む） |
| 監視対象 URL（`https://example.com/` など） | VPC の外（インターネット） | worker |

そこで、Phase 8 の `StatuspageApp` の中に **Lambda 用のプライベートサブネット** と **NAT ゲートウェイ（1個）** を置き、`0.0.0.0/0` を NAT ゲートウェイへ向ける。

- **既存の `StatuspageNetwork` に NAT ゲートウェイを置かない理由**：`StatuspageNetwork` はずっと残すスタックなので、そこに NAT を置くと使っていない間も 24時間課金され続ける（月 約 $43）。`StatuspageApp` に置けば、学習を終えるときの `statuspage-destroy` で NAT ごと消えて待機費が 0 になる
- **セキュリティグループ**：Lambda 用の SG（`lambda`）を作り、インバウンドは空・アウトバウンドはすべて許可する。DB の SG には `lambda` の SG からの 5432 番だけを許可する（Phase 7 の `web`・`worker` と同じ一方向参照）

---

## 8. Lambda の権限・秘密・DB 接続

### 実行ロール（Execution Role）

ECS では「タスク実行ロール」と「タスクロール」の 2つに分かれていたが、Lambda では **実行ロール（Execution Role）の 1つ** にまとまる。

| 許可する権限 | 使い道 |
|---|---|
| CloudWatch Logs への書き込み（`logs:CreateLogGroup` 等） | 関数の標準出力と `REPORT` ログを残す |
| VPC 用の ENI 管理（`AWSLambdaVPCAccessExecutionRole`） | VPC のプライベートサブネットに ENI を付けて RDS に繋ぐ |
| `secretsmanager:GetSecretValue`（`statuspage/db-app` だけ） | コールドスタート時に DB パスワードを読む |

### 秘密（DB パスワード）の渡し方

ECS のタスク定義には `secrets`（起動時に ECS が Secrets Manager から読んで環境変数へ入れる機能）があったが、**Lambda の環境変数にはその機能がない**。

| 方法 | 仕組み | 安全性・特徴 |
|---|---|---|
| 環境変数に直接書く | パスワードの値を Lambda の設定に書く | コンソールや CloudFormation から値が見えてしまうため避ける |
| **起動時にコードから読む**（このプロジェクト） | 環境変数にはシークレット名（`DB_SECRET_ID=statuspage/db-app`）だけを渡し、コールドスタート時に `boto3` で値を取得してメモリにキャッシュする | 設定に値が残らない。ウォームスタートではキャッシュを使うので API 呼び出しも増えない |

### DB 接続の注意点（接続プールと RDS Proxy）

Lambda はアクセスが増えると同時に何十・何百もの実行環境が立ち上がる。それぞれの実行環境が大きな接続プールを持つと、小さな RDS（`db.t4g.micro` は最大接続数が約 80〜100）の上限をすぐに使い切ってしまう。

- このプロジェクトの Lambda 環境では、接続数を抑えるため **SQLAlchemy の接続プールを最小にする**（または接続ごとに閉じる `NullPool` を使う）
- 本番環境で大量の Lambda から RDS に繋ぐときは、間に **RDS Proxy** を置いて接続をまとめる（[Phase 3 付録 D](phase3-appendix.md#d-rds-proxy)、[付録 D](phase8-appendix.md#d-rds-proxy-と接続数の上限)）

---

## 9. コンテナイメージによる Lambda デプロイ

Lambda にコードを載せる方法は **2種類** ある。

| 方式 | サイズ上限 | 特徴 |
|---|---|---|
| **ZIP パッケージ** | 解凍後 250 MB | 定番。依存ライブラリが少ない関数に向く（[付録 A](phase8-appendix.md#a-zip-パッケージと-lambda-レイヤー)） |
| **コンテナイメージ**（このプロジェクト） | 最大 10 GB | ECR のイメージをそのまま使える。手元・ECS・Lambda で同じ環境を保てる |

### Phase 7 のイメージとパイプラインをそのまま活かす

Phase 7 で作った `StatuspageRegistry`（ECR の `statuspage`）と `StatuspagePipeline`（`Source → Test → Build → Deploy`）をそのまま使える。

- `app/Dockerfile` の既定の `CMD` は `uvicorn ...` のまま残す（手元の `docker compose` と互換性を保つ）
- Python の依存に `awslambdaric`（Lambda のランタイムと通信する小さなライブラリ）と `mangum` を足す
- Lambda の関数設定側で **エントリーポイントとコマンドだけを上書き** する（Phase 7 の worker でコマンドを上書きしたのと同じ考え方）

| Lambda 関数 | イメージ | エントリーポイント | コマンド（ハンドラー） |
|---|---|---|---|
| api | `statuspage:<コミット SHA>` | `python -m awslambdaric` | `statuspage.lambda_handler.api_handler` |
| worker | `statuspage:<コミット SHA>` | `python -m awslambdaric` | `statuspage.lambda_handler.worker_handler` |

---

## 10. 費用とコスト比較

### Phase 8 でかかる料金の部品

| サービス | 課金の仕組み | 学習規模での目安 |
|---|---|---|
| **Lambda** | 呼び出し回数 + メモリ × 実行時間（無料枠：月 100万回・40万 GB秒） | ほぼ **$0**（1分おきの worker でも月 約 4.3万回） |
| **EventBridge** | スケジュールルールによる Lambda 呼び出し | **$0** |
| **API Gateway（HTTP API）** | リクエスト数（100万回あたり約 $1） | ほぼ **$0** |
| **S3 + CloudFront** | 保存量・転送量（CloudFront は毎月 1TB・1,000万回まで無料枠） | ほぼ **$0** |
| **CloudFront Functions** | 呼び出し回数（月 200万回まで無料枠） | **$0** |
| **NAT ゲートウェイ** | 置いている時間（約 $0.059 / 時間）+ 通信量 | 24時間置くと **月 約 $43**（毎回消せば 2時間で約 $0.12） |
| **RDS（`db.t4g.micro`）** | 起動している時間 + ストレージ | 24時間動かすと **月 約 $15〜20** |

### Phase 2〜8 の 24時間稼働コスト比較（目安・`ap-southeast-2`）

「もし学習ではなく、1か月（730時間）ずっと動かし続けたらどうなるか」を比べる。

| Phase | 構成 | コンピューティング | 入口・ネットワーク | DB | 合計目安（月額） |
|---|---|---|---|---|---|
| 2 | EC2 1台（SQLite） | 約 $6（`t4g.micro`） | パブリック IP 約 $3.6 | $0 | **約 $10** |
| 4〜6 | ALB + EC2 3台 + RDS | 約 $18（3台） | ALB 約 $20 + IP 3個 約 $11 | RDS 約 $16 | **約 $65** |
| 7 | ALB + ECS Fargate 3タスク + RDS | 約 $18（3タスク） | ALB 約 $20 + IP 3個 約 $11 | RDS 約 $16 | **約 $65** |
| **8（本編）** | **CloudFront + API GW + Lambda + NAT + RDS** | **ほぼ $0** | **NAT 約 $43**（CF/APIGW ほぼ $0） | **RDS 約 $16** | **約 $59** |
| 8（参考） | CloudFront + API GW + Lambda + **DynamoDB**（NAT なし） | **ほぼ $0** | **ほぼ $0**（VPC 不要） | **ほぼ $0**（無料枠内） | **ほぼ $0〜1** |

### この比較から分かる大切な教訓

- **アプリ（計算）を Lambda に変えただけで、コンピューティング代と ALB 代はほぼ $0 になった**
- しかし、**VPC 内の RDS を残したために「RDS の時間課金」と「VPC Lambda が外に出るための NAT ゲートウェイ代」が大きく残る**
- サーバーレスの費用メリットを最大限に引き出すには、**DB やネットワークまで含めてサーバーレス（DynamoDB など、VPC 不要のサービス）にそろえる**必要がある（[付録 C](phase8-appendix.md#c-dynamodb-と完全サーバーレス)）

---

## 11. ほかの Phase とのつながり

### Phase 7 から何が置き換わったか

| Phase 7（ECS Fargate） | Phase 8（サーバーレス） |
|---|---|
| ALB（HTTP、SG で IP 制限） | CloudFront（HTTPS、CloudFront Functions で IP 制限）+ API Gateway |
| FastAPI が HTML（Jinja2）を毎回生成 | 静的 HTML/JS を S3 + CloudFront から配信し、ブラウザが `/api/targets` を呼ぶ |
| api タスク 2個常駐 | api Lambda（リクエスト時だけ起動、Mangum で FastAPI を実行） |
| worker タスク 1個常駐（`run_forever`） | EventBridge（1分ごと）+ worker Lambda（`run_once` を 1回実行） |
| タスクのパブリック IP で外に出る | VPC 内 Lambda はパブリック IP を持てないため NAT ゲートウェイ経由 |
| ECS の `secrets` でパスワード注入 | Lambda の起動時に `boto3` で Secrets Manager から取得・キャッシュ |

### この構成の弱点と、解決する Phase

| 弱点 | 解決 | Phase |
|---|---|---|
| Lambda がエラーを出しても、自分からログを見に行かないと気づけない | CloudWatch のメトリクス・アラーム・ダッシュボードで監視し、異常時に通知する | 9 |
| RDS と NAT ゲートウェイに時間課金が残る | DB を DynamoDB に変えて VPC 不要にする（構成の比較として理解する） | 8 付録 C |

---

## 12. 理解度チェック

答えは自分で考えてから開く。

<details>
<summary>Q1. Phase 7 の ECS Fargate と比べて、worker を EventBridge + Lambda に変えると何が改善される？</summary>

worker は 60秒のうち 1秒未満しか働いておらず、残りの約 59秒は待機していた。EventBridge + Lambda にすると、1分ごとに `run_once()` を 1回だけ実行してすぐ終わるため、待機中のコンピューティング料金がかからなくなる。常駐プロセスの監視や `SIGTERM` の待機ループも不要になる。
</details>

<details>
<summary>Q2. Lambda の「コールドスタート」と「ウォームスタート」の違いは？ なぜ DB 接続や秘密の取得はハンドラーの外（初期化）で行うのがよい？</summary>

コールドスタートは新しい実行環境を立ち上げてコードやライブラリを読み込む初回実行（遅い）、ウォームスタートは既存の実行環境を使い回してハンドラーだけを実行する 2回目以降（速い）。初期化で DB エンジンや Secrets Manager の値をキャッシュしておけば、ウォームスタートのたびに読み込み直さずに済み、応答が速くなり API 呼び出し回数も減らせる。
</details>

<details>
<summary>Q3. CloudWatch Logs の `REPORT` 行を見ると、コールドスタートとウォームスタートをどう見分けられる？</summary>

コールドスタートの実行ログにだけ `Init Duration`（初期化にかかった時間）が表示される。ウォームスタートでは `Init Duration` が出ず、`Duration` だけになる。
</details>

<details>
<summary>Q4. 静的な `index.html` を S3 に置き、S3 を非公開のまま CloudFront から配信する仕組みを何と呼ぶ？ フロントと API を同じ CloudFront の後ろに置くメリットは？</summary>

S3 を非公開のまま特定の CloudFront からだけ読めるようにする仕組みを **OAC（Origin Access Control）** と呼ぶ。フロント（S3）と API（API Gateway）を同じ CloudFront のドメインの後ろに置くと同一オリジンになり、CORS の設定やエラーを避けられる。また既定ドメインで自動的に HTTPS になり、入口の IP 制限も 1か所（CloudFront Functions）にまとめられる。
</details>

<details>
<summary>Q5. Phase 7 の ECS タスクは NAT ゲートウェイなしで ECR や外部 URL にアクセスできたのに、Phase 8 の VPC 内 Lambda では NAT ゲートウェイが必要になるのはなぜ？</summary>

ECS Fargate のタスクはパブリックサブネットに置いてパブリック IP を付けられるため、インターネットゲートウェイを通って外に出られた。一方、VPC に接続した Lambda はパブリック IP を持てない仕様なので、プライベートサブネットから NAT ゲートウェイ経由で外に出る必要がある。
</details>

<details>
<summary>Q6. Phase 8 で NAT ゲートウェイを `StatuspageNetwork` ではなく `StatuspageApp` に置くのはなぜ？</summary>

`StatuspageNetwork` はずっと残すスタックなので、そこに NAT ゲートウェイを置くと学習していない間も 24時間課金され続ける（月 約 $43）。毎回削除する `StatuspageApp` に置けば、学習終了時の `statuspage-destroy` で NAT ゲートウェイも一緒に消え、待機コストを 0 にできる。
</details>

<details>
<summary>Q7. ECS では `secrets` でパスワードを渡していたのに、Lambda では起動時にコードから Secrets Manager を読むのはなぜ？</summary>

ECS のタスク定義には Secrets Manager から値を取得して環境変数へ自動注入する `secrets` 機能があるが、Lambda の環境変数にはその仕組みがないため。パスワードの値を環境変数に直接書くと設定画面から見えてしまうので、シークレット名だけを環境変数で渡し、実行ロールの権限で起動時に読み込んでキャッシュする。
</details>

<details>
<summary>Q8. このプロジェクトで FastAPI（`api.py`）のコードを大きく書き換えずに Lambda で動かせるのは、どのライブラリの働き？</summary>

**Mangum**。API Gateway から渡される JSON のイベントを ASGI（FastAPI が理解する形式）に変換し、FastAPI のレスポンスを API Gateway 用の形式に戻すアダプタとして働く。
</details>

<details>
<summary>Q9. Phase 8 でアプリをサーバーレス化したのに、24時間稼働の月額コストが Phase 7 と大きく変わらないのはなぜ？ 本当に月額をほぼ $0 にするには何を変える必要がある？</summary>

コンピューティング（Lambda）と入口（CloudFront・API Gateway）はほぼ $0 になったが、VPC 内の RDS を残したことで「RDS の時間課金」と「VPC Lambda が外に出るための NAT ゲートウェイの時間課金」が大きく残るため。月額をほぼ $0 に近づけるには、DB も DynamoDB のような VPC 不要のサーバーレス DB に変え、RDS と NAT ゲートウェイをなくす必要がある。
</details>

<details>
<summary>Q10. CloudFront の入口に CloudFront Functions で IP 制限を付けただけでは不十分な理由は？ このプロジェクトではどう防いでいる？</summary>

API Gateway にも直接アクセスできる公開 URL があるため、CloudFront を通らずに直接 API Gateway を叩かれると IP 制限を迂回されてしまう。このプロジェクトでは、CloudFront から API Gateway へ転送するときだけ秘密のカスタムヘッダー（`X-Origin-Verify`）を付け、api Lambda 側で一致しないリクエストを `403` で拒否して防いでいる。
</details>

---

## 参考

- [AWS Lambda 開発者ガイド: AWS Lambda とは](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/welcome.html)
- [AWS Lambda: 実行環境のライフサイクル](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/lambda-runtime-environment.html)
- [AWS Lambda: コンテナイメージとしての Lambda 関数の作成](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/images-create.html)
- [AWS Lambda: VPC 内のリソースへのアウトバウンドネットワークの接続](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/configuration-vpc.html)
- [Amazon EventBridge: スケジュールされたルール](https://docs.aws.amazon.com/ja_jp/eventbridge/latest/userguide/eb-create-rule-schedule.html)
- [Amazon API Gateway: HTTP API と REST API の選択](https://docs.aws.amazon.com/ja_jp/apigateway/latest/developerguide/http-api-vs-rest.html)
- [Amazon CloudFront: オリジンアクセスコントロール（OAC）を使用して S3 オリジンへのアクセスを制限する](https://docs.aws.amazon.com/ja_jp/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html)
- [Amazon CloudFront: CloudFront Functions](https://docs.aws.amazon.com/ja_jp/AmazonCloudFront/latest/DeveloperGuide/cloudfront-functions.html)
- [AWS Lambda の料金](https://aws.amazon.com/jp/lambda/pricing/)
- [Amazon VPC の料金（NAT ゲートウェイ）](https://aws.amazon.com/jp/vpc/pricing/)
