import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { EnvConfig, EnvName, orgName } from './config';

interface MonitoringStackProps extends cdk.StackProps {
  envName: EnvName;
  config: EnvConfig;
  alerts: NonNullable<EnvConfig['alerts']>;
  distribution: cloudfront.IDistribution;
}

/**
 * Alarms and a budget, all sent to one SNS topic. CloudFront publishes its
 * metrics only in us-east-1, so this stack has to be there too.
 */
export class MonitoringStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);

    const { envName, config, alerts, distribution } = props;
    const prefix = `${orgName}-${envName}`;
    const fiveMinutes = cdk.Duration.minutes(5);

    const topic = new sns.Topic(this, 'AlertTopic', { topicName: `${prefix}-alerts` });
    // Adding any statement replaces the topic's default policy, so CloudWatch
    // needs to be listed as well as Budgets.
    topic.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [
          new iam.ServicePrincipal('cloudwatch.amazonaws.com'),
          new iam.ServicePrincipal('budgets.amazonaws.com'),
        ],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );

    const notify = (alarm: cloudwatch.Alarm) => {
      const action = new cwActions.SnsAction(topic);
      alarm.addAlarmAction(action);
      alarm.addOkAction(action);
    };

    // Built by hand: distribution.metricRequests() and friends leave out the
    // Region dimension CloudFront publishes under, so an alarm on them never
    // gets any data.
    const cloudFrontMetric = (metricName: string, statistic: string) =>
      new cloudwatch.Metric({
        namespace: 'AWS/CloudFront',
        metricName,
        dimensionsMap: { DistributionId: distribution.distributionId, Region: 'Global' },
        period: fiveMinutes,
        statistic,
      });
    const requests = cloudFrontMetric('Requests', 'Sum');

    notify(
      new cloudwatch.Alarm(this, 'RequestSpike', {
        alarmName: `${prefix}-request-spike`,
        alarmDescription: 'CloudFront is serving unusually many requests: a flood, or a busy convention.',
        metric: requests,
        threshold: alerts.requestsPer5Min,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );

    notify(
      new cloudwatch.Alarm(this, 'ServerErrors', {
        alarmName: `${prefix}-5xx-rate`,
        alarmDescription: 'Too many requests are failing with a 5xx error.',
        metric: new cloudwatch.MathExpression({
          // With only a few requests, a single error would be a high percentage.
          expression: 'IF(requests >= 50, errorRate, 0)',
          usingMetrics: {
            requests,
            errorRate: cloudFrontMetric('5xxErrorRate', 'Average'),
          },
          period: fiveMinutes,
          label: '5xx rate (%)',
        }),
        threshold: alerts.errorRatePercent,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 2,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );

    // Task counts come from Container Insights, which services-stack enables in
    // prod only.
    const services = [
      { id: 'Backend', name: 'ruleslawyer-backend', scaling: config.backend.autoScaling },
      { id: 'Frontend', name: 'ruleslawyer-frontend', scaling: config.ruleslawyerFrontend.autoScaling },
    ];
    for (const { id: serviceId, name, scaling } of services) {
      if (envName !== 'prod' || !scaling || scaling.minCapacity >= scaling.maxCapacity) continue;
      notify(
        new cloudwatch.Alarm(this, `${serviceId}TaskCount`, {
          alarmName: `${prefix}-${name}-task-count`,
          alarmDescription: `${name} has scaled at least halfway from its minimum to its maximum task count.`,
          metric: new cloudwatch.Metric({
            namespace: 'ECS/ContainerInsights',
            metricName: 'RunningTaskCount',
            dimensionsMap: { ClusterName: prefix, ServiceName: name },
            period: fiveMinutes,
            statistic: 'Average',
          }),
          // Halfway, not a fixed count, so raising minCapacity for a convention
          // doesn't leave the alarm on.
          threshold: Math.ceil((scaling.minCapacity + scaling.maxCapacity) / 2),
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          // Longer than a deploy, which briefly doubles the count.
          evaluationPeriods: 3,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
      );
    }

    const budgetNotification = (
      notificationType: 'ACTUAL' | 'FORECASTED',
      threshold: number,
    ): budgets.CfnBudget.NotificationWithSubscribersProperty => ({
      notification: {
        notificationType,
        threshold,
        thresholdType: 'PERCENTAGE',
        comparisonOperator: 'GREATER_THAN',
      },
      subscribers: [{ subscriptionType: 'SNS', address: topic.topicArn }],
    });
    const budget = new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: `${prefix}-monthly`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: alerts.monthlyBudgetUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        budgetNotification('ACTUAL', 80),
        budgetNotification('ACTUAL', 100),
        budgetNotification('FORECASTED', 100),
      ],
    });
    // Budgets needs permission to publish before it's given the topic.
    budget.node.addDependency(topic);

    new cdk.CfnOutput(this, 'AlertTopicArn', {
      value: topic.topicArn,
      description: 'Subscribe an address to this topic to receive the alerts',
    });
  }
}
