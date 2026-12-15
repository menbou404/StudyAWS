import * as path from 'node:path';
import {
  ArnFormat,
  CfnOutput,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  StackProps,
  aws_apigatewayv2 as apigwv2,
  aws_apigatewayv2_integrations as integrations,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as cwActions,
  aws_ec2 as ec2,
  aws_ecr as ecr,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_logs as logs,
  aws_rds as rds,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_sns as sns,
  aws_ssm as ssm,
  custom_resources as cr,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { parseAllowedCidrs } from './allowed-cidrs';
import { parseAppVersion } from './app-version';
import { buildIpRestrictCode } from './ip-restrict-function';

export interface AppStackProps extends StackProps {
  readonly vpc: ec2.IVpc;
  readonly dbSecurityGroup: ec2.ISecurityGroup;
  readonly database: rds.IDatabaseInstance;
  readonly allowedCidrs: string[];
  readonly appVersion: string;
}

const LAMBDA_SUBNETS = [
  { id: 'LambdaSubnetA', az: 'ap-southeast-2a', cidr: '10.1.10.0/24' },
  { id: 'LambdaSubnetB', az: 'ap-southeast-2b', cidr: '10.1.11.0/24' },
] as const;

const API_PATHS = ['/api/*', '/healthz', '/docs', '/openapi.json'] as const;

export class AppStack extends Stack {
  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);

    // Phase 4 手順2・Phase 8 手順5：入口の制限を App に閉じ込め、直接の利用でも /0 を拒否する。
    const allowedCidrs = parseAllowedCidrs(props.allowedCidrs.join(','));
    const appVersion = parseAppVersion(props.appVersion);

    // Phase 8 手順5：VPC 内の Lambda はパブリック IP を持てないため、NAT ゲートウェイ経由で外へ出る。
    // 毎日の statuspage-destroy で NAT ごと消して待機費を 0 にするため、Network ではなく App に置く。
    const natEip = new ec2.CfnEIP(this, 'NatEip', { domain: 'vpc' });
    const natGateway = new ec2.CfnNatGateway(this, 'NatGateway', {
      allocationId: natEip.attrAllocationId,
      subnetId: props.vpc.publicSubnets[0].subnetId,
    });
    const lambdaRouteTable = new ec2.CfnRouteTable(this, 'LambdaRouteTable', {
      vpcId: props.vpc.vpcId,
    });
    const natRoute = new ec2.CfnRoute(this, 'LambdaDefaultRoute', {
      routeTableId: lambdaRouteTable.ref,
      destinationCidrBlock: '0.0.0.0/0',
      natGatewayId: natGateway.ref,
    });

    const lambdaSubnetAssocs: ec2.CfnSubnetRouteTableAssociation[] = [];
    const lambdaSubnets: ec2.ISubnet[] = LAMBDA_SUBNETS.map(def => {
      const cfnSubnet = new ec2.CfnSubnet(this, def.id, {
        vpcId: props.vpc.vpcId,
        availabilityZone: def.az,
        cidrBlock: def.cidr,
        mapPublicIpOnLaunch: false,
      });
      lambdaSubnetAssocs.push(new ec2.CfnSubnetRouteTableAssociation(this, `${def.id}RouteAssoc`, {
        subnetId: cfnSubnet.ref,
        routeTableId: lambdaRouteTable.ref,
      }));
      return ec2.Subnet.fromSubnetAttributes(this, `${def.id}Ref`, {
        subnetId: cfnSubnet.ref,
        availabilityZone: def.az,
        routeTableId: lambdaRouteTable.ref,
      });
    });

    // Phase 8 手順5：Lambda は受信不要だが、RDS・Secrets Manager・監視対象 URL への送信が必要。
    const lambdaSg = new ec2.SecurityGroup(this, 'LambdaSecurityGroup', {
      vpc: props.vpc,
      description: 'statuspage lambda',
      allowAllOutbound: true,
    });

    // Phase 3 手順2・Phase 8 手順5：L1 ルールを App に所有させ、片付けで DB の受信も閉じる（循環参照回避）。
    new ec2.CfnSecurityGroupIngress(this, 'DatabaseFromLambda', {
      groupId: props.dbSecurityGroup.securityGroupId,
      sourceSecurityGroupId: lambdaSg.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: 5432,
      toPort: 5432,
      description: 'from lambda',
    });

    // Phase 7 手順4-8・Phase 8 手順5：実行が終わっても調査できるよう、ログは1週間残して App と一緒に消す。
    const apiLogs = new logs.LogGroup(this, 'ApiLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const workerLogs = new logs.LogGroup(this, 'WorkerLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Phase 8 手順5：API Gateway 直叩きを防ぐ合言葉をデプロイ時に自動生成する（リポジトリに秘密を書かない）。
    // onCreate のみ指定することで、通常のアプリ更新では変わらず、destroy → 再作成のたびに更新される。
    const originVerifyResource = new cr.AwsCustomResource(this, 'OriginVerifyToken', {
      onCreate: {
        service: 'SecretsManager',
        action: 'getRandomPassword',
        parameters: { PasswordLength: 32, ExcludePunctuation: true },
        physicalResourceId: cr.PhysicalResourceId.of('statuspage-origin-verify-token'),
        outputPaths: ['RandomPassword'],
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([new iam.PolicyStatement({
        actions: ['secretsmanager:GetRandomPassword'],
        resources: ['*'],
      })]),
      installLatestAwsSdk: false,
      logGroup: apiLogs,
    });
    const originVerifyToken = originVerifyResource.getResponseField('RandomPassword');

    // Phase 7 手順2・Phase 8 手順5：Registry とは名前で参照し、毎日の App 削除と ECR の寿命を分ける。
    const repository = ecr.Repository.fromRepositoryName(this, 'Repository', 'statuspage');
    const secretArn = this.formatArn({
      service: 'secretsmanager',
      resource: 'secret',
      resourceName: 'statuspage/db-app-??????',
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });

    const createLambda = (
      fnId: string,
      handler: string,
      timeout: Duration,
      logGroup: logs.ILogGroup,
      extraEnv: Record<string, string> = {},
    ): lambda.DockerImageFunction => {
      // Phase 8 手順2・5：Phase 7 と同じ ARM64 イメージを使い、エントリーポイントとコマンドだけ上書きする。
      const fn = new lambda.DockerImageFunction(this, fnId, {
        architecture: lambda.Architecture.ARM_64,
        memorySize: 512,
        timeout,
        code: lambda.DockerImageCode.fromEcr(repository, {
          tagOrDigest: appVersion,
          entrypoint: ['/app/.venv/bin/python', '-m', 'awslambdaric'],
          cmd: [handler],
        }),
        vpc: props.vpc,
        vpcSubnets: { subnets: lambdaSubnets },
        securityGroups: [lambdaSg],
        logGroup,
        // Lambda には ECS の secrets がないため、パスワードの値ではなくシークレット名だけを渡し、起動時に読む。
        environment: {
          APP_VERSION: appVersion,
          DB_HOST: props.database.dbInstanceEndpointAddress,
          DB_SECRET_ID: 'statuspage/db-app',
          ...extraEnv,
        },
      });
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [secretArn],
      }));
      fn.node.addDependency(natRoute);
      for (const assoc of lambdaSubnetAssocs) {
        fn.node.addDependency(assoc);
      }
      return fn;
    };

    const apiFn = createLambda(
      'ApiFunction',
      'statuspage.lambda_handler.api_handler',
      Duration.seconds(30),
      apiLogs,
      { ORIGIN_VERIFY_TOKEN: originVerifyToken },
    );
    const workerFn = createLambda(
      'WorkerFunction',
      'statuspage.lambda_handler.worker_handler',
      Duration.seconds(45),
      workerLogs,
    );

    // Phase 8 手順2-4・5：常駐 worker をやめ、EventBridge から1分ごとに run_once() を1回だけ呼ぶ。
    new events.Rule(this, 'WorkerSchedule', {
      schedule: events.Schedule.rate(Duration.minutes(1)),
      targets: [new targets.LambdaFunction(workerFn)],
    });

    // Phase 8 手順5：REST API より安く速い HTTP API で FastAPI（Mangum）を公開する。
    const httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      defaultIntegration: new integrations.HttpLambdaIntegration('ApiIntegration', apiFn),
    });

    // Phase 8 手順3：S3 はパブリックアクセスを全ブロックし、OAC 経由で CloudFront からだけ読ませる。
    const frontendBucket = new s3.Bucket(this, 'FrontendBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // Phase 8 手順5：エッジで送信元 IP を確認し、allowedCidrs 以外を 403 で拒否する。
    const ipRestrictFn = new cloudfront.Function(this, 'IpRestrictFunction', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(buildIpRestrictCode(allowedCidrs)),
    });
    const viewerRequestAuth: cloudfront.FunctionAssociation[] = [{
      function: ipRestrictFn,
      eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
    }];

    const apiDomain = Fn.select(2, Fn.split('/', httpApi.apiEndpoint));
    const apiOrigin = new origins.HttpOrigin(apiDomain, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      customHeaders: { 'X-Origin-Verify': originVerifyToken },
    });
    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: apiOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      functionAssociations: viewerRequestAuth,
    };

    // Phase 8 手順3・5：静的画面（S3）と API（API Gateway）を同じドメインの後ろにまとめ、CORS を不要にする。
    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(frontendBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        functionAssociations: viewerRequestAuth,
      },
      additionalBehaviors: Object.fromEntries(API_PATHS.map(route => [route, apiBehavior])),
    });

    // Phase 8 手順5・8：静的ファイルを S3 へ配置し、CloudFront のキャッシュを自動で無効化する。
    new s3deploy.BucketDeployment(this, 'FrontendDeployment', {
      sources: [s3deploy.Source.asset(path.join(__dirname, '../../app/frontend'))],
      destinationBucket: frontendBucket,
      distribution,
      distributionPaths: ['/*'],
      logGroup: apiLogs,
    });

    // Phase 9 手順2・5：通知用 SNS トピックは手作業で作成して購読確認を維持し、ARN だけ SSM から参照する。
    // lookup を使わないため、認証情報なしでも cdk synth が通る。
    const alertTopicArn = ssm.StringParameter.valueForStringParameter(this, '/statuspage/alert-topic-arn');
    const alertTopic = sns.Topic.fromTopicArn(this, 'AlertTopic', alertTopicArn);
    const snsAction = new cwActions.SnsAction(alertTopic);

    // Phase 9 手順5：JSON 構造化ログからアプリ固有の数値（DOWN 数・監視実行数）をカスタムメトリクス化する。
    const targetDownFilter = new logs.MetricFilter(this, 'TargetDownMetricFilter', {
      logGroup: workerLogs,
      filterPattern: logs.FilterPattern.all(
        logs.FilterPattern.stringValue('$.event', '=', 'check_result'),
        logs.FilterPattern.booleanValue('$.ok', false),
      ),
      metricNamespace: 'StatusPage',
      metricName: 'TargetDownCount',
      metricValue: '1',
      defaultValue: 0,
    });
    new logs.MetricFilter(this, 'WorkerCheckRunsMetricFilter', {
      logGroup: workerLogs,
      filterPattern: logs.FilterPattern.stringValue('$.event', '=', 'check_summary'),
      metricNamespace: 'StatusPage',
      metricName: 'WorkerCheckRuns',
      metricValue: '1',
    });

    // Phase 9 手順3・5：標準解像度アラーム 4個（常時無料枠 10個以内）を App に置き、destroy で一緒に消す。
    const alarmPeriod = Duration.minutes(5);
    const createAlertAlarm = (
      alarmId: string,
      propsAlarm: Omit<cloudwatch.AlarmProps, 'evaluationPeriods'>,
    ): cloudwatch.Alarm => {
      const alarm = new cloudwatch.Alarm(this, alarmId, {
        evaluationPeriods: 1,
        ...propsAlarm,
      });
      alarm.addAlarmAction(snsAction);
      alarm.addOkAction(snsAction);
      return alarm;
    };

    createAlertAlarm('ApiErrorsAlarm', {
      alarmDescription: 'api Lambda でエラーが発生した',
      metric: apiFn.metricErrors({ period: alarmPeriod, statistic: 'Sum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    createAlertAlarm('WorkerErrorsAlarm', {
      alarmDescription: 'worker Lambda でエラーが発生した',
      metric: workerFn.metricErrors({ period: alarmPeriod, statistic: 'Sum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    // Phase 1・Phase 9 手順7：監視ジョブ自体が止まったことを、データ欠損を異常扱い（BREACHING）して検知する。
    createAlertAlarm('WorkerSilentAlarm', {
      alarmDescription: 'worker Lambda が 5分間 1回も実行されていない（ハートビート停止）',
      metric: workerFn.metricInvocations({ period: alarmPeriod, statistic: 'Sum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    createAlertAlarm('Api5xxAlarm', {
      alarmDescription: 'API Gateway が 5xx サーバーエラーを返した',
      metric: httpApi.metricServerError({ period: alarmPeriod, statistic: 'Sum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Phase 9 手順3・5：障害時に1枚目で全体を見渡すダッシュボードをコード化する（無料枠 3個以内）。
    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: 'StatusPage',
    });
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'API Gateway リクエスト・エラー',
        width: 12,
        left: [
          httpApi.metricCount({ period: alarmPeriod, statistic: 'Sum', label: 'Requests' }),
          httpApi.metricClientError({ period: alarmPeriod, statistic: 'Sum', label: '4xx' }),
          httpApi.metricServerError({ period: alarmPeriod, statistic: 'Sum', label: '5xx' }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'API Gateway レイテンシ (ms)',
        width: 12,
        left: [
          httpApi.metricLatency({ period: alarmPeriod, statistic: 'Average', label: 'Average' }),
          httpApi.metricLatency({ period: alarmPeriod, statistic: 'p95', label: 'p95' }),
        ],
      }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'api Lambda 呼び出し・エラー',
        width: 12,
        left: [
          apiFn.metricInvocations({ period: alarmPeriod, statistic: 'Sum', label: 'Invocations' }),
          apiFn.metricErrors({ period: alarmPeriod, statistic: 'Sum', label: 'Errors' }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'api Lambda 実行時間 (ms)',
        width: 12,
        left: [
          apiFn.metricDuration({ period: alarmPeriod, statistic: 'Average', label: 'Average' }),
          apiFn.metricDuration({ period: alarmPeriod, statistic: 'p95', label: 'p95' }),
        ],
      }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'worker Lambda 呼び出し・エラー・DOWN 数',
        width: 12,
        left: [
          workerFn.metricInvocations({ period: alarmPeriod, statistic: 'Sum', label: 'Invocations' }),
          workerFn.metricErrors({ period: alarmPeriod, statistic: 'Sum', label: 'Errors' }),
          targetDownFilter.metric({ period: alarmPeriod, statistic: 'Sum', label: 'TargetDownCount' }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'worker Lambda 実行時間 (ms)',
        width: 12,
        left: [
          workerFn.metricDuration({ period: alarmPeriod, statistic: 'Average', label: 'Average' }),
          workerFn.metricDuration({ period: alarmPeriod, statistic: 'p95', label: 'p95' }),
        ],
      }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'RDS CPU (%)・接続数',
        width: 12,
        left: [props.database.metricCPUUtilization({ period: alarmPeriod, statistic: 'Average', label: 'CPU %' })],
        right: [props.database.metricDatabaseConnections({ period: alarmPeriod, statistic: 'Average', label: 'Connections' })],
      }),
      new cloudwatch.GraphWidget({
        title: 'RDS 空きストレージ (Bytes)',
        width: 12,
        left: [props.database.metricFreeStorageSpace({ period: alarmPeriod, statistic: 'Average', label: 'FreeStorage' })],
      }),
    );

    // Phase 8 手順5：利用する CloudFront の URL と、直叩き拒否を検証する API Gateway の URL を出力する。
    new CfnOutput(this, 'CloudFrontUrl', { value: `https://${distribution.distributionDomainName}` });
    new CfnOutput(this, 'ApiUrl', { value: httpApi.apiEndpoint });
  }
}
