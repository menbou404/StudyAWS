# Phase 8 付録: 使わなかったサーバーレスまわりの仕組み

> Phase 8 では使っていないが、知っておくとよいもの。
> 本編の手順 [phase8-setup.md](phase8-setup.md) と知識まとめ [phase8-study.md](phase8-study.md) を読んだあとに。

この付録では次の 6つをまとめる。

- **A. ZIP パッケージと Lambda レイヤー**：コンテナを使わずに Lambda へコードを載せる
- **B. API Gateway の REST API と Lambda 関数 URL**：HTTP API 以外の入口の選択肢
- **C. DynamoDB と完全サーバーレス**：RDS と NAT ゲートウェイをなくして月額をほぼ $0 にする
- **D. RDS Proxy と接続数の上限**：たくさんの Lambda から安全に RDS へ繋ぐ
- **E. AWS WAF と独自ドメイン**：本番向けの防御と HTTPS 証明書（`us-east-1`）
- **F. 同時実行数の制御とコールドスタート対策**：上限を付ける・常に温めておく

---

## A. ZIP パッケージと Lambda レイヤー

本編では、Phase 7 の ECR とパイプラインのビルド段をそのまま活かすため、コンテナイメージ方式を使った。実務で最もよく使われるのは **ZIP パッケージ**（コードと依存ライブラリを 1つの ZIP に固めてアップロードする方式）。

| | ZIP パッケージ | コンテナイメージ（本編） |
|---|---|---|
| サイズ上限 | 解凍後 250 MB | 最大 10 GB |
| ランタイム管理 | AWS が Python などの更新を自動で行う | ベースイメージの更新を自分でビルドし直す |
| 向いているとき | 小さな関数、依存が少ない Python / Node.js | 大きなライブラリ（画像処理・ML）、ECS と同じイメージを使い回したいとき |
| 手元の再現 | 実行環境の違い（macOS と Amazon Linux のバイナリ差）に注意が必要 | Docker でそのまま再現できる |

**Lambda レイヤー**（Layer）は、複数の関数で共通して使うライブラリ（`psycopg` や `pydantic` など）を別の ZIP として切り出し、関数に重ねて載せる仕組み。関数のコードだけを小さく保てる。

---

## B. API Gateway の REST API と Lambda 関数 URL

Lambda を HTTP で呼ぶ入口は、本編の HTTP API 以外にも 2つある。

| 入口 | 特徴 | 料金の目安 | 向いているとき |
|---|---|---|---|
| **Lambda 関数 URL** | Lambda に直接 1つの HTTPS URL を付ける。API Gateway なし | 無料（Lambda の料金だけ） | パスが単純な単一エンドポイント、Webhook の受け口、CloudFront OAC と組み合わせるとき |
| **API Gateway HTTP API**（本編） | ルーティング・JWT 認証・CORS などの基本機能がそろい、安くて速い | 約 $1 / 100万リクエスト | 多くの Web API |
| **API Gateway REST API** | API キーと使用量プラン、キャッシュ、リクエスト/レスポンス変換、WAF の直接連携、プライベート API | 約 $3.5 / 100万リクエスト | 外部パートナー向けの API 管理や、細かい制御が必要な本番 API |

- Lambda 関数 URL は CloudFront の OAC にも対応しており、関数 URL への直接アクセスを IAM 認証で防ぐ構成も取れる（ただし POST 等のボディ署名に制約があり、FastAPI のような汎用 API には HTTP API が扱いやすい）

---

## C. DynamoDB と完全サーバーレス

本編のコスト比較（[study §10](phase8-study.md#10-費用とコスト比較)）で見たように、Lambda 自体はほぼ無料でも、VPC 内の RDS を残すと **RDS 本体と NAT ゲートウェイの時間課金** が残る。

**Amazon DynamoDB** は、AWS のサーバーレスな NoSQL（キー・バリュー／ドキュメント型）データベース。

| | RDS（PostgreSQL・本編） | DynamoDB |
|---|---|---|
| 置き場所 | VPC の中（プライベートサブネット） | **VPC の外**（AWS の HTTPS API 経由でアクセス） |
| Lambda の VPC 接続 | 必要（→ 外に出るため NAT ゲートウェイが必要） | **不要**（NAT ゲートウェイがいらない） |
| 認証 | ID・パスワード（Secrets Manager） | **IAM ロール**だけ（パスワードの管理が不要） |
| 料金 | インスタンスの起動時間（月 約 $15〜） | 読み書きした量と保存量（オンデマンド・無料枠あり、小規模ならほぼ $0） |
| 得意な検索 | SQL で自由な結合（JOIN）や集計 | あらかじめ決めたキー（パーティションキー・ソートキー）での高速取得 |

死活監視ツールのように「`target_id` ごとに最新の監視結果を時系列で取る」アクセスパターンは、DynamoDB とも相性がよい。一方で、SQL の柔軟な検索や既存アプリの資産を活かす場合は RDS が向いている。

---

## D. RDS Proxy と接続数の上限

従来の常駐サーバー（EC2 や ECS）は台数が数台で固定なので、DB への接続数も予測しやすい。Lambda はリクエストが集中すると同時に何十・何百もの実行環境が起動し、それぞれが RDS に接続を張るため、**RDS の最大接続数（`max_connections`）を使い切ってエラーになる**ことがある。

| 対策 | 仕組み | 料金 |
|---|---|---|
| 接続プールを小さくする（本編） | SQLAlchemy の接続を 1実行環境あたり最小にする | $0 |
| **RDS Proxy** | Lambda と RDS の間に置く AWS 管理の接続プール。数百の Lambda からの接続を束ねて、RDS には少数の接続を使い回す | 時間課金（vCPU 単価 × 稼働時間） |
| **Aurora Serverless v2 / Data API** | 負荷に合わせて DB の容量が自動増減する。Data API なら HTTP 経由で SQL を実行でき、接続プールの管理がいらない | ACU（容量単位）× 時間 |

学習規模のアクセス数では本編の設定で十分だが、本番で Lambda から大量に RDS へ繋ぐときは RDS Proxy が定番になる（[Phase 3 付録 D](phase3-appendix.md#d-rds-proxy)）。

---

## E. AWS WAF と独自ドメイン

### AWS WAF（Web Application Firewall）

本編では固定費を避けるため、CloudFront Functions で自分の IP アドレス以外を拒否した。本番の公開サービスでは、**AWS WAF** を CloudFront に付けて守る。

| できること | 例 |
|---|---|
| マネージドルール | SQL インジェクションや XSS など、よくある攻撃パターンを自動で遮断 |
| レート制限 | 同じ IP アドレスからの短時間の大量アクセス（DoS・総当たり）を遮断 |
| 地理・IP 制限 | 特定の国や IP リストだけ許可・拒否 |

WAF は Web ACL とルールごとに月額の固定費がかかる（月 $6〜 + リクエスト課金）。

### CloudFront の独自ドメインと証明書

本編では CloudFront 既定のドメイン（`https://xxxx.cloudfront.net`）を使った。独自ドメイン（例：`status.example.com`）で HTTPS 配信するには、**ACM 証明書を必ず `us-east-1`（バージニア北部）リージョンで作る**必要がある（CloudFront がグローバルサービスのため）。

新方式の無料プランアカウントでは他リージョンへのリソース作成に制限がかかる場合があるため、本編では既定ドメインを使っている（[Phase 0 study](phase0-study.md)）。

---

## F. 同時実行数の制御とコールドスタート対策

| 機能 | 仕組み | 使い道 | 料金 |
|---|---|---|---|
| **予約済み同時実行数**（Reserved Concurrency） | その関数が同時に動ける最大数を決める（アカウント全体の枠から確保する） | バグや攻撃で Lambda が暴走し、RDS の接続数や料金が跳ね上がるのを防ぐ。`0` にすると関数を緊急停止できる | **無料** |
| **プロビジョンド同時実行数**（Provisioned Concurrency） | 指定した数の実行環境を、あらかじめ初期化して温めた状態で待機させておく | コールドスタートの遅延（数秒）を絶対に避けたい本番 API | **待機中の時間課金がかかる**（常駐に近い費用感） |

コールドスタートを無料で減らす基本の工夫は、**① イメージや依存を小さく保つ、② 初期化処理を軽くする、③ メモリを適切に増やす（CPU も増えるため初期化が速くなる）** の 3つ。

---

## 参考

- [AWS Lambda: ZIP ファイルアーカイブとしての関数のデプロイ](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/python-package.html)
- [AWS Lambda: Lambda レイヤーの仕組み](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/chapter-layers.html)
- [AWS Lambda: Lambda 関数 URL](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/lambda-urls.html)
- [Amazon DynamoDB とは](https://docs.aws.amazon.com/ja_jp/amazondynamodb/latest/developerguide/Introduction.html)
- [Amazon RDS Proxy](https://docs.aws.amazon.com/ja_jp/AmazonRDS/latest/UserGuide/rds-proxy.html)
- [AWS WAF の仕組み](https://docs.aws.amazon.com/ja_jp/waf/latest/developerguide/waf-chapter.html)
- [AWS Lambda: 同時実行数の管理](https://docs.aws.amazon.com/ja_jp/lambda/latest/dg/lambda-concurrency.html)
