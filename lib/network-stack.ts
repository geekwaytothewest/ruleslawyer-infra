import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';
import { EnvConfig, EnvName, orgName } from './config';

/** Header CloudFront adds to origin requests to prove they came through our distribution. */
export const ORIGIN_VERIFY_HEADER = 'X-Origin-Verify';

/**
 * Header the dashboard's server-side fetches (ruleslawyer-frontend
 * utilities/backendFetch.ts) send, so the WAF's per-IP API limit skips them.
 * The frontend must send the same name.
 */
export const FRONTEND_SERVER_HEADER = 'X-Frontend-Server-Token';

/**
 * AWS-managed prefix list `com.amazonaws.global.cloudfront.origin-facing`. Its
 * ID differs per region, so it's looked up here rather than with
 * ec2.PrefixList.fromLookup, which would need AWS credentials at synth time.
 * Check or add a region with:
 *   aws ec2 describe-managed-prefix-lists --region <region> \
 *     --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing
 */
function cloudFrontOriginPrefixList(region: string): string {
  const ids: Record<string, string> = {
    'us-east-1': 'pl-3b927c52',
  };
  const id = ids[region];
  if (!id) {
    throw new Error(`No CloudFront origin-facing prefix list ID known for region ${region}`);
  }
  return id;
}

interface NetworkStackProps extends cdk.StackProps {
  envName: EnvName;
  config: EnvConfig;
}

export class NetworkStack extends cdk.Stack {
  readonly vpc: ec2.Vpc;
  readonly albSg: ec2.SecurityGroup;
  readonly ecsSg: ec2.SecurityGroup;
  readonly dbSg: ec2.SecurityGroup;
  readonly alb: elbv2.ApplicationLoadBalancer;
  readonly httpsListener: elbv2.ApplicationListener;
  /** Bucket holding the static SPA bundles (admin/ librarian/ playandwin/ prefixes) */
  readonly spaBucket: s3.Bucket;
  /** CloudFront distribution — the public front door (SPAs from S3, /api & the apex dashboard from the ALB) */
  readonly distribution: cloudfront.Distribution;
  /** Value CloudFront sends in ORIGIN_VERIFY_HEADER; the ALB's listener rules require it */
  readonly originVerifySecret: secretsmanager.Secret;
  /**
   * Value the frontend sends in FRONTEND_SERVER_HEADER to skip the WAF's
   * per-IP API limit. Only exists when `config.waf` is set.
   */
  readonly frontendServerSecret?: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    const { envName, config } = props;

    // ── VPC ──────────────────────────────────────────────────────────────
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: `${orgName}-${envName}`,
      maxAzs: 2,
      // No NAT gateway (~$33/mo each): ECS tasks run in public subnets with a
      // public IP for egress (ECR / Secrets Manager / CloudWatch / Auth0).
      // Inbound is still gated to the ALB by the ECS security group, so tasks
      // are not reachable from the internet. The DB stays in isolated subnets
      // (no egress at all). Dropping NAT means we no longer need a
      // PRIVATE_WITH_EGRESS tier, so it's removed here.
      natGateways: 0,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 28 },
      ],
    });

    // ── Security Groups ───────────────────────────────────────────────────
    this.albSg = new ec2.SecurityGroup(this, 'AlbSg', {
      vpc: this.vpc,
      securityGroupName: `${orgName}-${envName}-alb`,
      // Stale wording (it's CloudFront-only now, see below), but a security
      // group's description can't be changed in place: editing it would
      // replace the SG and every SG rule that references it.
      description: 'ALB: allow inbound HTTP/HTTPS from internet',
    });
    // CloudFront is the only way in. Without this, anyone with the ALB's
    // *.elb.amazonaws.com name could skip the WAF and spoof X-Forwarded-For
    // (the backend trusts 2 proxy hops). Only 443: CloudFront connects to the
    // origin over HTTPS, and the managed prefix list counts as ~55 of the SG's
    // 60-rule quota, so there's room for one port only. ECS health checks are
    // unaffected: those go ALB → task, under the ECS SG's rule.
    this.albSg.addIngressRule(
      ec2.Peer.prefixList(cloudFrontOriginPrefixList(this.region)),
      ec2.Port.tcp(443),
      'HTTPS from CloudFront origin-facing servers only',
    );

    this.ecsSg = new ec2.SecurityGroup(this, 'EcsSg', {
      vpc: this.vpc,
      securityGroupName: `${orgName}-${envName}-ecs`,
      description: 'ECS tasks: allow inbound from ALB only',
    });
    this.ecsSg.addIngressRule(this.albSg, ec2.Port.allTcp());

    this.dbSg = new ec2.SecurityGroup(this, 'DbSg', {
      vpc: this.vpc,
      securityGroupName: `${orgName}-${envName}-db`,
      description: 'RDS: allow Postgres from ECS tasks only',
    });
    this.dbSg.addIngressRule(this.ecsSg, ec2.Port.tcp(5432));
    // Direct Postgres access from specific external IPs (requires the RDS to be
    // publicly accessible — see data-stack). Empty list → no public ingress.
    // Entries are a bare CIDR string or `{ cidr, description }` (the label shows
    // up as the SG rule description so you can tell whose IP is whose).
    for (const entry of config.dbAllowedCidrs ?? []) {
      const cidr = typeof entry === 'string' ? entry : entry.cidr;
      const label = typeof entry === 'string' ? undefined : entry.description;
      this.dbSg.addIngressRule(
        ec2.Peer.ipv4(cidr),
        ec2.Port.tcp(5432),
        label ? `Direct Postgres: ${label} (${cidr})` : `Direct Postgres access: ${cidr}`,
      );
    }

    // ── ACM Certificate ───────────────────────────────────────────────────
    // geekway.com DNS is hosted off AWS (Squarespace), so the cert is validated
    // by adding the CNAME ACM provides at the external DNS host. The first deploy
    // blocks until that record is in place; ACM auto-renews afterward as long as
    // the validation CNAME stays put.
    const cert = new acm.Certificate(this, 'Cert', {
      domainName: config.domainName,
      validation: acm.CertificateValidation.fromDns(),
    });

    // ── ALB ───────────────────────────────────────────────────────────────
    this.alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      loadBalancerName: `${envName}-alb`,
      vpc: this.vpc,
      internetFacing: true,
      securityGroup: this.albSg,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });

    // No port 80 listener: viewers hit CloudFront, which does the HTTP → HTTPS
    // redirect itself (viewerProtocolPolicy) and talks to the ALB over HTTPS.
    this.httpsListener = this.alb.addListener('HttpsListener', {
      port: 443,
      // Don't let CDK add its default 0.0.0.0/0 ingress for the listener port;
      // the albSg rule above (CloudFront only) is the intended access.
      open: false,
      certificates: [cert],
      // 503 for any unmatched path — each service adds its own rules
      defaultAction: elbv2.ListenerAction.fixedResponse(503, {
        messageBody: 'No route matched',
      }),
    });

    new cdk.CfnOutput(this, 'AlbDns', { value: this.alb.loadBalancerDnsName });

    // ── Static SPA bucket ─────────────────────────────────────────────────
    // The three static SPAs (admin / librarian / play-and-win) are served from
    // S3 instead of always-on Fargate tasks. One private bucket, three prefixes
    // matching each app's webpack publicPath (admin/, librarian/, playandwin/).
    // CloudFront reads it via Origin Access Control; the bucket itself stays
    // fully private. The frontends CI syncs each app's dist/ into its prefix.
    this.spaBucket = new s3.Bucket(this, 'SpaBucket', {
      bucketName: `${orgName}-${envName}-spa-${this.account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Prod: keep the bucket on stack removal. Nonprod: disposable.
      removalPolicy:
        envName === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: envName !== 'prod',
    });

    // ── SPA deep-link fallback (CloudFront Function) ──────────────────────
    // Replaces nginx `try_files … /index.html`. Each legacy SPA lives entirely
    // under /legacy/<app>/ — its assets (absolute /legacy/<app>/ publicPath) and
    // every convention path /legacy/<app>/org/{id}/con/{id}[/...]. The app derives
    // its API base and router basename from the org/con in the path at runtime, so
    // one deployment serves every convention. Any extensionless request under the
    // prefix is a client-side route → rewrite to that app's single index.html;
    // requests carrying a file extension are real S3 assets and pass through.
    // Because org/con is now just part of the path under /legacy/<app>/, no
    // special convention parsing is needed — the generic prefix logic covers it.
    const spaFallback = new cloudfront.Function(this, 'SpaFallbackFn', {
      functionName: `${orgName}-${envName}-spa-fallback`,
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(`
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var prefixes = ['/legacy/admin', '/legacy/librarian', '/legacy/playandwin'];

  for (var i = 0; i < prefixes.length; i++) {
    var p = prefixes[i];
    if (uri === p || uri === p + '/') {
      request.uri = p + '/index.html';
      return request;
    }
    if (uri.startsWith(p + '/') && !uri.split('/').pop().includes('.')) {
      request.uri = p + '/index.html';
      return request;
    }
  }
  return request;
}
`),
    });

    // ── CloudFront distribution (the public front door) ───────────────────
    // Reuses the ACM cert above (us-east-1, valid for CloudFront). SPA prefixes
    // are served from S3; /api and everything else (apex `/` → the dashboard)
    // forward to the ALB with caching disabled and all viewer headers/cookies
    // passed so auth and the API behave exactly as before.
    const s3Origin = origins.S3BucketOrigin.withOriginAccessControl(this.spaBucket);
    // Shared secret CloudFront adds to every request it forwards to the ALB.
    // The ALB's listener rules (services-stack makeService) only match when
    // it's present, so another AWS customer's CloudFront distribution aimed at
    // our ALB (which the albSg prefix-list rule still admits) gets the
    // listener's default 503. CloudFront replaces any viewer-sent header of
    // the same name, so it can't be supplied from outside.
    //
    // Both CloudFront and the ALB store the resolved value in their config, so
    // it's hidden from the internet, not from readers of this AWS account.
    //
    // DON'T rotate it in Secrets Manager directly: CloudFormation resolves the
    // value only when each resource is next updated, and CloudFront takes
    // minutes to propagate, so the two sides would disagree → 503s. To rotate:
    // (1) add the new value as a second accepted value on the listener-rule
    // condition and deploy, (2) switch CloudFront to it and deploy,
    // (3) drop the old value and deploy.
    this.originVerifySecret = new secretsmanager.Secret(this, 'OriginVerifySecret', {
      secretName: `${orgName}-${envName}-origin-verify`,
      description: `Header value CloudFront sends to the ALB (${ORIGIN_VERIFY_HEADER})`,
      generateSecretString: {
        // ALB header conditions treat * and ? as wildcards; keep it alphanumeric.
        excludePunctuation: true,
        passwordLength: 48,
      },
    });

    const albOrigin = new origins.LoadBalancerV2Origin(this.alb, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      customHeaders: {
        [ORIGIN_VERIFY_HEADER]: this.originVerifySecret.secretValue.unsafeUnwrap(),
      },
    });

    // Added to every response, from S3 or the ALB. The CSP only covers framing,
    // <base> and plugins: a script-src policy needs per-request nonces from the
    // Next.js app, so it belongs there. It also doesn't replace a CSP the
    // origin sends.
    //
    // Framing by other origins comes from config.frameAncestors. With any set,
    // X-Frame-Options is left out: it only knows DENY and SAMEORIGIN, and the
    // CSP covers the same ground.
    const frameAncestors = config.frameAncestors ?? [];
    for (const source of frameAncestors) {
      // A space or ; would end the directive early and smuggle in another one.
      if (!source || /[\s;,]/.test(source)) {
        throw new Error(`frameAncestors entry ${JSON.stringify(source)} must be one CSP source expression`);
      }
    }
    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      responseHeadersPolicyName: `${orgName}-${envName}-security-headers`,
      comment: 'HSTS, nosniff, framing, referrer policy and a minimal CSP',
      securityHeadersBehavior: {
        strictTransportSecurity: {
          accessControlMaxAge: cdk.Duration.days(365),
          includeSubdomains: false,
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: frameAncestors.length === 0
          ? { frameOption: cloudfront.HeadersFrameOption.SAMEORIGIN, override: true }
          : undefined,
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
        contentSecurityPolicy: {
          contentSecurityPolicy:
            `frame-ancestors ${["'self'", ...frameAncestors].join(' ')}; base-uri 'self'; object-src 'none'`,
          override: false,
        },
      },
    });

    const albBehavior: cloudfront.BehaviorOptions = {
      origin: albOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      responseHeadersPolicy: securityHeaders,
    };

    // The dashboard's build output. File names contain a content hash and Next.js
    // sends a one-year immutable Cache-Control, so the edge can keep them and a
    // flood of asset requests doesn't reach the frontend tasks.
    const nextStaticBehavior: cloudfront.BehaviorOptions = {
      origin: albOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      // Host is required: CloudFront checks the ALB's certificate (issued for
      // config.domainName) against it, and without it every request is a 502.
      // No cookies are forwarded, so none can affect a shared response.
      originRequestPolicy: cloudfront.OriginRequestPolicy.HOST_HEADER_ONLY,
      responseHeadersPolicy: securityHeaders,
    };

    // Cover art: public and not throttled by the backend, and each request reads
    // an image from the database. The dashboard changes `v` when a game's art
    // does, so it's the only part of the request that can pick another cached
    // copy. The backend sends Cache-Control with images only, so errors aren't
    // kept (beyond CloudFront's default 10 seconds).
    const coverBehavior: cloudfront.BehaviorOptions = {
      origin: albOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: new cloudfront.CachePolicy(this, 'CoverCachePolicy', {
        cachePolicyName: `${orgName}-${envName}-covers`,
        comment: 'Cover art, keyed on path and ?v=',
        queryStringBehavior: cloudfront.CacheQueryStringBehavior.allowList('v'),
        minTtl: cdk.Duration.seconds(0),
        defaultTtl: cdk.Duration.seconds(0),
        maxTtl: cdk.Duration.days(1),
      }),
      // Host is required, as above.
      originRequestPolicy: cloudfront.OriginRequestPolicy.HOST_HEADER_ONLY,
      responseHeadersPolicy: securityHeaders,
    };

    const spaBehavior = (): cloudfront.BehaviorOptions => ({
      origin: s3Origin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      responseHeadersPolicy: securityHeaders,
      functionAssociations: [{
        function: spaFallback,
        eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
      }],
    });

    // The dashboard's server components call the public API URL, so every
    // user's server-side request reaches CloudFront from the frontend ECS
    // task's one public IP (no NAT; it changes on each deploy, so it can't be
    // allowlisted). The frontend sends this secret in FRONTEND_SERVER_HEADER
    // and ApiRatePerIp skips requests that carry it. Those requests still hold
    // the user's own token, so the backend's per-user limits apply to them.
    //
    // The value is in the WAF rule and the secret, so anyone with access to
    // this AWS account can read it. A leaked value only lets its holder skip
    // the per-IP limit: they still need a login, and still get per-user limits.
    //
    // Each side reads the value at a different time. WAF reads it when
    // CloudFormation next updates the web ACL; ECS reads it when a frontend
    // task starts. If they differ, nothing breaks: the frontend's requests
    // count against ApiRatePerIp again, which in 'block' mode can mean 429s
    // under load. So rotate outside a convention: put a new value in Secrets
    // Manager, deploy the network stack with any change to the web ACL so it
    // re-reads it, then force a new deployment of the frontend service.
    let webAcl: wafv2.CfnWebACL | undefined;
    if (config.waf) {
      this.frontendServerSecret = new secretsmanager.Secret(this, 'FrontendServerSecret', {
        secretName: `${orgName}-${envName}-frontend-server`,
        description: `Header value the frontend's server-side fetches send to skip the WAF per-IP limit (${FRONTEND_SERVER_HEADER})`,
        generateSecretString: { excludePunctuation: true, passwordLength: 48 },
      });
      webAcl = this.createWebAcl(envName, config.waf, this.frontendServerSecret);
    }

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `${orgName}-${envName} front door`,
      webAclId: webAcl?.attrArn,
      certificate: cert,
      domainNames: [config.domainName],
      // Default → ALB, preserving the listener's "no route" 503 for unknown paths.
      defaultBehavior: albBehavior,
      additionalBehaviors: {
        // Each legacy SPA lives entirely under /legacy/<app>/ — its static assets
        // (absolute /legacy/<app>/ publicPath) AND every convention path
        // /legacy/<app>/org/{id}/con/{id}[/...]. One behavior pair per app routes
        // it all to S3: the bare prefix (e.g. `/legacy/admin`, where the dashboard
        // links and a slash-less `/*` won't match) and its sub-paths. The
        // spa-fallback function rewrites client routes to that app's single
        // index.html; file-extension requests hit the real S3 object.
        '/legacy/admin': spaBehavior(),
        '/legacy/admin/*': spaBehavior(),
        '/legacy/librarian': spaBehavior(),
        '/legacy/librarian/*': spaBehavior(),
        '/legacy/playandwin': spaBehavior(),
        '/legacy/playandwin/*': spaBehavior(),
        '/_next/static/*': nextStaticBehavior,
        // Ahead of '/api/*', as the first match wins.
        '/api/game/*/cover': coverBehavior,
        '/api/copy/*/cover': coverBehavior,
        // API → ALB. Everything else (apex `/`, the dashboard's routes,
        // `/_next/image`, etc.) falls through to the default behavior → ALB,
        // where the frontend service's `/*` rule serves the dashboard.
        '/api/*': albBehavior,
      },
    });

    // ── Outputs ───────────────────────────────────────────────────────────
    // Point the external DNS CNAME (config.domainName) at the CloudFront domain
    // below — NOT the ALB — once the distribution is serving correctly. The ALB
    // stays internet-facing as CloudFront's origin for /api and the dashboard.
    new cdk.CfnOutput(this, 'DistributionDomainName', {
      value: this.distribution.distributionDomainName,
      description: 'CNAME target for config.domainName (set at the external DNS host)',
    });
    new cdk.CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
    new cdk.CfnOutput(this, 'SpaBucketName', { value: this.spaBucket.bucketName });
  }

  /**
   * WAF web ACL attached to CloudFront: per-IP rate limits on /api/* and on the
   * whole site, plus the AWS managed rule groups when `waf.managedRulesAction` is set. See
   * `EnvConfig.waf` for why the rate limits are flood guards only: per-user
   * limits live in the backend. Requests carrying `frontendServerSecret` in
   * FRONTEND_SERVER_HEADER skip the general per-IP limits. A CLOUDFRONT-scoped
   * ACL must be created in us-east-1, where this stack already is (the ACM
   * cert above has the same requirement).
   */
  private createWebAcl(
    envName: EnvName,
    waf: NonNullable<EnvConfig['waf']>,
    frontendServerSecret: secretsmanager.ISecret,
  ): wafv2.CfnWebACL {
    const prefix = `${orgName}-${envName}`;
    // Over the limit, a request gets a 429 shaped like the backend's own
    // throttle response, not WAF's plain 403, which the app also uses for
    // "not allowed".
    const rateLimitedBodyKey = 'rate-limited';
    const action: wafv2.CfnWebACL.RuleActionProperty =
      waf.action === 'block'
        ? {
            block: {
              customResponse: { responseCode: 429, customResponseBodyKey: rateLimitedBodyKey },
            },
          }
        : { count: {} };
    const visibility = (metricName: string) => ({
      cloudWatchMetricsEnabled: true,
      sampledRequestsEnabled: true,
      metricName: `${prefix}-${metricName}`,
    });

    const isApi: wafv2.CfnWebACL.StatementProperty = {
      byteMatchStatement: {
        fieldToMatch: { uriPath: {} },
        positionalConstraint: 'STARTS_WITH',
        searchString: '/api/',
        textTransformations: [{ priority: 0, type: 'NONE' }],
      },
    };
    const notFrontendServer: wafv2.CfnWebACL.StatementProperty = {
      notStatement: {
        statement: {
          byteMatchStatement: {
            // Passed to CloudFormation as-is, hence the PascalCase key. WAF
            // matches header names case-insensitively.
            fieldToMatch: { singleHeader: { Name: FRONTEND_SERVER_HEADER.toLowerCase() } },
            positionalConstraint: 'EXACTLY',
            searchString: frontendServerSecret.secretValue.unsafeUnwrap(),
            textTransformations: [{ priority: 0, type: 'NONE' }],
          },
        },
      },
    };
    const rateLimit = (
      limit: number,
      scopeDownStatement: wafv2.CfnWebACL.StatementProperty,
    ): wafv2.CfnWebACL.StatementProperty => ({
      rateBasedStatement: {
        limit,
        aggregateKeyType: 'IP',
        evaluationWindowSec: 300,
        scopeDownStatement,
      },
    });

    const venueCidrs = (waf.venueCidrs ?? []).map((entry) =>
      typeof entry === 'string' ? entry : entry.cidr,
    );
    const rules: wafv2.CfnWebACL.RuleProperty[] = [];

    if (venueCidrs.length > 0) {
      if (
        waf.venueApiRequestsPer5MinPerIp === undefined ||
        waf.venueSiteRequestsPer5MinPerIp === undefined
      ) {
        throw new Error(
          'waf.venueCidrs needs both waf.venueApiRequestsPer5MinPerIp and waf.venueSiteRequestsPer5MinPerIp',
        );
      }
      const venueIps = new wafv2.CfnIPSet(this, 'VenueIpSet', {
        name: `${prefix}-venue`,
        description: 'Convention venue public IPs, given a higher API rate limit',
        scope: 'CLOUDFRONT',
        ipAddressVersion: 'IPV4',
        addresses: venueCidrs,
      });
      const isVenue: wafv2.CfnWebACL.StatementProperty = {
        ipSetReferenceStatement: { arn: venueIps.attrArn },
      };

      rules.push({
        name: 'ApiRatePerVenueIp',
        priority: 0,
        action,
        statement: rateLimit(waf.venueApiRequestsPer5MinPerIp, {
          andStatement: { statements: [isApi, isVenue] },
        }),
        visibilityConfig: visibility('api-rate-venue-ip'),
      });
      rules.push({
        name: 'ApiRatePerIp',
        priority: 1,
        action,
        statement: rateLimit(waf.apiRequestsPer5MinPerIp, {
          andStatement: {
            statements: [isApi, notFrontendServer, { notStatement: { statement: isVenue } }],
          },
        }),
        visibilityConfig: visibility('api-rate-ip'),
      });
      rules.push({
        name: 'SiteRatePerVenueIp',
        priority: 2,
        action,
        statement: rateLimit(waf.venueSiteRequestsPer5MinPerIp, isVenue),
        visibilityConfig: visibility('site-rate-venue-ip'),
      });
      rules.push({
        name: 'SiteRatePerIp',
        priority: 3,
        action,
        statement: rateLimit(waf.siteRequestsPer5MinPerIp, {
          andStatement: {
            statements: [notFrontendServer, { notStatement: { statement: isVenue } }],
          },
        }),
        visibilityConfig: visibility('site-rate-ip'),
      });
    } else {
      rules.push({
        name: 'ApiRatePerIp',
        priority: 1,
        action,
        statement: rateLimit(waf.apiRequestsPer5MinPerIp, {
          andStatement: { statements: [isApi, notFrontendServer] },
        }),
        visibilityConfig: visibility('api-rate-ip'),
      });
      rules.push({
        name: 'SiteRatePerIp',
        priority: 3,
        action,
        statement: rateLimit(waf.siteRequestsPer5MinPerIp, notFrontendServer),
        visibilityConfig: visibility('site-rate-ip'),
      });
    }

    if (waf.managedRulesAction) {
      // A rule group takes an override action, not an action: `none` keeps
      // each rule's own (block), `count` downgrades them all to count.
      const overrideAction =
        waf.managedRulesAction === 'block' ? { none: {} } : { count: {} };
      const managedGroup = (
        name: string,
        priority: number,
        metricName: string,
        ruleActionOverrides?: wafv2.CfnWebACL.RuleActionOverrideProperty[],
      ): wafv2.CfnWebACL.RuleProperty => ({
        name,
        priority,
        overrideAction,
        statement: {
          managedRuleGroupStatement: { vendorName: 'AWS', name, ruleActionOverrides },
        },
        visibilityConfig: visibility(metricName),
      });

      rules.push(
        managedGroup('AWSManagedRulesAmazonIpReputationList', 10, 'aws-ip-reputation'),
        managedGroup('AWSManagedRulesKnownBadInputsRuleSet', 11, 'aws-known-bad-inputs'),
        // CSV imports and convention logos are bigger than this group's 8 KB
        // body limit, so that one rule only ever counts.
        managedGroup('AWSManagedRulesCommonRuleSet', 12, 'aws-common', [
          { name: 'SizeRestrictions_BODY', actionToUse: { count: {} } },
        ]),
      );
    }

    const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      name: prefix,
      description:
        'Per-IP flood protection for the site and /api, and AWS managed rules. Per-user limits are in the backend.',
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      rules,
      customResponseBodies:
        waf.action === 'block'
          ? {
              [rateLimitedBodyKey]: {
                contentType: 'APPLICATION_JSON',
                content: JSON.stringify({ statusCode: 429, message: 'Too Many Requests' }),
              },
            }
          : undefined,
      visibilityConfig: visibility('web-acl'),
    });

    // Every request a rule matched, counted or blocked, so false positives can
    // be found before rules move to 'block'. Requests no rule matched aren't
    // logged. The Authorization and Cookie headers carry session tokens, and
    // FRONTEND_SERVER_HEADER carries the limit-bypass secret, so they're
    // redacted.
    const wafLogGroup = new logs.LogGroup(this, 'WafLogGroup', {
      // WAF only delivers to log groups whose name starts with aws-waf-logs-.
      logGroupName: `aws-waf-logs-${prefix}`,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    new wafv2.CfnLoggingConfiguration(this, 'WebAclLogging', {
      resourceArn: webAcl.attrArn,
      // Built by hand: WAF rejects the `:*` suffix LogGroup.logGroupArn carries.
      logDestinationConfigs: [
        this.formatArn({
          service: 'logs',
          resource: 'log-group',
          resourceName: wafLogGroup.logGroupName,
          arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
        }),
      ],
      redactedFields: [
        { singleHeader: { Name: 'authorization' } },
        { singleHeader: { Name: 'cookie' } },
        { singleHeader: { Name: FRONTEND_SERVER_HEADER.toLowerCase() } },
      ],
      // Passed to CloudFormation as-is, hence the PascalCase keys.
      // EXCLUDED_AS_COUNT covers single rules set to count inside a managed
      // group (SizeRestrictions_BODY), which a COUNT condition misses.
      loggingFilter: {
        DefaultBehavior: 'DROP',
        Filters: [
          {
            Behavior: 'KEEP',
            Requirement: 'MEETS_ANY',
            Conditions: [
              { ActionCondition: { Action: 'BLOCK' } },
              { ActionCondition: { Action: 'COUNT' } },
              { ActionCondition: { Action: 'EXCLUDED_AS_COUNT' } },
            ],
          },
        ],
      },
    });

    return webAcl;
  }
}
