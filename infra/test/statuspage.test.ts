import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { App, ArnFormat, Environment } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AppStack } from '../lib/app-stack';
import { DatabaseStack } from '../lib/database-stack';
import { NetworkStack } from '../lib/network-stack';
import { PipelineStack } from '../lib/pipeline-stack';
import { RegistryStack } from '../lib/registry-stack';

const config = JSON.parse(readFileSync(path.join(__dirname, '../cdk.json'), 'utf8'));
const allowedCidrs = ['203.0.113.10/32', '198.51.100.20/32'];
const appVersion = '0123456789abcdef0123456789abcdef01234567';

function createStacks(cidrs: string[] = [], env: Environment = { region: 'ap-southeast-2' }) {
  // 実行時と同じ feature flags を使い、アカウント情報や AWS lookup に依存させない。
  const app = new App({ context: config.context });
  const network = new NetworkStack(app, 'StatuspageNetwork', { env });
  const database = new DatabaseStack(app, 'StatuspageDatabase', {
    env,
    vpc: network.vpc,
    dbSecurityGroup: network.dbSecurityGroup,
  });
  const application = new AppStack(app, 'StatuspageApp', {
    env,
    vpc: network.vpc,
    dbSecurityGroup: network.dbSecurityGroup,
    database: database.instance,
    allowedCidrs: cidrs,
    appVersion,
  });
  const registry = new RegistryStack(app, 'StatuspageRegistry', { env });
  const pipeline = new PipelineStack(app, 'StatuspagePipeline', { env, githubRepo: 'owner/repo' });
  return { app, network, database, application, registry, pipeline };
}

function singleResource(template: Template, type: string, properties: Record<string, unknown>) {
  const resources = Object.entries(template.findResources(type, { Properties: properties }));
  expect(resources).toHaveLength(1);
  const [id, resource] = resources[0];
  return { id, properties: resource.Properties };
}

function group(template: Template, description: string) {
  return singleResource(template, 'AWS::EC2::SecurityGroup', { GroupDescription: description });
}

function groupId(id: string) {
  return { 'Fn::GetAtt': [id, 'GroupId'] };
}

function ingressRules(template: Template) {
  const inline = Object.entries(template.findResources('AWS::EC2::SecurityGroup')).flatMap(
    ([id, resource]) => (resource.Properties.SecurityGroupIngress ?? []).map(
      (rule: Record<string, unknown>) => ({ GroupId: groupId(id), ...rule }),
    ),
  );
  const standalone = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress'))
    .map(resource => resource.Properties);
  return [...inline, ...standalone];
}

function imageLambdas(template: Template) {
  return Object.entries(template.findResources('AWS::Lambda::Function', {
    Properties: { PackageType: 'Image' },
  }));
}

describe('Phase 5〜9 のスタック', () => {
  const stacks = createStacks(allowedCidrs);
  const assembly = stacks.app.synth();
  const network = Template.fromStack(stacks.network);
  const database = Template.fromStack(stacks.database);
  const application = Template.fromStack(stacks.application);

  test('アカウントが決まった5スタックもキャッシュなしでコンテキストを問い合わせない', () => {
    // App は cdk.context.json を直接読まないが、CLI 経由のキャッシュでも不具合を隠さない。
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      CDK_CONTEXT_JSON: '{}',
      CONTEXT_OVERFLOW_LOCATION_ENV: '',
    });
    try {
      const concreteStacks = createStacks([], {
        // 実在のアカウントではなく、CodeBuild と同じ環境確定時の挙動を再現するダミー。
        account: '123456789012',
        region: 'ap-southeast-2',
      });
      const concreteAssembly = concreteStacks.app.synth();
      expect(concreteAssembly.stacks).toHaveLength(5);
      expect(concreteAssembly.manifest.missing ?? []).toEqual([]);
    } finally {
      environment.restore();
    }
  });

  test('NetworkStack の AZ は Phase 5 で決めた2つに固定する', () => {
    expect(stacks.network.availabilityZones).toEqual(['ap-southeast-2a', 'ap-southeast-2b']);
  });

  test('VPC は2 AZ の public と isolated に分け、Network には NAT を作らない', () => {
    network.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: '10.1.0.0/16' });
    network.resourceCountIs('AWS::EC2::NatGateway', 0);
    network.resourceCountIs('AWS::EC2::Subnet', 4);
    const subnets = Object.values(network.findResources('AWS::EC2::Subnet'));
    expect(subnets.map(subnet => subnet.Properties.AvailabilityZone).sort()).toEqual([
      'ap-southeast-2a', 'ap-southeast-2a', 'ap-southeast-2b', 'ap-southeast-2b',
    ]);
    expect(subnets.every(subnet => subnet.Properties.CidrBlock.endsWith('/24'))).toBe(true);
    const publicSubnets = subnets.filter(subnet => subnet.Properties.MapPublicIpOnLaunch);
    expect(publicSubnets).toHaveLength(2);
    network.resourceCountIs('AWS::EC2::Route', 2);
    network.hasResourceProperties('Custom::VpcRestrictDefaultSG', {});
  });

  test('DB の SG は Network が所有し、受信も通常の送信も許可しない', () => {
    network.resourceCountIs('AWS::EC2::SecurityGroup', 1);
    const dbSg = group(network, 'statuspage db');
    expect(ingressRules(network)).toEqual([]);
    expect(dbSg.properties.SecurityGroupEgress).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }),
    ]));
  });

  test('RDS は非公開の単一 AZ で PostgreSQL の復元元バージョンを引き継ぎ、削除時に保存する', () => {
    database.resourceCountIs('AWS::RDS::DBInstance', 1);
    database.hasResource('AWS::RDS::DBInstance', {
      DeletionPolicy: 'Snapshot',
      UpdateReplacePolicy: 'Snapshot',
      Properties: Match.objectLike({
        DBInstanceIdentifier: 'statuspage-db',
        DBSnapshotIdentifier: 'statuspage-db-phase4-final',
        DBInstanceClass: 'db.t4g.micro',
        Engine: 'postgres',
        EngineVersion: Match.absent(),
        AvailabilityZone: 'ap-southeast-2a',
        PubliclyAccessible: false,
        MultiAZ: false,
        StorageType: 'gp3',
        AllocatedStorage: '20',
        MaxAllocatedStorage: Match.absent(),
        BackupRetentionPeriod: 1,
        DeletionProtection: false,
        AutoMinorVersionUpgrade: true,
        VPCSecurityGroups: [stacks.database.resolve(stacks.network.dbSecurityGroup.securityGroupId)],
      }),
    });
    const subnetGroup = singleResource(database, 'AWS::RDS::DBSubnetGroup', {});
    expect(subnetGroup.properties.SubnetIds).toEqual(stacks.network.vpc.isolatedSubnets.map(
      subnet => stacks.database.resolve(subnet.subnetId),
    ));
    database.resourceCountIs('AWS::SecretsManager::Secret', 1);
    database.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: Match.absent(),
      GenerateSecretString: Match.objectLike({ SecretStringTemplate: '{"username":"postgres"}' }),
    });
  });

  test('全スタックの SG は全世界からの受信を許可しない', () => {
    for (const template of [network, database, application]) {
      for (const rule of ingressRules(template)) {
        expect(rule.CidrIp).not.toBe('0.0.0.0/0');
        expect(rule.CidrIpv6).not.toBe('::/0');
      }
    }
  });

  test('App は Lambda 用プライベートサブネット2つと NAT ゲートウェイ1個を所有する', () => {
    application.resourceCountIs('AWS::EC2::EIP', 1);
    application.resourceCountIs('AWS::EC2::NatGateway', 1);
    const nat = singleResource(application, 'AWS::EC2::NatGateway', {});
    expect(nat.properties.SubnetId).toEqual(
      stacks.application.resolve(stacks.network.vpc.publicSubnets[0].subnetId),
    );
    application.resourceCountIs('AWS::EC2::Subnet', 2);
    const subnets = Object.values(application.findResources('AWS::EC2::Subnet'));
    expect(subnets.map(s => [s.Properties.AvailabilityZone, s.Properties.CidrBlock]).sort()).toEqual([
      ['ap-southeast-2a', '10.1.10.0/24'],
      ['ap-southeast-2b', '10.1.11.0/24'],
    ]);
    expect(subnets.every(s => s.Properties.MapPublicIpOnLaunch === false)).toBe(true);
    application.resourceCountIs('AWS::EC2::Route', 1);
    application.hasResourceProperties('AWS::EC2::Route', {
      DestinationCidrBlock: '0.0.0.0/0',
      NatGatewayId: { Ref: nat.id },
    });
    application.resourceCountIs('AWS::EC2::SubnetRouteTableAssociation', 2);
  });

  test('DB の受信は App 所有の lambda SG からの TCP 5432 の1ルールだけ', () => {
    application.resourceCountIs('AWS::EC2::SecurityGroup', 1);
    const lambdaSg = group(application, 'statuspage lambda');
    // Lambda SG 自体にインバウンドはなく、外向き通信のみ許可する。
    expect(ingressRules(application).filter(
      rule => JSON.stringify(rule.GroupId) === JSON.stringify(groupId(lambdaSg.id)),
    )).toEqual([]);
    expect(lambdaSg.properties.SecurityGroupEgress).toEqual([
      expect.objectContaining({ CidrIp: '0.0.0.0/0', IpProtocol: '-1' }),
    ]);

    const dbId = stacks.application.resolve(stacks.network.dbSecurityGroup.securityGroupId);
    const rules = ingressRules(application).filter(
      rule => JSON.stringify(rule.GroupId) === JSON.stringify(dbId),
    );
    expect(rules).toEqual([{
      GroupId: dbId,
      SourceSecurityGroupId: groupId(lambdaSg.id),
      IpProtocol: 'tcp',
      FromPort: 5432,
      ToPort: 5432,
      Description: 'from lambda',
    }]);
    database.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
  });

  test('依存関係は App → Database・Network、Database → Network のみで Registry と Pipeline は独立する', () => {
    expect(stacks.network.dependencies).toEqual([]);
    expect(stacks.database.dependencies).toEqual([stacks.network]);
    expect(stacks.application.dependencies).toEqual(expect.arrayContaining([stacks.network, stacks.database]));
    expect(stacks.application.dependencies).toHaveLength(2);
    expect(stacks.registry.dependencies).toEqual([]);
    expect(stacks.pipeline.dependencies).toEqual([]);
    for (const stack of [stacks.registry, stacks.pipeline]) {
      expect(JSON.stringify(Template.fromStack(stack).toJSON())).not.toContain('Fn::ImportValue');
    }
    const pipelineArtifact = assembly.getStackArtifact(stacks.pipeline.artifactId);
    expect(pipelineArtifact.dependencies.filter(dependency => dependency.manifest.type === 'aws:cloudformation:stack')).toEqual([]);
    for (const stack of assembly.stacks) {
      expect(stack.environment.region).toBe('ap-southeast-2');
      if (stack.id !== stacks.pipeline.artifactId) {
        expect(stack.dependencies.map(dependency => dependency.id)).not.toContain(stacks.pipeline.artifactId);
      }
    }
  });

  test('App は ECS・ALB・ASG・起動テンプレートを作らない', () => {
    for (const type of [
      'AWS::ECS::Cluster',
      'AWS::ECS::Service',
      'AWS::ECS::TaskDefinition',
      'AWS::ElasticLoadBalancingV2::LoadBalancer',
      'AWS::AutoScaling::AutoScalingGroup',
      'AWS::EC2::LaunchTemplate',
    ]) {
      application.resourceCountIs(type, 0);
    }
  });

  test('Lambda 2つは ARM64 コンテナイメージで、環境変数に DB パスワードを書かない', () => {
    const fns = imageLambdas(application);
    expect(fns).toHaveLength(2);
    const lambdaSg = group(application, 'statuspage lambda');
    const subnetIds = Object.keys(application.findResources('AWS::EC2::Subnet')).map(id => ({ Ref: id }));

    const byCmd = Object.fromEntries(fns.map(([id, res]) => [
      res.Properties.ImageConfig.Command[0],
      { id, props: res.Properties },
    ]));

    for (const [cmd, timeout] of [
      ['statuspage.lambda_handler.api_handler', 30],
      ['statuspage.lambda_handler.worker_handler', 45],
    ] as const) {
      const fn = byCmd[cmd];
      expect(fn).toBeDefined();
      expect(fn.props).toMatchObject({
        PackageType: 'Image',
        Architectures: ['arm64'],
        MemorySize: 512,
        Timeout: timeout,
        ImageConfig: {
          EntryPoint: ['/app/.venv/bin/python', '-m', 'awslambdaric'],
          Command: [cmd],
        },
        VpcConfig: {
          SecurityGroupIds: [groupId(lambdaSg.id)],
          SubnetIds: expect.arrayContaining(subnetIds),
        },
      });
      const imageUriParts = fn.props.Code.ImageUri['Fn::Join'][1];
      expect(imageUriParts.at(-1)).toBe(`/statuspage:${appVersion}`);

      const envVars = fn.props.Environment.Variables;
      expect(envVars.APP_VERSION).toBe(appVersion);
      expect(envVars.DB_HOST).toEqual(
        stacks.application.resolve(stacks.database.instance.dbInstanceEndpointAddress),
      );
      expect(envVars.DB_SECRET_ID).toBe('statuspage/db-app');
      expect(envVars.DB_PASSWORD).toBeUndefined();
      expect(envVars.DATABASE_URL).toBeUndefined();
      if (cmd.endsWith('api_handler')) {
        expect(envVars.ORIGIN_VERIFY_TOKEN).toEqual({ 'Fn::GetAtt': [expect.any(String), 'RandomPassword'] });
      } else {
        expect(envVars.ORIGIN_VERIFY_TOKEN).toBeUndefined();
      }
    }
  });

  test('Secrets Manager の読み取り権限はアプリ Lambda 2つの実行ロールだけに限定する', () => {
    application.resourceCountIs('AWS::SecretsManager::Secret', 0);
    const secretArn = stacks.application.resolve(stacks.application.formatArn({
      service: 'secretsmanager', resource: 'secret', resourceName: 'statuspage/db-app-??????',
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    }));
    const appRoleIds = imageLambdas(application).map(([, res]) => res.Properties.Role['Fn::GetAtt'][0]);
    expect(new Set(appRoleIds).size).toBe(2);

    const policies = Object.values(application.findResources('AWS::IAM::Policy'));
    const secretReaders: string[] = [];
    for (const policy of policies) {
      for (const statement of policy.Properties.PolicyDocument.Statement) {
        if ([statement.Action].flat().includes('secretsmanager:GetSecretValue')) {
          expect(statement.Resource).toEqual(secretArn);
          for (const role of policy.Properties.Roles) {
            expect(appRoleIds).toContain(role.Ref);
            secretReaders.push(role.Ref);
          }
        }
      }
    }
    expect(new Set(secretReaders)).toEqual(new Set(appRoleIds));
  });

  test('EventBridge は1分ごとに worker Lambda を呼び出す', () => {
    const workerFn = imageLambdas(application).find(
      ([, res]) => res.Properties.ImageConfig.Command[0] === 'statuspage.lambda_handler.worker_handler',
    );
    expect(workerFn).toBeDefined();
    application.resourceCountIs('AWS::Events::Rule', 1);
    application.hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'rate(1 minute)',
      State: 'ENABLED',
      Targets: Match.arrayWith([
        Match.objectLike({ Arn: { 'Fn::GetAtt': [workerFn![0], 'Arn'] } }),
      ]),
    });
  });

  test('API Gateway (HTTP API) は api Lambda に統合される', () => {
    const apiFn = imageLambdas(application).find(
      ([, res]) => res.Properties.ImageConfig.Command[0] === 'statuspage.lambda_handler.api_handler',
    );
    expect(apiFn).toBeDefined();
    application.resourceCountIs('AWS::ApiGatewayV2::Api', 1);
    application.hasResourceProperties('AWS::ApiGatewayV2::Api', { ProtocolType: 'HTTP' });
    application.hasResourceProperties('AWS::ApiGatewayV2::Integration', {
      IntegrationType: 'AWS_PROXY',
      IntegrationUri: { 'Fn::GetAtt': [apiFn![0], 'Arn'] },
      PayloadFormatVersion: '2.0',
    });
  });

  test('S3 は非公開・暗号化・自動削除で、CloudFront が OAC と IP 制限・オリジン検証ヘッダーで配信する', () => {
    application.resourceCountIs('AWS::S3::Bucket', 1);
    application.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Delete',
      UpdateReplacePolicy: 'Delete',
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: Match.arrayWith([
            Match.objectLike({ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }),
          ]),
        },
      }),
    });

    application.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    const cfFn = singleResource(application, 'AWS::CloudFront::Function', {});
    expect(cfFn.properties.FunctionConfig.Runtime).toBe('cloudfront-js-2.0');

    const dist = singleResource(application, 'AWS::CloudFront::Distribution', {});
    const distConfig = dist.properties.DistributionConfig;
    expect(distConfig.DefaultRootObject).toBe('index.html');
    expect(distConfig.DefaultCacheBehavior).toMatchObject({
      ViewerProtocolPolicy: 'redirect-to-https',
      FunctionAssociations: [{
        EventType: 'viewer-request',
        FunctionARN: { 'Fn::GetAtt': [cfFn.id, 'FunctionARN'] },
      }],
    });

    const apiOrigin = distConfig.Origins.find(
      (origin: { OriginCustomHeaders?: unknown[] }) => origin.OriginCustomHeaders,
    );
    expect(apiOrigin).toBeDefined();
    expect(apiOrigin.OriginCustomHeaders).toEqual([{
      HeaderName: 'X-Origin-Verify',
      HeaderValue: { 'Fn::GetAtt': [expect.any(String), 'RandomPassword'] },
    }]);

    const paths = distConfig.CacheBehaviors.map((b: { PathPattern: string }) => b.PathPattern);
    expect(paths).toEqual(['/api/*', '/healthz', '/docs', '/openapi.json']);
    for (const behavior of distConfig.CacheBehaviors) {
      expect(behavior).toMatchObject({
        ViewerProtocolPolicy: 'redirect-to-https',
        TargetOriginId: apiOrigin.Id,
        FunctionAssociations: [{
          EventType: 'viewer-request',
          FunctionARN: { 'Fn::GetAtt': [cfFn.id, 'FunctionARN'] },
        }],
      });
    }

    application.hasOutput('CloudFrontUrl', {});
    application.hasOutput('ApiUrl', {});
  });

  test('CIDR を渡さない App の CloudFront Function は空リストで全アクセスを拒否する', () => {
    const closedStacks = createStacks([]);
    const closed = Template.fromStack(closedStacks.application);
    const cfFn = singleResource(closed, 'AWS::CloudFront::Function', {});
    expect(cfFn.properties.FunctionCode).toContain('var RANGES = [];');
  });

  test('ロググループ2つは1週間保存し、App と一緒に消す', () => {
    application.resourceCountIs('AWS::Logs::LogGroup', 2);
    for (const log of Object.values(application.findResources('AWS::Logs::LogGroup'))) {
      expect(log).toMatchObject({
        Properties: { RetentionInDays: 7 },
        DeletionPolicy: 'Delete',
        UpdateReplacePolicy: 'Delete',
      });
    }
  });

  test('WorkerLogs に JSON 構造化ログ用のメトリクスフィルター2個を作る', () => {
    application.resourceCountIs('AWS::Logs::MetricFilter', 2);
    application.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: '{ ($.event = "check_result") && ($.ok IS FALSE) }',
      MetricTransformations: [{
        MetricNamespace: 'StatusPage',
        MetricName: 'TargetDownCount',
        MetricValue: '1',
        DefaultValue: 0,
      }],
    });
    application.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: '{ $.event = "check_summary" }',
      MetricTransformations: [{
        MetricNamespace: 'StatusPage',
        MetricName: 'WorkerCheckRuns',
        MetricValue: '1',
      }],
    });
  });

  test('アラーム4個は SSM 参照の SNS トピックへ発報・復旧通知し、WorkerSilent だけ欠損を異常扱いする', () => {
    // 通知先トピックは手作業で維持し、App スタック内では作成しない。
    application.resourceCountIs('AWS::SNS::Topic', 0);
    const params = application.toJSON().Parameters ?? {};
    const topicParamEntry = Object.entries(params).find(
      ([, def]) => (def as { Default?: string }).Default === '/statuspage/alert-topic-arn',
    );
    expect(topicParamEntry).toBeDefined();
    expect((topicParamEntry![1] as { Type?: string }).Type).toBe('AWS::SSM::Parameter::Value<String>');
    const topicRef = { Ref: topicParamEntry![0] };

    const alarms = Object.values(application.findResources('AWS::CloudWatch::Alarm'));
    expect(alarms).toHaveLength(4);
    for (const alarm of alarms) {
      expect(alarm.Properties).toMatchObject({
        Period: 300,
        Statistic: 'Sum',
        EvaluationPeriods: 1,
        Threshold: 1,
        AlarmActions: [topicRef],
        OKActions: [topicRef],
      });
    }

    // エラー系3つは欠損を正常扱い（notBreaching）、ハートビート監視の WorkerSilent だけ breaching。
    const byMetric = (metricName: string, missing: string, op: string) => alarms.filter(alarm =>
      alarm.Properties.MetricName === metricName
      && alarm.Properties.TreatMissingData === missing
      && alarm.Properties.ComparisonOperator === op);
    expect(byMetric('Errors', 'notBreaching', 'GreaterThanOrEqualToThreshold')).toHaveLength(2);
    expect(byMetric('5xx', 'notBreaching', 'GreaterThanOrEqualToThreshold')).toHaveLength(1);
    expect(byMetric('Invocations', 'breaching', 'LessThanThreshold')).toHaveLength(1);
  });

  test('ダッシュボード StatusPage に API・Lambda・Worker・RDS のメトリクスを載せる', () => {
    application.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    const dashboard = singleResource(application, 'AWS::CloudWatch::Dashboard', {
      DashboardName: 'StatusPage',
    });
    const bodyText = JSON.stringify(dashboard.properties.DashboardBody);
    for (const expected of [
      'AWS/ApiGateway',
      'AWS/Lambda',
      'StatusPage',
      'TargetDownCount',
      'AWS/RDS',
      'CPUUtilization',
      'DatabaseConnections',
      'FreeStorageSpace',
    ]) {
      expect(bodyText).toContain(expected);
    }
  });

  test('Registry は不変タグを使い、最新10個だけ残して削除時には空にする', () => {
    const registry = Template.fromStack(stacks.registry);
    registry.resourceCountIs('AWS::ECR::Repository', 1);
    const repository = Object.values(registry.findResources('AWS::ECR::Repository'))[0];
    expect(repository).toMatchObject({
      Properties: {
        RepositoryName: 'statuspage', ImageTagMutability: 'IMMUTABLE',
        EmptyOnDelete: true,
      },
      DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Delete',
    });
    // リポジトリごとのプッシュ時スキャンは非推奨。レジストリ全体のルールで行う。
    expect(repository.Properties.ImageScanningConfiguration).toBeUndefined();
    expect(JSON.parse(repository.Properties.LifecyclePolicy.LifecyclePolicyText)).toEqual({
      rules: [{
        rulePriority: 1,
        selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: 10 },
        action: { type: 'expire' },
      }],
    });
  });
});
