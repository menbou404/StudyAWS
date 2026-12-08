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

    // Phase 8 手順5：利用する CloudFront の URL と、直叩き拒否を検証する API Gateway の URL を出力する。
    new CfnOutput(this, 'CloudFrontUrl', { value: `https://${distribution.distributionDomainName}` });
    new CfnOutput(this, 'ApiUrl', { value: httpApi.apiEndpoint });
  }
}
