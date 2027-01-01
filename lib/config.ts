export type EnvName = 'nonprod' | 'prod';

/**
 * Organization slug. Used as the prefix for AWS resource names
 * (`${orgName}-${envName}-…`: stacks, VPC, security groups, SPA bucket, IAM
 * deploy/infra roles, the RDS instance id, the DB-credentials secret) and as
 * the Postgres master user + database name. Change this once to re-brand the
 * whole stack for a different organization. NOTE: most of these are create-time
 * identifiers — changing it against an EXISTING deployment renames (replaces)
 * those resources, including the RDS instance and database. It also must stay
 * in sync with the deployed CloudFormation stack names, since the IAM policies
 * in services-stack reference `stack/${orgName}-${envName}-…` ARNs.
 */
export const orgName = 'geekway';

/**
 * An entry in `dbAllowedCidrs`: either a bare IPv4 CIDR string, or an object
 * pairing the CIDR with a human label used as the security-group rule description.
 */
export type DbCidrAllow = string | { cidr: string; description?: string };

export interface EnvConfig {
  account: string;
  region: string;
  /** Primary domain for this environment (e.g. library.geekway.com), pointed at the ALB via external DNS */
  domainName: string;
  /**
   * Secrets Manager references. Convention: an ARN means "import this existing
   * secret" (prod, adopt-existing); omitting it means "CDK creates a placeholder
   * secret to populate after first deploy" (greenfield nonprod).
   */
  secrets: {
    /** DB credentials secret (POSTGRES_HOST/USER/PASSWORD/DATABASE_URL). Omit → created. */
    dbCredentials?: string;
    /** ruleslawyer-frontend Auth0 secrets (AUTH_SECRET/AUTH0_CLIENT_SECRET). Omit → created. */
    frontendSecrets?: string;
  };
  /**
   * Auth0 tenant settings shared by the backend (JWT validation) and the
   * ruleslawyer-frontend. Per-env so a separate Auth0 tenant can back nonprod if
   * ever desired; today both envs point at the same tenant. The frontend's SPA
   * client id is configured separately under `ruleslawyerFrontend.auth0ClientId`.
   */
  auth0: {
    /**
     * Auth0 tenant domain (e.g. `geekway.auth0.com`). Single source for the
     * frontend's `AUTH0_DOMAIN` and the backend's `AUTH0_ISSUER_URL` (derived as
     * `https://${domain}/`), so both services always trust the same tenant.
     */
    domain: string;
    /** API identifier the backend validates tokens against and the frontend requests (`AUTH0_AUDIENCE`). */
    audience: string;
  };
  /**
   * Network posture of the RDS instance. true → public subnets + public endpoint;
   * false → isolated private subnets, reachable only from the ECS tasks.
   * This is a CREATE-TIME decision: flipping it on a live DB changes the subnet
   * group, which forces an RDS *replacement* (a new empty instance). Set it once
   * per env and treat changing it as a deliberate, planned migration. Routine
   * allowlist edits (`dbAllowedCidrs`) do NOT touch this, so they never replace.
   * SECURITY: true exposes the DB endpoint to the internet, gated only by the
   * `dbAllowedCidrs` SG rules + credentials. Prefer a bastion/VPN long-term.
   */
  dbPubliclyAccessible: boolean;
  /**
   * Public IP/CIDR allowlist for direct Postgres (5432) access from outside the
   * VPC (e.g. admin machines running psql/migrations). Drives ONLY the DB security
   * group ingress rules — adding/removing/emptying it is a safe in-place change
   * (no RDS replacement). Has effect only when `dbPubliclyAccessible` is true;
   * with a private DB these external IPs have no route in regardless.
   *
   * Each entry is either a bare IPv4 CIDR string, or `{ cidr, description }` to
   * attach a human label that shows up as the security-group rule description
   * (so you can tell which IP is whose in the console). Examples:
   *   '203.0.113.4/32'
   *   { cidr: '198.51.100.0/24', description: 'office' }
   */
  dbAllowedCidrs?: DbCidrAllow[];
  /**
   * Origins other than the site itself that may put its pages in an iframe,
   * added to the CloudFront CSP `frame-ancestors` after 'self'. Each entry is a
   * CSP source expression: an exact origin ('https://app.example.com'), a
   * wildcard subdomain ('https://*.example.com') or a scheme an app's webview
   * uses ('capacitor:'). Omit or leave empty → same-origin framing only.
   *
   * When it's non-empty, CloudFront stops sending X-Frame-Options: that header
   * can't name another origin, and a browser that sees both obeys the CSP.
   *
   * A cross-site frame doesn't get the dashboard's login: the Auth0 session
   * cookie is SameSite=Lax, which browsers don't send to a frame under a
   * different registrable domain, and Auth0's login page refuses to be framed.
   * Pages under another *.geekway.com host are same-site, so they keep it.
   */
  frameAncestors?: string[];
  /**
   * AWS WAF on the CloudFront distribution: per-IP rate limits on /api/* and on
   * the whole site, meant only to stop floods. Omit → no WAF (no WAF cost: ~$5/mo for the ACL,
   * $1/mo per rule, $0.60 per million requests).
   *
   * Per-user fairness is the backend's job (it rate-limits on the JWT user, see
   * ruleslawyer-backend src/guards/auth/rate-limit.ts). An IP can't stand for a
   * user here: at the convention most attendees share the venue wifi's one or
   * few public IPs. So the per-IP limit must be far above anything one
   * legitimate IP sends, and the venue gets its own, higher one. The
   * dashboard's server-side calls (backendFetch), which all come from the
   * frontend ECS task's IP, skip the general per-IP limits by sending a secret
   * header (see network-stack FRONTEND_SERVER_HEADER).
   */
  waf?: {
    /**
     * 'count' only records matches (CloudWatch metrics + sampled requests) so
     * you can see real traffic before enforcing; 'block' returns 403.
     */
    action: 'count' | 'block';
    /** Max /api/* requests per IP per 5 minutes. */
    apiRequestsPer5MinPerIp: number;
    /**
     * Max requests per IP per 5 minutes to any path, /api/* included, so set it
     * above `apiRequestsPer5MinPerIp`. This is the only edge limit on the
     * dashboard's own pages. Uses the same `action` as the API limits.
     */
    siteRequestsPer5MinPerIp: number;
    /**
     * The convention venue's public NAT IP(s), same format as `dbAllowedCidrs`.
     * Get them from the venue's IT contact before the con, or from the WAF
     * sampled requests / ALB logs on day one. Leave empty outside the con.
     */
    venueCidrs?: DbCidrAllow[];
    /** Max /api/* requests per venue IP per 5 minutes. Needed if venueCidrs is non-empty. */
    venueApiRequestsPer5MinPerIp?: number;
    /** Max requests per venue IP per 5 minutes to any path. Needed if venueCidrs is non-empty. */
    venueSiteRequestsPer5MinPerIp?: number;
    /**
     * Adds the AWS managed rule groups (IP reputation, known bad inputs, common
     * exploits) across the whole site. Separate from `action` so the rate limits
     * and these can move to 'block' independently. Before 'block', check their
     * sampled requests for false positives. Omit to leave them off.
     */
    managedRulesAction?: 'count' | 'block';
  };
  /**
   * Traffic, error and task-count alarms plus a monthly budget, all sent to one
   * SNS topic (see monitoring-stack). Omit → no monitoring stack. Subscribe to
   * the topic after the first deploy (DEPLOYMENT.md); addresses are kept out of
   * this file.
   */
  alerts?: {
    /** Alarm when CloudFront serves more requests than this in 5 minutes. */
    requestsPer5Min: number;
    /** Alarm when more than this percentage of requests get a 5xx for 10 minutes. */
    errorRatePercent: number;
    /** Budget for the whole AWS account, in USD per month. */
    monthlyBudgetUsd: number;
  };
  backend: {
    cpu: number;
    memoryMiB: number;
    /**
     * Application Auto Scaling for the backend ECS service. Omit → no autoscaling
     * (service stays at a fixed single task). When set, CDK registers a scalable
     * target (min/max tasks) plus a CPU target-tracking policy, and stops pinning a
     * fixed desiredCount so a `cdk deploy` doesn't reset the autoscaler's count.
     */
    autoScaling?: {
      minCapacity: number;
      maxCapacity: number;
      /** Target ECSServiceAverageCPUUtilization (%) for the target-tracking policy */
      cpuTargetPercent: number;
    };
    /**
     * CORS allowed origins for each frontend. These are matched by the backend
     * (`cors` pkg) with exact string equality against the browser's `Origin`
     * header, which is scheme + host (+ port) ONLY — never a path. So each value
     * must be a bare origin (no `/legacy/admin`, `/api`, etc.). In deployed envs
     * all four collapse to the single env host; they differ only in local dev,
     * where each frontend runs on its own port.
     */
    origins: {
      admin: string;
      librarian: string;
      playAndWin: string;
      ruleslawyerFrontend: string;
    };
    /**
     * Auth0 machine-to-machine clients the backend accepts, each with the
     * email of the account it acts as (backend `M2M_CLIENT_USERS`). Tokens
     * from any other client get a 401. The account must already exist and
     * must not be a super admin: create it, and grant its role, by adding its
     * email on a convention's Users page. Omit → no M2M access.
     */
    m2mClients?: { clientId: string; email: string }[];
  };
  ruleslawyerFrontend: {
    cpu: number;
    memoryMiB: number;
    /** Auth0 SPA client ID (public, baked into the Next.js runtime env) */
    auth0ClientId: string;
    appBaseUrl: string;
    apiUrl: string;
    /**
     * Outbound links from the dashboard to the legacy SPA frontends served from
     * S3 + CloudFront (`/legacy/admin`, `/legacy/librarian`, `/legacy/playandwin`).
     * The dashboard is
     * not yet a full replacement, so it links users back to these for the
     * capabilities it lacks. Map to the LEGACY_* env vars the Next.js app reads.
     */
    legacyAdminUrl: string;
    legacyLibrarianUrl: string;
    legacyPlayPrizeEntryUrl: string;
    autoScaling?: {
      minCapacity: number;
      maxCapacity: number;
      /** Target ECSServiceAverageCPUUtilization (%) for the target-tracking policy */
      cpuTargetPercent: number;
    };
  };
  /**
   * Whether the GitHub Actions OIDC provider already exists in this account.
   * true → import it; false → CDK creates it. AWS allows only one provider per
   * account for a given URL, so creating a second one fails with EntityAlreadyExists.
   */
  githubOidcProviderExists: boolean;
  /**
   * GitHub org/repo slugs per app repo. Each repo gets its own least-privilege
   * deploy role (trust policy scoped to that one repo's `sub`), so a leaked OIDC
   * token from one pipeline can't deploy the others.
   */
  githubRepos: {
    /** Container repo: pushes to the backend ECR + redeploys the backend ECS service. */
    backend: string;
    /** Container repo: pushes to the frontend ECR + redeploys the frontend ECS service. */
    frontend: string;
    /** Static SPAs: syncs dist/ to the SPA bucket + invalidates CloudFront. */
    frontends: string;
  };
  /** GitHub org/repo slug allowed to assume the infra (`cdk deploy`) role via OIDC */
  githubInfraRepo: string;
}

export const envConfig: Record<EnvName, EnvConfig> = {
  nonprod: {
    // Greenfield: new sub-account to be created; set its 12-digit ID here.
    account: 'TODO_NONPROD_ACCOUNT_ID',
    region: 'us-east-1',
    domainName: 'nonprod.library.geekway.com',
    // No ARNs: CDK creates these secrets (db credentials, auth0 client id,
    // frontend secrets) for you to populate after the first deploy.
    secrets: {},
    auth0: {
      domain: 'geekway.auth0.com',
      audience: 'https://api.ruleslawyer.geekway.com',
    },
    // DB stays private (isolated subnets) — no external Postgres access.
    dbPubliclyAccessible: false,
    dbAllowedCidrs: [],
    backend: {
      cpu: 256,
      memoryMiB: 1024,
      // Smaller range for nonprod; tune as needed.
      autoScaling: { minCapacity: 1, maxCapacity: 2, cpuTargetPercent: 50 },
      origins: {
        admin: 'https://nonprod.library.geekway.com',
        librarian: 'https://nonprod.library.geekway.com',
        playAndWin: 'https://nonprod.library.geekway.com',
        ruleslawyerFrontend: 'https://nonprod.library.geekway.com',
      },
    },
    ruleslawyerFrontend: {
      cpu: 256,
      memoryMiB: 1024,
      autoScaling: { minCapacity: 1, maxCapacity: 2, cpuTargetPercent: 50 },
      auth0ClientId: 'E6PJhdNknPqcVouOfHZ2F2JzTm7LU4z5',
      appBaseUrl: 'https://nonprod.library.geekway.com',
      apiUrl: 'https://nonprod.library.geekway.com/api',
      legacyAdminUrl: 'https://nonprod.library.geekway.com/legacy/admin',
      legacyLibrarianUrl: 'https://nonprod.library.geekway.com/legacy/librarian',
      legacyPlayPrizeEntryUrl: 'https://nonprod.library.geekway.com/legacy/playandwin',
    },
    // Fresh account — let CDK create the GitHub OIDC provider.
    githubOidcProviderExists: false,
    githubRepos: {
      backend: 'geekwaytothewest/ruleslawyer-backend',
      frontend: 'geekwaytothewest/ruleslawyer-frontend',
      frontends: 'geekwaytothewest/frontends',
    },
    githubInfraRepo: 'geekwaytothewest/ruleslawyer-infra',
  },

  prod: {
    // Greenfield: new sub-account (replaces the old hand-built prod account
    // 328430331417, which is retired post-cutover).
    account: '435756742481',
    region: 'us-east-1',
    domainName: 'library.geekway.com',
    // No ARNs: CDK creates these secrets fresh in the new account, to be
    // populated after the first deploy (see CUTOVER.md). Re-add a boardgamegeek
    // ARN once that secret exists if the backend needs BGG.
    secrets: {},
    auth0: {
      domain: 'geekway.auth0.com',
      audience: 'https://api.ruleslawyer.geekway.com',
    },
    // Public DB endpoint, replicating the existing hand-built prod's direct
    // Postgres access. Posture is fixed here — flipping it later replaces the
    // DB; the allowlist below is the routine, replacement-free knob.
    dbPubliclyAccessible: true,
    dbAllowedCidrs: [
      { cidr: '150.195.142.146/32', description: 'Jeff' },
      { cidr: '76.16.185.30/32', description: 'Mattie Duplex' },
      { cidr: '24.52.164.175/32', description: 'Weef House' }
    ],
    // Meeple Meet embeds the site in an iframe.
    frameAncestors: [
      'https://app.meeplemeet.app',
      'https://meeple-meet-pwa-prod.web.app',
      'https://meeple-meet-pwa-dev.web.app',
    ],
    // Starts in 'count': check the WAF metrics / sampled requests for the peak
    // per-IP rate (especially from the venue at the con) before switching to
    // 'block'. 10k per 5 min is ~33 req/s from a single IP, sustained.
    waf: {
      action: 'count',
      apiRequestsPer5MinPerIp: 10_000,
      siteRequestsPer5MinPerIp: 15_000,
      venueCidrs: [],
      venueApiRequestsPer5MinPerIp: 100_000,
      venueSiteRequestsPer5MinPerIp: 150_000,
      managedRulesAction: 'count',
    },
    // Starting guesses: adjust them to the real bill and traffic. Raise
    // requestsPer5Min for the con, when far more people use the site.
    alerts: {
      requestsPer5Min: 50_000,
      errorRatePercent: 5,
      monthlyBudgetUsd: 200,
    },
    backend: {
      cpu: 256,
      memoryMiB: 2048,
      // Mirrors the existing hand-built prod: CPU target-tracking @ 50%, 1–10 tasks.
      // minCapacity 1 keeps a warm task: CPU target-tracking can scale in to 0 but
      // can't scale back out from 0 (no CPU metric with no tasks), so the floor is 1.
      autoScaling: { minCapacity: 1, maxCapacity: 10, cpuTargetPercent: 50 },
      origins: {
        admin: 'https://library.geekway.com',
        librarian: 'https://library.geekway.com',
        playAndWin: 'https://library.geekway.com',
        ruleslawyerFrontend: 'https://library.geekway.com',
      },
      // The Play and Win picker. Its account needs the attendee role at the
      // convention: add the email on the convention's Users page.
      m2mClients: [
        // TODO: the picker's own Auth0 client ID (AUTH0_CLIENT_ID in its env
        // file), not the frontend's. Synth fails while this is empty.
        { clientId: 'E6PJhdNknPqcVouOfHZ2F2JzTm7LU4z5', email: 'pnwpicker@geekway.com' },
      ],
    },
    ruleslawyerFrontend: {
      cpu: 256,
      memoryMiB: 1024,
      // minCapacity 1: keep one warm task — CPU target-tracking can't scale a
      // service back out from 0, so a user-facing service must not floor at 0.
      autoScaling: { minCapacity: 1, maxCapacity: 10, cpuTargetPercent: 50 },
      auth0ClientId: 'vLyWBk9cNfz66zHhDMcpi8BwDdSfycX6',
      appBaseUrl: 'https://library.geekway.com',
      apiUrl: 'https://library.geekway.com/api',
      legacyAdminUrl: 'https://library.geekway.com/legacy/admin',
      legacyLibrarianUrl: 'https://library.geekway.com/legacy/librarian',
      legacyPlayPrizeEntryUrl: 'https://library.geekway.com/legacy/playandwin',
    },
    // Set true if the prod account already has a GitHub Actions OIDC provider
    // (check: `aws iam list-open-id-connect-providers`). Importing avoids the
    // "provider already exists" failure; false creates it.
    githubOidcProviderExists: false,
    githubRepos: {
      backend: 'geekwaytothewest/ruleslawyer-backend',
      frontend: 'geekwaytothewest/ruleslawyer-frontend',
      frontends: 'geekwaytothewest/frontends',
    },
    githubInfraRepo: 'geekwaytothewest/ruleslawyer-infra',
  },
};
