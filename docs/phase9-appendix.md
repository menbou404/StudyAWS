# Phase 9 付録: 使わなかった運用・監視まわりの仕組み

> Phase 9 では使っていないが、知っておくとよいもの。
> 本編の手順 [phase9-setup.md](phase9-setup.md) と知識まとめ [phase9-study.md](phase9-study.md) を読んだあとに。

この付録では次の 6つをまとめる。

- **A. 分散トレーシング（AWS X-Ray）**：1つのリクエストがどの部品で時間を使ったか追う
- **B. CloudWatch Synthetics（外形監視）**：外からユーザー目線で URL や画面を定期確認する
- **C. 複合アラームと異常検出**：アラームの嵐を防ぎ、波のある指標を自動判定する
- **D. アラームによるデプロイの自動ロールバック**：本番反映後にエラーが増えたら自動で戻す
- **E. Slack / Teams 通知（旧 AWS Chatbot）**：メールの代わりにチームチャットへ知らせる
- **F. OpenTelemetry と外部監視ツール**：CloudWatch 以外の定番ツールとの使い分け

---

## A. 分散トレーシング（AWS X-Ray）

オブザーバビリティの 3本柱（メトリクス・ログ・**トレース**）のうち、本編では使わなかった 3本目。

1つのリクエストが `API Gateway → Lambda → Secrets Manager → RDS` のように複数のサービスをまたぐとき、「全体で 1.2秒かかったが、どの部品で一番時間がかかったのか」を 1本のタイムライン（トレース）として可視化できる。

| 項目 | 内容 |
|---|---|
| 何が分かるか | サービスごとの処理時間、失敗した箇所、サービス間のつながり（サービスマップ） |
| 導入方法 | Lambda の設定で「アクティブトレース」を有効にし、アプリに X-Ray SDK（または OpenTelemetry）を入れる |
| 料金の目安 | 月 10万トレースまで無料枠あり。それ以降は記録・取得したトレース数で課金 |

マイクロサービスのように呼び出し先が増えてくると、ログだけでは追いにくくなるためトレースの威力が大きくなる。

---

## B. CloudWatch Synthetics（外形監視）

本編の監視は「AWS の中（Lambda や API Gateway のメトリクス）」からシステムを見ていた。しかし、CloudFront の設定ミスや DNS・証明書切れなど、**利用者のブラウザから見たときにだけ壊れている障害** は、内部メトリクスだけでは気づけないことがある。

**CloudWatch Synthetics** は、外から定期的に URL やブラウザ操作（Canary と呼ばれるスクリプト）を実行し、利用者と同じ目線で正常性を確かめる **外形監視**（Synthetic Monitoring）の仕組み。

| | 内部監視（本編） | 外形監視（Synthetics） |
|---|---|---|
| 見る場所 | Lambda・API Gateway・RDS のメトリクス | 実際の公開 URL（`https://xxxx.cloudfront.net/`） |
| 気づけるもの | アプリの例外、DB の負荷、worker 停止 | DNS・証明書期限切れ、CloudFront の誤設定、画面の描画崩れ |
| 料金 | 無料枠内 | 1回実行ごとに課金（1分おきに回すと月 約 $50 以上になるため、間隔や利用場面に注意） |

実は、このプロジェクトで作ってきた死活監視ツールそのものが「簡易版の外形監視」に当たる。

---

## C. 複合アラームと異常検出

### 複合アラーム（Composite Alarm）

障害が 1つ起きると、関連するアラームが一斉に鳴って通知が大量に届くことがある（**アラート疲れ**）。
**複合アラーム** は、「アラーム A **AND** アラーム B が両方 `ALARM` のときだけ通知する」「メンテナンス中フラグが `OK` のときだけ通知する」のように、複数アラームを論理式でまとめられる。

### 異常検出（Anomaly Detection）

アクセスの多い昼間と少ない深夜では、正常なリクエスト数や CPU 使用率が大きく異なる。固定のしきい値（例：`> 100`）では昼間に誤報が出たり、深夜の異常を見逃したりする。

**異常検出** を使うと、CloudWatch が過去 2週間のデータから「いつもの時間帯の波（帯）」を機械学習で作り、その帯から外れたときだけ `ALARM` にできる（異常検出アラームは追加料金がかかる）。

---

## D. アラームによるデプロイの自動ロールバック

Phase 6 では起動時の `/healthz`、Phase 7 では ECS のサーキットブレーカーでデプロイの失敗を検知した。
しかし「起動は成功したのに、本番リクエストを処理すると 500 エラーが急増する」ようなバグは、起動チェックだけでは見抜けない。

**AWS CodeDeploy** や **CloudFormation のロールバックトリガー** に CloudWatch アラーム（例：`ApiErrors`・`Api5xx`）を紐づけると、デプロイ直後の監視期間中にアラームが鳴った瞬間に **自動で前のバージョンへロールバック** できる。Lambda ではトラフィックを 10% だけ新バージョンに流して様子を見る **カナリアデプロイ** とも組み合わせられる。

---

## E. Slack / Teams 通知（Amazon Q Developer in chat applications）

本編では SNS からメールで通知を受け取った。チーム開発の実務では、メールだと埋もれやすいため **Slack** や **Microsoft Teams** の専用チャンネルに流すのが一般的。

| 構成 | 流れ |
|---|---|
| 本編 | `CloudWatch アラーム → SNS → E メール` |
| チャット通知 | `CloudWatch アラーム → SNS → Amazon Q Developer in chat applications（旧 AWS Chatbot）→ Slack / Teams` |

SNS トピックを挟んでおけば、アラーム側を変えずに購読先をメールから Slack へ簡単に増やせる（SNS を使う大きな利点の 1つ）。

---

## F. OpenTelemetry と外部監視ツール

AWS だけで完結するなら CloudWatch が最も手軽で連携も強い。一方で、複数クラウドやオンプレミスをまとめて監視したい場合や、より高機能な画面・検索が欲しい現場では、外部の監視サービス（**Datadog**・**New Relic**・**Grafana + Prometheus** など）がよく使われる。

そのとき、特定の会社専用のライブラリではなく **OpenTelemetry**（ログ・メトリクス・トレースを集める共通規格）でアプリを書いておくと、送り先を CloudWatch / X-Ray から Datadog や Grafana へ切り替えやすくなる。

---

## 参考

- [AWS X-Ray 開発者ガイド: AWS X-Ray とは](https://docs.aws.amazon.com/ja_jp/xray/latest/devguide/aws-xray.html)
- [Amazon CloudWatch: Synthetics Canary の使用](https://docs.aws.amazon.com/ja_jp/AmazonCloudWatch/latest/monitoring/CloudWatch_Synthetics_Canaries.html)
- [Amazon CloudWatch: 複合アラームの作成](https://docs.aws.amazon.com/ja_jp/AmazonCloudWatch/latest/monitoring/Create_Composite_Alarm.html)
- [Amazon CloudWatch: 異常検出の使用](https://docs.aws.amazon.com/ja_jp/AmazonCloudWatch/latest/monitoring/CloudWatch_Anomaly_Detection.html)
- [AWS CloudFormation: ロールバックトリガーの使用](https://docs.aws.amazon.com/ja_jp/AWSCloudFormation/latest/UserGuide/using-cfn-rollback-triggers.html)
- [Amazon Q Developer in chat applications（旧 AWS Chatbot）](https://docs.aws.amazon.com/ja_jp/chatbot/latest/adminguide/what-is.html)
