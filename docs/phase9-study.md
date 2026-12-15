# Phase 9 知識まとめ: 運用と監視（CloudWatch のログ・メトリクス・アラーム・SNS）

> Phase 9 で出てきた知識を体系的にまとめたもの。手順は [phase9-setup.md](phase9-setup.md)。

## 目次

1. [運用・監視とオブザーバビリティ](#1-運用監視とオブザーバビリティ)
2. [構造化ログと CloudWatch Logs Insights](#2-構造化ログと-cloudwatch-logs-insights)
3. [メトリクスとメトリクスフィルター](#3-メトリクスとメトリクスフィルター)
4. [CloudWatch アラームの仕組み](#4-cloudwatch-アラームの仕組み)
5. [データ不足の扱いとハートビート監視](#5-データ不足の扱いとハートビート監視)
6. [SNS による通知とトピックの寿命](#6-sns-による通知とトピックの寿命)
7. [CloudWatch ダッシュボード](#7-cloudwatch-ダッシュボード)
8. [障害調査の基本手順](#8-障害調査の基本手順)
9. [費用](#9-費用)
10. [全 Phase の振り返りとつながり](#10-全-phase-の振り返りとつながり)
11. [理解度チェック](#11-理解度チェック)

---

## 1. 運用・監視とオブザーバビリティ

### 動かして終わりではない

Phase 8 までで、死活監視ツールをサーバーレス構成で自動デプロイできるようになった。しかし、本番で動かし続けるには次の問題が残っている。

| 問題 | 起きること |
|---|---|
| エラーに気づけない | 夜中に api Lambda がエラーを返しても、人がコンソールを見に行くまで誰も気づかない |
| 監視ツール自体が止まる | EventBridge のルールが消えたり無効化されたりして worker が止まっても、エラーログすら出ない |
| 原因を追いにくい | テキストのログが何千行も溜まると、どのサイトが遅いのか・いつから失敗したのか探しにくい |

### オブザーバビリティ（可観測性）の 3本柱

外からシステムの中の状態を把握できる性質を **オブザーバビリティ**（Observability：可観測性）と呼ぶ。基本は次の 3つで成り立つ。

| 柱 | 意味 | AWS での主なサービス | このプロジェクト |
|---|---|---|---|
| **メトリクス**（Metrics） | 時系列の数値（エラー数、応答時間、CPU 使用率など） | CloudWatch Metrics | **本編で使用**（異常の検知・グラフ化） |
| **ログ**（Logs） | 出来事の詳しい記録（リクエスト内容、エラーのスタックトレース） | CloudWatch Logs | **本編で使用**（原因の調査） |
| **トレース**（Traces） | 1つのリクエストが複数サービスをどう通ったかの追跡 | AWS X-Ray | [付録 A](phase9-appendix.md#a-分散トレーシングaws-x-ray) |

- **メトリクスで「異常に気づき」、ログで「原因を調べる」** のが運用監視の基本の役割分担

---

## 2. 構造化ログと CloudWatch Logs Insights

### テキストログと構造化ログ（JSON）

Phase 1〜8 のログは、人が読みやすい自由な文章（テキストログ）だった。

| 形式 | 例 | よいところ | 苦手なこと |
|---|---|---|---|
| テキストログ | `UP   https://example.com/ status=200 time=59ms` | そのまま目で読みやすい | 「応答が 100ms 以上の行だけ集計」のような機械的な検索・集計 |
| **構造化ログ（JSON）** | `{"event":"check_result","url":"https://example.com/","ok":true,"status_code":200,"response_ms":59}` | 項目ごとにキーが決まっており、検索・絞り込み・平均値の計算が簡単 | 1行がやや長くなる |

JSON で出力しておくと、CloudWatch Logs が各キーを自動でフィールドとして認識する。

### CloudWatch Logs Insights

**CloudWatch Logs Insights** は、ロググループの中を専用のクエリ言語（SQL に似た書き方）で高速に検索・集計する機能。

```text
fields @timestamp, url, status_code, response_ms
| filter event = "check_result"
| stats avg(response_ms) as avg_ms, count() as checks by url
| sort avg_ms desc
```

| 命令 | 意味 |
|---|---|
| `fields` | 表示する項目を選ぶ（`@timestamp`・`@message` は組み込み項目） |
| `filter` | 条件に合う行だけに絞る（例：`ok = 0`、`level = "ERROR"`） |
| `stats` | 件数（`count()`）・平均（`avg()`）・最大（`max()`）・パーセンタイル（`pct()`）などで集計する |
| `sort` / `limit` | 並び替えと件数制限 |

- Lambda の実行ログの `REPORT` 行も、Logs Insights なら `@billedDuration`・`@initDuration`・`@maxMemoryUsed` として自動で集計できる

---

## 3. メトリクスとメトリクスフィルター

### メトリクスの構成要素

CloudWatch のメトリクスは、次の 3つの組み合わせで 1本の折れ線（時系列）が決まる。

| 言葉 | 意味 | 例 |
|---|---|---|
| **名前空間**（Namespace） | メトリクスの分類（サービス単位など） | `AWS/Lambda`、`AWS/ApiGateway`、`AWS/RDS`、`StatusPage`（自作） |
| **メトリクス名**（Metric Name） | 何の数値か | `Errors`、`Invocations`、`Duration`、`5xx`、`TargetDownCount` |
| **ディメンション**（Dimension） | どのリソースのものかを区別するキーと値 | `FunctionName = StatuspageApp-WorkerFunction-...` |

### AWS 標準メトリクスとカスタムメトリクス

| 種類 | 出し方 | 料金の目安 | 例 |
|---|---|---|---|
| **標準メトリクス** | AWS の各サービスが自動で送る | 無料 | Lambda の `Errors`・`Invocations`・`Duration`、API Gateway の `5xx`、RDS の `CPUUtilization`・`DatabaseConnections` |
| **カスタムメトリクス** | アプリやメトリクスフィルターから自分で送る | 10個まで常時無料枠、超過は有料 | 監視対象が `DOWN` した回数（`StatusPage / TargetDownCount`） |

### メトリクスフィルター

**メトリクスフィルター**（Metric Filter）は、CloudWatch Logs に届いたログ行の中から **パターンに一致する行を数えて（または中の数値を取り出して）、CloudWatch メトリクスに変換する** 仕組み。

| 仕組み | 例 |
|---|---|
| JSON フィルターパターン | `{ $.event = "check_result" && $.ok = false }` |
| 出力するメトリクス | 名前空間 `StatusPage`、メトリクス名 `TargetDownCount`、一致 1行ごとに値 `1` |

- アプリのコードから直接 CloudWatch の API（`PutMetricData`）を呼ぶ方法もあるが、ログに JSON で書くだけにしてメトリクスフィルターで変換すれば、**アプリに CloudWatch への追加権限や通信待ちを増やさずに済む**

---

## 4. CloudWatch アラームの仕組み

**CloudWatch アラーム**は、メトリクスを定期的に監視し、決めた条件を超えたら状態を変えてアクション（SNS 通知など）を起こす仕組み。

### 3つの状態

| 状態 | 意味 |
|---|---|
| **`OK`** | 正常。しきい値の範囲内に収まっている |
| **`ALARM`** | 異常。しきい値を超えた状態が条件を満たした |
| **`INSUFFICIENT_DATA`** | 判定に必要なデータ点が足りない（作った直後や、データが来ないとき） |

### アラームを決める 4つのパラメータ

| パラメータ | 意味 | 例 |
|---|---|---|
| **統計**（Statistic） | 期間内の数値をどうまとめるか | 合計（`Sum`）、平均（`Average`）、95パーセンタイル（`p95`） |
| **期間**（Period） | 何秒ごとに 1つのデータ点にまとめるか | `5分`（300秒） |
| **しきい値**（Threshold） | いくつ以上（または未満）を異常とするか | `>= 1`（1回でもエラーが出たら異常） |
| **評価期間**（Evaluation Periods） | 連続（または M 回中 N 回）何回超えたら `ALARM` にするか | `1 out of 1`（1期間でも超えたらすぐ通知） |

- 瞬間的な 1回の揺らぎで誤報（オオカミ少年状態）を出したくないときは、`2 out of 3`（3期間のうち 2回超えたら）のように条件を緩める
- 逆に、エラーが 1回でも深刻なものや、死活チェックの停止は `1 out of 1` で素早く検知する

### このプロジェクトで設定する 4つのアラーム

| アラーム名 | 監視するメトリクス | 条件（5分間） | データ不足の扱い | 何に気づけるか |
|---|---|---|---|---|
| **ApiErrors** | Lambda `Errors`（api） | `Sum >= 1` | `NOT_BREACHING` | api Lambda が例外で落ちた |
| **WorkerErrors** | Lambda `Errors`（worker） | `Sum >= 1` | `NOT_BREACHING` | worker Lambda が例外で落ちた |
| **WorkerSilent** | Lambda `Invocations`（worker） | `Sum < 1` | **`BREACHING`** | **EventBridge 停止などで監視ジョブ自体が動かなくなった** |
| **Api5xx** | API Gateway `5xx` | `Sum >= 1` | `NOT_BREACHING` | API が 500 番台のサーバーエラーを返した |

---

## 5. データ不足の扱いとハートビート監視

CloudWatch アラームで最もつまずきやすく、かつ実務で重要な設定が **「データ不足の扱い（TreatMissingData）」**。

Lambda はアクセスがない時間帯にはメトリクスを送らないことがある（データ点が「欠損」する）。データが届かなかったとき、アラームにどう解釈させるかを 4つから選ぶ。

| 設定値 | データがないときの解釈 | 向いているアラーム |
|---|---|---|
| **`notBreaching`**（正常とみなす） | しきい値内（`OK`）として扱う | **エラー系**（`Errors`、`5xx`）。アクセスがなくてデータがないのはエラーではない |
| **`breaching`**（異常とみなす） | しきい値違反（`ALARM`）として扱う | **定期実行の死活監視**（`WorkerSilent`）。1分おきに必ず動くはずなのに 5分間データが来ないなら異常！ |
| `missing`（既定） | データ不足（`INSUFFICIENT_DATA`）として扱い、判定を保留する | 状態が変わったか判断したくないとき |
| `ignore` | 直前の状態（`OK` または `ALARM`）を維持する | 通知のバタつきを防ぎたいとき |

### 監視ツール自体を監視する（ハートビート監視）

Phase 1 で挙げた問い：**「監視ツール自体が止まっていることに、誰が気づくか？」**

- worker が例外を出して落ちたなら `WorkerErrors`（`Errors >= 1`）で気づける
- しかし、EventBridge のルールが誰かの操作で無効化された場合、worker は 1回も呼ばれないため **エラーは 0件** のままになる
- そこで「5分間の呼び出し回数 `Invocations < 1`」かつ **`TreatMissingData: BREACHING`** にすることで、**「毎分届くはずの鼓動（ハートビート）が途絶えた」** ことを確実に検知できる（Dead Man's Switch と呼ばれる考え方）

---

## 6. SNS による通知とトピックの寿命

**Amazon SNS**（Simple Notification Service）は、1つの送信口（**トピック**）にメッセージを送ると、登録された複数の宛先（**サブスクリプション**：メール、HTTPS、Lambda、SQS など）へ一斉に届けてくれる通知サービス。

| 言葉 | 意味 |
|---|---|
| **トピック**（Topic） | 通知の送り先となるチャンネル（例：`statuspage-alerts`） |
| **サブスクリプション**（Subscription） | トピックを受け取る宛先（例：自分のメールアドレス） |
| **確認**（Confirm subscription） | メール購読のとき、誤送信・迷惑メールを防ぐために宛先メール内のリンクを押して承認する手順 |

### 通知アクション（ALARM と OK）

CloudWatch アラームは、状態が **`OK → ALARM`** に変わったとき（発報）だけでなく、**`ALARM → OK`** に戻ったとき（復旧通知：`OKActions`）にも SNS へ送れる。復旧通知も付けておくと、対処後に直ったことがメールで分かる。

### SNS トピックを `StatuspageApp` の外に置く理由

Phase 6 の CodeConnections や Phase 7 の `StatuspageRegistry` と同じ「寿命の分離」。

| | `StatuspageApp` の中に作る | 手作業で作り、ARN をパラメータストアで渡す（このプロジェクト） |
|---|---|---|
| メールアドレス | CDK の引数やテンプレートに渡す必要がある | **コードにもパラメータストアにも書かずに済む** |
| 毎日の `destroy` 後 | 作り直すたびに購読確認メールを押し直す必要がある | **一度確認すればずっと有効** |
| 待機費 | 無料 | **無料**（トピックを置くだけでは課金されない） |

- トピックの ARN をパラメータストア `/statuspage/alert-topic-arn` に保存し、`StatuspageApp` のデプロイ時に CloudFormation が参照する（Phase 6 の `/statuspage/github-connection-arn` と同じ仕組み）
- 一方で **アラーム本体とダッシュボードは `StatuspageApp` に置く**。学習終了時に `statuspage-destroy` で消せば、停止中のシステムから `WorkerSilent` の誤報メールが届くこともない

---

## 7. CloudWatch ダッシュボード

**CloudWatch ダッシュボード**は、複数のサービス（API Gateway・Lambda・RDS・カスタムメトリクス）のグラフや数値を 1つの画面にまとめた監視パネル。

| メリット | 内容 |
|---|---|
| 1か所で見渡せる | 障害時に Lambda・API Gateway・RDS の画面を行き来せずに全体像を掴める |
| 同じ時間軸で比べられる | 「RDS の接続数が増えた同時刻に API のレイテンシが伸びた」といった因果関係が一目で分かる |
| CDK でコード化できる | `StatuspageApp` を作り直しても毎回同じ監視画面が自動で再現される |

### このプロジェクトのダッシュボードに載せる項目

| 段 | グラフ | 見るポイント |
|---|---|---|
| 1段目（入口・API） | API Gateway のリクエスト数・4xx・5xx、レイテンシ | 利用者から見たエラーや遅延が起きていないか |
| 2段目（api Lambda） | 呼び出し数・エラー数・実行時間（平均・p95） | コールドスタートや処理遅延、例外が増えていないか |
| 3段目（worker Lambda） | 呼び出し数・エラー数・実行時間、ログ由来の `TargetDownCount` | 1分おきに途切れず動いているか、監視対象が落ちていないか |
| 4段目（DB） | RDS の CPU 使用率・接続数（`DatabaseConnections`）・空きストレージ | DB が詰まっていないか、ディスクが枯渇していないか |

- 平均値（`Average`）だけだと、99% が速くても 1% のコールドスタートや激重リクエストが隠れてしまう。応答時間を見るときは **p95（遅い方から 5% の境界）** や **最大値（`Maximum`）** も並べて見るのが運用の定石

---

## 8. 障害調査の基本手順

アラームメールが届いたとき、闇雲にコンソールを探し回らず **決まった順番** で追う。

| 手順 | 見る場所 | 知りたいこと |
|---|---|---|
| 1. 通知を読む | メール（SNS） | **どのアラーム** が、**いつ**、**どんな値** で鳴ったか |
| 2. 影響範囲を見る | **CloudWatch ダッシュボード** | 同じ時刻に他の部品（API・worker・RDS）も崩れていないか |
| 3. 原因を特定する | **CloudWatch Logs Insights** | その時刻前後の `ERROR` 行・スタックトレース・失敗した URL を抽出する |
| 4. 復旧を確認する | アラーム（`OK` 通知）・ダッシュボード | 修正後、エラーが 0 に戻り `OK` へ回復したか |

---

## 9. 費用

Phase 9 で追加する運用・監視リソースは、学習規模では **すべて常時無料枠に収まる（追加費用 ほぼ $0）**。

| サービス | 常時無料枠 | このプロジェクトの使用量 | 追加料金目安 |
|---|---|---|---|
| CloudWatch 標準メトリクス | 無料 | Lambda・API Gateway・RDS | **$0** |
| カスタムメトリクス（メトリクスフィルター） | 月 10個まで無料 | 2個（`TargetDownCount`・`WorkerCheckRuns`） | **$0** |
| CloudWatch アラーム（標準解像度） | 月 10個まで無料 | 4個 | **$0** |
| CloudWatch ダッシュボード | 月 3個（50メトリクス）まで無料 | 1個 | **$0** |
| CloudWatch Logs Insights | 1 GB あたり $0.005（有料だが極小） | 数 MB ほど | **ほぼ $0**（1円未満） |
| Amazon SNS（メール） | 月 1,000通まで無料 | 数通〜数十通 | **$0** |

- 課金される中心は引き続き Phase 8 と同じ **NAT ゲートウェイ（約 $0.059 / 時間）と RDS（約 $0.02 / 時間）**。使い終わったら必ず `statuspage-destroy` と RDS 停止を行う

---

## 10. 全 Phase の振り返りとつながり

Phase 0 から Phase 9 まで、同じ死活監視アプリを引っ越ししながら AWS の土台を一通り通ってきた。

| Phase | テーマ | 主なサービス | 解決した課題 |
|---|---|---|---|
| 0 | 準備 | IAM・MFA・Budgets・AWS CLI | 安全なアカウント運用と費用管理 |
| 1 | アプリ作成 | FastAPI・Docker Compose | ローカルで動く API + 監視ジョブ（`run_once` の分離） |
| 2 | EC2 に載せる | VPC・EC2・SG・IAM ロール・Session Manager | クラウド上でアプリを動かす基礎 |
| 3 | DB 分離 | プライベートサブネット・RDS・Secrets Manager | データの永続化と秘密の分離 |
| 4 | 冗長化 | ALB・マルチ AZ・Auto Scaling | 1台落ちても止まらない構成 |
| 5 | コード化 | AWS CDK・CloudFormation | インフラの再現性と寿命ごとのスタック分離 |
| 6 | CI/CD | GitHub Actions・CodePipeline・CodeBuild・SSM | テスト通過後の自動デプロイとロールバック |
| 7 | コンテナ化 | ECR・ECS Fargate・CloudWatch Logs | 環境差の解消と起動の高速化 |
| 8 | サーバーレス化 | Lambda・EventBridge・API Gateway・S3・CloudFront | 常駐コストの削減と静的/動的の分離・コスト比較 |
| **9** | **運用・監視** | **CloudWatch（Logs Insights・メトリクス・アラーム・ダッシュボード）・SNS** | **異常の自動検知・原因調査・監視ツール自身の監視** |

---

## 11. 理解度チェック

答えは自分で考えてから開く。

<details>
<summary>Q1. 運用監視における「メトリクス」と「ログ」の役割の違いは？</summary>

メトリクスは時系列の数値（エラー件数、呼び出し回数、応答時間など）で、**「異常が起きたことに気づく（アラーム・グラフ）」** ために使う。ログは出来事の詳しい記録（エラーメッセージ、スタックトレース、対象 URL など）で、**「なぜ起きたのか原因を調べる」** ために使う。
</details>

<details>
<summary>Q2. ログを普通の文章ではなく JSON（構造化ログ）で出力すると、何がよくなる？</summary>

項目ごとにキーと値が決まっているため、CloudWatch Logs Insights で特定の項目（`event` や `ok` など）による絞り込みや、`response_ms` の平均値集計などが簡単にできる。また、メトリクスフィルターで特定の条件に合う行だけを正確に数えてメトリクス化できる。
</details>

<details>
<summary>Q3. CloudWatch Logs のメトリクスフィルターは何をする仕組み？ アプリから直接 CloudWatch API を呼ぶ方法と比べてどんな利点がある？</summary>

ロググループに届いたログ行の中から、指定したパターンに一致する行を数えて（または値を取り出して）CloudWatch メトリクスに変換する仕組み。アプリは標準出力に JSON ログを書くだけで済むため、アプリ側に CloudWatch への追加 IAM 権限やメトリクス送信の通信待ちを増やさずに済む。
</details>

<details>
<summary>Q4. アラームの「データ不足の扱い（TreatMissingData）」で、`ApiErrors` は `NOT_BREACHING`、`WorkerSilent` は `BREACHING` にするのはなぜ？</summary>

`ApiErrors` はアクセスがなくてメトリクスが届かない時間帯は正常（エラーが起きていない）なので `NOT_BREACHING` にする。一方、`WorkerSilent` は 1分おきに必ず動くはずの worker が 5分間 1回も呼ばれていない（データが届かない）こと自体が異常なので、`BREACHING` にしてアラームを鳴らす。
</details>

<details>
<summary>Q5. 「監視ツール自体が止まっていること」に気づくには、なぜエラー件数（`Errors >= 1`）のアラームだけでは足りない？</summary>

EventBridge のスケジュールが無効化・削除された場合、worker Lambda は 1回も実行されないため例外が発生せず、`Errors` は 0 のままになる。実行回数（`Invocations < 1`）とデータ不足を異常とみなす設定（ハートビート監視）を組み合わせることで初めて「動いていない」ことに気づける。
</details>

<details>
<summary>Q6. 通知用の SNS トピックを `StatuspageApp` の中に作らず、外で作って ARN をパラメータストアから読むのはなぜ？ 逆にアラーム本体を `StatuspageApp` に置くのはなぜ？</summary>

SNS トピックを `StatuspageApp` の中に入れると、メールアドレスをテンプレートへ渡す必要が出るうえ、毎日の `statuspage-destroy` のたびにトピックが消えて購読確認メールを押し直す手間が発生する。外に置けば無料のまま一度の確認で使い回せる。逆にアラーム本体を `StatuspageApp` に置けば、学習終了時にアプリと一緒に消えるため、停止中のシステムから誤報メールが届き続けるのを防げる。
</details>

<details>
<summary>Q7. ダッシュボードで API の応答時間（Duration やレイテンシ）を見るとき、平均値（Average）だけでなく p95 や最大値も見るのはなぜ？</summary>

ほとんどのアクセスが速くても、一部のコールドスタートや重い処理で数秒かかっているリクエストが平均値に埋もれて見えなくなるため。p95（遅い方から 5% の境界）や最大値を並べて見ることで、一部の利用者が体験している遅延に気づける。
</details>

<details>
<summary>Q8. アラームのメールが届いたとき、どのような順番で障害を調査するのが基本？</summary>

① メールで「どのアラームが・いつ・どの値で鳴ったか」を読む → ② CloudWatch ダッシュボードで同時刻の周辺サービス（API・worker・RDS）への影響範囲を確認する → ③ CloudWatch Logs Insights でその時刻前後のエラーログやスタックトレースを調べて原因を特定する → ④ 対処後、アラームの `OK` 通知とダッシュボードで復旧を確認する。
</details>

---

## 参考

- [Amazon CloudWatch ユーザーガイド: Amazon CloudWatch とは](https://docs.aws.amazon.com/ja_jp/AmazonCloudWatch/latest/monitoring/WhatIsCloudWatch.html)
- [Amazon CloudWatch Logs: CloudWatch Logs Insights によるログデータの分析](https://docs.aws.amazon.com/ja_jp/AmazonCloudWatch/latest/logs/AnalyzingLogData.html)
- [Amazon CloudWatch Logs: メトリクスフィルターの作成](https://docs.aws.amazon.com/ja_jp/AmazonCloudWatch/latest/logs/MonitoringLogData.html)
- [Amazon CloudWatch: CloudWatch アラームの使用（欠落データの処理）](https://docs.aws.amazon.com/ja_jp/AmazonCloudWatch/latest/monitoring/AlarmThatSendsEmail.html#alarms-and-missing-data)
- [Amazon CloudWatch: CloudWatch ダッシュボードの使用](https://docs.aws.amazon.com/ja_jp/AmazonCloudWatch/latest/monitoring/CloudWatch_Dashboards.html)
- [Amazon SNS 開発者ガイド: Amazon SNS とは](https://docs.aws.amazon.com/ja_jp/sns/latest/dg/welcome.html)
- [Amazon CloudWatch の料金](https://aws.amazon.com/jp/cloudwatch/pricing/)
- [Amazon SNS の料金](https://aws.amazon.com/jp/sns/pricing/)
