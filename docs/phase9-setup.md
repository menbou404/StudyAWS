# Phase 9 手順書: 運用と監視（CloudWatch のログ・メトリクス・アラーム・SNS）

> Phase 8 のサーバーレス構成に「異常を自動で検知してメール通知する仕組み」と「障害時に 1枚で全体を見渡すダッシュボード」「検索しやすい構造化ログ（JSON）」を足す。
> 先にコンソールの手作業で SNS 通知・CloudWatch アラーム・ダッシュボードを体験し、そのあと CDK とパイプラインに組み込む。
> 仕組みの解説は [phase9-study.md](phase9-study.md)、X-Ray や Synthetics・Slack 通知などは [phase9-appendix.md](phase9-appendix.md)。

## ゴール

- テキストログを構造化ログ（JSON）に整え、CloudWatch Logs Insights で検索・集計できる
- CloudWatch Logs のメトリクスフィルターで、アプリのログからカスタムメトリクスを作れる
- CloudWatch アラームと SNS（メール通知）を組み合わせ、エラー発報と復旧通知を受け取れる
- 「データ不足の扱い（`NOT_BREACHING` と `BREACHING`）」を使い分け、監視ツール自身の停止を検知できる
- CloudWatch ダッシュボードを CDK でコード化し、「通知 → ダッシュボード → Logs Insights」の順で障害を調査できる

## 環境

| 項目 | 値 |
|---|---|
| リージョン | `ap-southeast-2`（シドニー） |
| 構成の土台 | Phase 8 のサーバーレス版 `StatuspageApp`（Lambda・EventBridge・API Gateway・S3・CloudFront・NAT・RDS） |
| 通知先 | SNS トピック `statuspage-alerts`（手作業で作成し、ARN をパラメータストア `/statuspage/alert-topic-arn` に保存） |
| 監視リソース | メトリクスフィルター 2個、CloudWatch アラーム 4個、CloudWatch ダッシュボード 1個（すべて `StatuspageApp` に配置） |
| CI/CD | Phase 7・8 のパイプライン `statuspage` をそのまま使う |

### 作るもの

| 場所 | もの | 作り方 |
|---|---|---|
| AWS | SNS トピック `statuspage-alerts`（メール購読）、SSM パラメータ `/statuspage/alert-topic-arn` | 手順 2 で手作業（無料・Phase 9 のあいだずっと残す） |
| AWS | 手動アラーム `statuspage-manual-rds`、手動ダッシュボード `statuspage-manual` | 手順 3 で手作業 → 手順 4 で消す |
| AWS | メトリクスフィルター 2個（`TargetDownCount`・`WorkerCheckRuns`）、CloudWatch アラーム 4個（`ApiErrors`・`WorkerErrors`・`WorkerSilent`・`Api5xx`）、ダッシュボード `StatusPage` | 手順 5 で CDK（`StatuspageApp` に追加） |

### Phase 8 から変わるコード

| ファイル | 変わること |
|---|---|
| `app/statuspage/logging_utils.py` | 新規。1行 1JSON で出力する構造化ログフォーマッタ（`JsonFormatter`）とロガー設定 |
| `app/statuspage/worker.py` | チェック結果・サマリー・エラーを構造化ログ（`event="check_result"` / `event="check_summary"` 等）で出力する |
| `app/statuspage/lambda_handler.py` | Lambda 環境でも JSON フォーマッタを使うように設定を共通化 |
| `infra/lib/app-stack.ts` | `/statuspage/alert-topic-arn` の参照、メトリクスフィルター 2個、CloudWatch アラーム 4個（`ALARM`・`OK` アクション付き）、CloudWatch ダッシュボード 1個を追加 |

- `StatuspageNetwork`・`StatuspageDatabase`・`StatuspageRegistry`・`StatuspagePipeline` は変更しない
- メールアドレスはコード・パラメータストア・リポジトリのいずれにも書かない

### 費用（目安）

| 場面 | 動いているもの | 料金 |
|---|---|---|
| 手作業（手順 2〜3） | SNS トピック、手動アラーム 1個、手動ダッシュボード 1個（+ 起動中の RDS） | 監視リソースは **$0**（無料枠内。RDS は約 $0.02 / 時間） |
| CDK（手順 5〜9） | Phase 8 の `StatuspageApp`（NAT 1個 + RDS）+ アラーム 4個 + メトリクスフィルター 2個 + ダッシュボード 1個 + Logs Insights | **約 $0.08 / 時間**（監視追加分はほぼ **$0**） |
| 片付け後（手順 10） | SNS トピック・ECR・RDS のストレージ（インスタンス停止） | 月に数十円〜数百円ほど |

- CloudWatch の常時無料枠（標準アラーム 10個・カスタムメトリクス 10個・ダッシュボード 3個）と SNS メール無料枠（月 1,000通）に収まる
- 課金の中心は Phase 8 と同じく NAT ゲートウェイと RDS。学習を終えたら忘れずに `statuspage-destroy` と RDS 停止を行う

---

## 0. 始める前に

> 📖 **先に読む**
> - [study §1 運用・監視とオブザーバビリティ](phase9-study.md#1-運用監視とオブザーバビリティ)：全体
>
> 読んだら考える：Phase 8 のサーバーレス構成で、夜中に EventBridge のルールが無効になって worker が止まったとき、今の仕組みのままだと何が起きて、なぜ誰も気づけないか

1. `git pull` して、`app/statuspage/logging_utils.py` があることを確認する
2. Budgets の月次コスト予算と、クレジットの残高を確認する
3. Phase 8 の手順 11 の状態か確認する（`StatuspageApp` がない、RDS が停止）
4. RDS：`statuspage-db` を「開始」し、「利用可能」になるまで待つ（手順 3 と手順 5 で使う）

- [ ] 完了

## 1. ローカルで構造化ログとテストを確かめる

> 📖 **先に読む**
> - [study §2 構造化ログと CloudWatch Logs Insights](phase9-study.md#2-構造化ログと-cloudwatch-logs-insights)：「テキストログと構造化ログ（JSON）」
>
> 読んだら考える：1行のテキストではなく JSON でログを出すと、後から検索や集計をするときに何が変わるか

1. `app/` で pytest を実行し、JSON ログ形式のテストを含めて全件通ることを確かめる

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

- [ ] 完了

## 2. コンソールで通知用 SNS トピックを作る（手作業・継続利用）

> 📖 **先に読む**
> - [study §6 SNS による通知とトピックの寿命](phase9-study.md#6-sns-による通知とトピックの寿命)：全体
>
> 読んだら考える：通知用の SNS トピックを `StatuspageApp` の中ではなく外で作って残すのはなぜか

課金：無料枠内（$0）。

1. コンソールでリージョンが **`ap-southeast-2`（シドニー）** であることを確認し、「Simple Notification Service (SNS)」→「トピック」→「トピックの作成」

| 項目 | 値 |
|---|---|
| タイプ | **スタンダード** |
| 名前 | `statuspage-alerts` |

2. 作ったトピックの画面で「サブスクリプションの作成」

| 項目 | 値 |
|---|---|
| プロトコル | **E メール** |
| エンドポイント | 通知を受け取る自分のメールアドレス（チャットやリポジトリには書かない） |

3. 届いたメール（件名 `AWS Notification - Subscription Confirmation`）を開き、**「Confirm subscription」** のリンクをクリックする
   - コンソールのサブスクリプション一覧でステータスが **「確認済み」** になったことを確かめる
4. トピック画面の「メッセージの発行」からテスト通知（件名 `test`、本文 `hello from SNS`）を送り、自分のメールに届くことを確認する
5. 作ったトピックの ARN を、Systems Manager のパラメータストア `/statuspage/alert-topic-arn` に保存する（Phase 6 の CodeConnections と同じ方式）

macOS：

```bash
TOPIC_ARN=$(aws sns list-topics --profile study --region ap-southeast-2 --query "Topics[?ends_with(TopicArn, ':statuspage-alerts')].TopicArn" --output text)
aws ssm put-parameter --name /statuspage/alert-topic-arn --type String --value "$TOPIC_ARN" --overwrite --profile study --region ap-southeast-2
```

Windows（PowerShell）：

```powershell
$topicArn = aws sns list-topics --profile study --region ap-southeast-2 --query "Topics[?ends_with(TopicArn, ':statuspage-alerts')].TopicArn" --output text
aws ssm put-parameter --name /statuspage/alert-topic-arn --type String --value $topicArn --overwrite --profile study --region ap-southeast-2
```

- `statuspage-alerts` と `/statuspage/alert-topic-arn` は手順 5 の CDK デプロイでも使うため、手順 4 では削除しない

- [ ] 完了

## 3. コンソールで CloudWatch アラームとダッシュボードを作る（手作業）

> 📖 **先に読む**
> - [study §3 メトリクスとメトリクスフィルター](phase9-study.md#3-メトリクスとメトリクスフィルター)：「メトリクスの構成要素」
> - [study §4 CloudWatch アラームの仕組み](phase9-study.md#4-cloudwatch-アラームの仕組み)：全体
> - [study §7 CloudWatch ダッシュボード](phase9-study.md#7-cloudwatch-ダッシュボード)：全体
>
> 読んだら考える：アラームの 3つの状態（`OK`・`ALARM`・`INSUFFICIENT_DATA`）のうち、作った直後になりやすいのはどれか。また `OK` への復旧通知も付けるメリットは何か

課金：無料枠内（監視追加分 $0）。

1. コンソールで「CloudWatch」→「アラーム」→「すべてのアラーム」→「アラームの作成」
   - 「メトリクスの選択」→「RDS」→「データベース識別子別」→ `statuspage-db` の **`CPUUtilization`** を選択
   - 統計：`平均`、期間：`5分`、しきい値：`次より大きい` `80`
   - 通知：アラーム状態トリガー **`アラーム状態`** で既存の SNS トピック **`statuspage-alerts`** を選ぶ
   - 同じ画面で「通知の追加」を押し、トリガー **`OK`** にも **`statuspage-alerts`** を選ぶ
   - アラーム名：`statuspage-manual-rds` で作成
2. 手元から `set-alarm-state` コマンドでアラームを強制的に `ALARM` 状態にして、SNS 経由でアラームメールが届くことを確認する（数分後に自動で `OK` に戻り、復旧メールも届く）

```bash
aws cloudwatch set-alarm-state --alarm-name statuspage-manual-rds --state-value ALARM --state-reason "manual notification test" --profile study --region ap-southeast-2
```

3. 左メニュー「ダッシュボード」→「ダッシュボードを作成」
   - 名前：`statuspage-manual`
   - ウィジェットを追加 →「折れ線」→「メトリクス」→ RDS `statuspage-db` の `CPUUtilization` と `DatabaseConnections` を選び、「ウィジェットの作成」→「ダッシュボードを保存」

- `set-alarm-state` は、本番前に「通知の配線が本当にメールまで届くか」を安全に試す実務でも定番のコマンド

- [ ] 完了

## 4. 手作業の片付け

> 📖 **先に読む**
> - [study §3 メトリクスとメトリクスフィルター](phase9-study.md#3-メトリクスとメトリクスフィルター)：「メトリクスフィルター」
> - [study §5 データ不足の扱いとハートビート監視](phase9-study.md#5-データ不足の扱いとハートビート監視)：全体
>
> 読んだら考える：同じ 5分間データが届かなかったとき、`ApiErrors` は正常とみなしてよいのに `WorkerSilent` は異常とみなすべきなのはなぜか

手順 3 で作った手作業の 2つだけを消す（手順 2 の SNS トピックとパラメータストアは残す）。

1. CloudWatch →「アラーム」→ `statuspage-manual-rds` を削除
2. CloudWatch →「ダッシュボード」→ `statuspage-manual` を削除

- [ ] 完了

## 5. CDK とパイプラインに組み込む

> 📖 **先に読む**
> - [study §4 CloudWatch アラームの仕組み](phase9-study.md#4-cloudwatch-アラームの仕組み)：「このプロジェクトで設定する 4つのアラーム」
> - [study §7 CloudWatch ダッシュボード](phase9-study.md#7-cloudwatch-ダッシュボード)：「このプロジェクトのダッシュボードに載せる項目」
>
> 読んだら考える：アラームとダッシュボードを `StatuspageApp` の中に置き、毎日の `statuspage-destroy` で一緒に消すメリットは何か

課金：Phase 8 と同じ NAT ゲートウェイ 1個 + RDS（合計 約 $0.08 / 時間。監視リソースは無料枠内）。

1. コードを読み、手順 2・3 の手作業と対応させる

| ファイル | 読むところ |
|---|---|
| `app/statuspage/logging_utils.py` | 1行 1JSON を出力する `JsonFormatter` |
| `app/statuspage/worker.py` | `event="check_result"`（`url`・`ok`・`status_code`・`response_ms`）と `event="check_summary"` の出力 |
| `infra/lib/app-stack.ts` | `/statuspage/alert-topic-arn` の参照、メトリクスフィルター 2個、アラーム 4個（`NOT_BREACHING` と `BREACHING` の違い、`ALARM`・`OK` 両方のアクション）、ダッシュボード `StatusPage` |

2. パラメータストアの `/statuspage/allowed-cidrs` が今の自分の IP アドレスか、`/statuspage/alert-topic-arn` が登録済みか確かめる
3. 「CodePipeline」→ `statuspage` →「変更をリリース」。変数 `CREATE_APP` を `true` にして実行する
4. デプロイが終わったら、コンソールで次を確認する
   - CloudWatch →「アラーム」：4つのアラーム（`ApiErrors`・`WorkerErrors`・`WorkerSilent`・`Api5xx`）が作成され、数分後にすべて **`OK`** になること
   - CloudWatch →「ロググループ」→ `StatuspageApp-WorkerLogs-...` →「メトリクスフィルター」タブ：`TargetDownCount` と `WorkerCheckRuns` が登録されていること
   - CloudWatch →「ダッシュボード」→ **`StatusPage`**：API・Lambda・Worker（`TargetDownCount` 含む）・RDS のグラフが表示されること
5. `$CF_URL/healthz` と `$CF_URL/api/targets` を数回叩き、API のメトリクスもグラフに出始めることを確かめる

- [ ] 完了

## 6. 実験 A：CloudWatch Logs Insights で構造化ログを検索・集計する

> 📖 **実験のあとに読む**
> - [study §2 構造化ログと CloudWatch Logs Insights](phase9-study.md#2-構造化ログと-cloudwatch-logs-insights)：全体

予想してから実行する（デプロイから 5分ほど経ち、worker のログが数回分溜まってから行う）。

1. CloudWatch →「ログ」→「Logs Insights」を開き、ロググループに **`StatuspageApp-WorkerLogs-...`** を選ぶ
2. 次の 3つのクエリを順番に実行して結果を見る

クエリ 1（サイト別のチェック回数と平均応答時間）：

```text
fields @timestamp, url, ok, status_code, response_ms
| filter event = "check_result"
| stats count() as checks, avg(response_ms) as avg_ms, max(response_ms) as max_ms by url
```

クエリ 2（失敗したチェック `DOWN` だけを抽出）：

```text
fields @timestamp, url, status_code, error
| filter event = "check_result" and ok = 0
| sort @timestamp desc
| limit 20
```

クエリ 3（Lambda の実行時間・メモリの集計）：

```text
filter @type = "REPORT"
| stats count() as runs, avg(@duration) as avg_ms, max(@duration) as max_ms, max(@maxMemoryUsed) / 1000000 as max_mem_mb
```

考えること：

- テキストログだった Phase 7・8 と比べて、JSON ログにしてよかった点は何か
- クエリ 1 で `https://nonexistent.invalid/` の `avg_ms` はどう表示されたか。それはなぜか
- メトリクスフィルター `TargetDownCount` は、クエリ 2 のどの行を数えているか

- [ ] 完了

## 7. 実験 B：監視ツール自体が止まった！（ハートビートアラーム）

> 📖 **実験のあとに読む**
> - [study §5 データ不足の扱いとハートビート監視](phase9-study.md#5-データ不足の扱いとハートビート監視)：全体

予想してから実行する。EventBridge ルールを一時的に止めて、「監視ジョブが 1回も動かない異常」を再現する。

1. Amazon EventBridge →「ルール」→ `StatuspageApp-WorkerSchedule-...` を開き、**「無効化」** を押す
2. CloudWatch →「アラーム」を開き、`WorkerSilent` と `WorkerErrors` の状態の変化を 5〜7分ほど観察する
3. メール（SNS 通知）が届いたら、件名・本文（アラーム名、理由、時刻）を読む
4. EventBridge に戻り、`StatuspageApp-WorkerSchedule-...` を **「有効化」** に戻す
5. 数分待ち、`WorkerSilent` が **`OK`** に戻ることと、**復旧メール（`OK:`）** が届くことを確認する

考えること：

- `WorkerSilent` が `ALARM` になったとき、`WorkerErrors` はどうなっていたか。それはなぜか
- `WorkerSilent` が鳴るまでおよそ何分かかったか（期間 5分との関係）
- もし `WorkerSilent` のデータ不足の扱いが `NOT_BREACHING` だったら、この実験はどうなっていたか

- [ ] 完了

## 8. 実験 C：API エラーを起こしてアラームとログ調査を体験する

> 📖 **実験のあとに読む**
> - [study §4 CloudWatch アラームの仕組み](phase9-study.md#4-cloudwatch-アラームの仕組み)：全体
> - [study §8 障害調査の基本手順](phase9-study.md#8-障害調査の基本手順)：全体

予想してから実行する。インフラの設定を一切壊さずに、api Lambda に HTTP イベントではない壊れた入力を 1回だけ渡して本物の例外（`Errors = 1`）を起こす。

1. Lambda → `StatuspageApp-ApiFunction-...` →「テスト」タブを開く
2. イベント JSON に `{}`（API Gateway の形式ではない空の JSON）を入れて **「テスト」** を 1回押す
   - 実行結果が赤いエラー（Mangum が処理できないイベント形式のため例外終了）になることを確認する
3. 数分待ち、CloudWatch の **`ApiErrors`** アラームが **`ALARM`** に変わり、アラームメールが届くことを確認する
4. さらに 5分ほど待ち、エラーが続いていないため自動で **`OK`** に戻り、復旧メールが届くことを確認する

考えること：

- エラーを起こしてからアラームメールが届くまで、何分ほどかかったか
- `ApiErrors` が `ALARM` になったとき、`Api5xx`（API Gateway のメトリクス）は鳴ったか。それはなぜか（どこから Lambda を呼んだか）

- [ ] 完了

## 9. 実験 D：障害調査の通し訓練（ダッシュボード → Logs Insights）

> 📖 **実験のあとに読む**
> - [study §7 CloudWatch ダッシュボード](phase9-study.md#7-cloudwatch-ダッシュボード)：全体
> - [study §8 障害調査の基本手順](phase9-study.md#8-障害調査の基本手順)：全体

実験 B・C の直後に、「メールを受け取った運用担当者」になりきって画面だけで時系列をたどる。

1. CloudWatch →「ダッシュボード」→ **`StatusPage`** を開き、表示範囲を「1時間」にする
2. グラフ上で次の 2つの出来事が起きた時刻を見つける
   - 実験 B：worker の `Invocations` と `TargetDownCount` が途絶えた時間帯
   - 実験 C：api Lambda の `Errors` が `1` に跳ね上がった時刻
3. CloudWatch →「Logs Insights」で **`StatuspageApp-ApiLogs-...`** を選び、実験 C の時刻前後のエラーログを抽出する

```text
fields @timestamp, @message
| filter @message like /ERROR|Traceback|Exception|RuntimeError/
| sort @timestamp desc
| limit 20
```

考えること：

- 「アラームメール → ダッシュボード → Logs Insights」の順で追うことで、何がどの順番で分かったか
- 逆に、最初からロググループを手作業で 1ストリームずつ開く方法と比べて何が楽になったか

- [ ] 完了

## 10. 毎回の終わりに

> 📖 **先に読む**
> - [study §9 費用](phase9-study.md#9-費用)：全体
>
> 読んだら考える：`statuspage-destroy` で `StatuspageApp` を消したあと、停止中のシステムから `WorkerSilent` のアラームメールが来ないのはなぜか

1. 「CodePipeline」→ `statuspage-destroy` →「変更をリリース」。変数 `CONFIRM_DESTROY` を `true` にする
   - NAT ゲートウェイ・Lambda・API Gateway・S3・CloudFront・メトリクスフィルター・アラーム 4個・ダッシュボードがすべて消える
2. RDS：`statuspage-db` を「アクション」→「一時的に停止」（最長 7日）

- [ ] `StatuspageApp` を削除
- [ ] RDS を停止

## 11. 全 Phase 完了後の総片付け（アカウントを完全に $0 へ戻すとき）

> 📖 **先に読む**
> - [study §10 全 Phase の振り返りとつながり](phase9-study.md#10-全-phase-の振り返りとつながり)：全体
>
> 読んだら考える：スタックをすべて消すとき、`StatuspageNetwork` より先に `StatuspageDatabase` を消す必要があるのはなぜか

全 Phase の学習を終えて、もう AWS 上に何も残さず月額を完全に **$0** にしたいときに実行する（まだ遊びたい場合は手順 10 の状態のまま残してよい）。

1. `statuspage-destroy` で `StatuspageApp` を消す（`CONFIRM_DESTROY` を `true`）
2. 残りのスタックを **依存の逆順** で手元から削除する

```bash
cd infra
npx cdk destroy StatuspagePipeline StatuspageRegistry StatuspageDatabase StatuspageNetwork --profile study
```

3. コンソールで課金が残らないか最終確認する
   - **RDS →「スナップショット」**：`RemovalPolicy.SNAPSHOT` で残った最終スナップショットや `statuspage-db-phase4-final` を、もう不要なら削除する（スナップショットの保存容量は月額課金される）
   - **VPC →「NAT ゲートウェイ」**・**EC2 →「Elastic IP」**・**「ボリューム」**：稼働中・未割り当てのものが 0 件であること
   - **SNS →「トピック」**：`statuspage-alerts`（無料だが不要なら削除）
   - **Systems Manager →「パラメータストア」**：`/statuspage/*`（無料だが不要なら削除）
   - **Developer Tools →「接続」**：GitHub 接続（無料だが不要なら削除）
   - **Budgets**：請求アラートはアカウントの安全装置なので残しておく

- [ ] すべてのスタックを削除（残す場合は手順 10 までで OK）
- [ ] RDS スナップショット・NAT・EIP・EBS ボリュームが残っていないことを確認
