// AC-AWS-04, the final step of every deploy and destroy run: list what is still tagged
// `project=ascrum-migration` and fail if anything remains apart from the one-time bootstrap (tagged
// `ascrum-env=bootstrap`: the OIDC provider, the deploy role, the policies, the budget, and the CDK
// bootstrap stack when the owner tagged it as infra/README.md says).
//
//   AWS_REGION=… node infra/scripts/leftovers.ts
//
// Two regions are listed: the deploy region and us-east-1, where CloudFront's resources are indexed.
// The tagging index lags behind deletions, and keeps some deleted resources for good: an ECS task
// definition is only deregistered (INACTIVE), an ECS cluster turns INACTIVE, a deleted ECS service turns
// INACTIVE, a stopped ECS task stays STOPPED, a Secrets Manager secret may wait out its recovery window.
// Those are asked about directly, and none of them costs anything. So are the demo network's EC2 types
// (subnet, VPC, security group, route table, internet gateway), which the index listed for a while after a
// destroy in live run 11. Anything else still listed is retried a few times before the check fails.
import { DEMO_STACKS_DESTROY_ORDER, TAG } from '../src/names.ts'
import {
  awsCli,
  awsErrorLine,
  printable,
  realSleep,
  redact,
  runMain,
  stackStatus,
  type Aws,
  type AwsResult,
  type Sleep,
} from './aws.ts'

type Mapping = { ResourceARN: string; Tags?: { Key: string; Value: string }[] }

export type LeftoverReport = {
  ok: boolean
  kept: string[]
  gone: string[]
  remaining: string[]
  stacks: string[]
  /** Why a remaining resource was kept as a leftover, printed on its line (no decision depends on it). */
  reasons?: Record<string, string>
}

async function tagged(aws: Aws, region: string): Promise<Mapping[]> {
  const result = await aws([
    'resourcegroupstaggingapi',
    'get-resources',
    '--region',
    region,
    '--tag-filters',
    `Key=${TAG.project.key},Values=${TAG.project.value}`,
  ])
  if (result.code !== 0) throw new Error(`get-resources in ${region} failed: ${awsErrorLine(result)}`)
  return (JSON.parse(result.stdout) as { ResourceTagMappingList?: Mapping[] }).ResourceTagMappingList ?? []
}

function regionOf(arn: string): string {
  return arn.split(':')[3] || 'us-east-1'
}

/**
 * True when the service says the resource is gone or only a record of something deleted. A describe call
 * that fails without saying "not found" is never read as gone (fail-closed). When `reasons` is given, that
 * failure is recorded as the leftover's reason, so it does not print like an answer saying the resource is
 * still there (DEV-p5-infra-37). The decision is the same with or without `reasons`.
 */
export async function isGhost(aws: Aws, arn: string, reasons?: Map<string, string>): Promise<boolean> {
  const [, , service, region = '', , resource = ''] = arn.split(':')
  const where = ['--region', region || 'us-east-1']
  const failed = (result: AwsResult, gone: boolean): boolean => {
    if (!gone) reasons?.set(arn, describeFailure(result))
    return gone
  }
  if (service === 'ecs' && resource.startsWith('task-definition/')) {
    const result = await aws(['ecs', 'describe-task-definition', '--task-definition', arn, ...where])
    if (result.code !== 0) return failed(result, /not found|does not exist|Unable to describe/i.test(result.stderr))
    const status = (JSON.parse(result.stdout) as { taskDefinition?: { status?: string } }).taskDefinition?.status
    return status === 'INACTIVE' || status === 'DELETE_IN_PROGRESS'
  }
  if (service === 'ecs' && resource.startsWith('cluster/')) {
    const result = await aws(['ecs', 'describe-clusters', '--clusters', arn, ...where])
    if (result.code !== 0) return failed(result, false)
    return clusterAnswerSaysGone(result.stdout, arn)
  }
  if (service === 'secretsmanager') {
    const result = await aws(['secretsmanager', 'describe-secret', '--secret-id', arn, ...where])
    if (result.code !== 0) return failed(result, /ResourceNotFoundException/.test(result.stderr))
    return Boolean((JSON.parse(result.stdout) as { DeletedDate?: unknown }).DeletedDate)
  }
  const network = ec2Resource(arn)
  if (network) return ec2Gone(aws, arn, network, reasons)
  return false
}

// Live run 11: two subnets of the deleted demo VPC were still in the tagging index after the destroy, and a
// look 1 h 48 min later listed nothing. The check now asks EC2 about the demo network's own types (owner
// decision, 2026-11-29), one id per call, in the ARN's region. EC2 keeps no record of a deleted subnet, VPC,
// security group, route table or internet gateway (unlike an instance, which stays `terminated`), so a
// successful answer always means the resource exists, and only a not-found error can mean gone.
//
// The not-found codes are AWS's own, from "Error codes for the Amazon EC2 API"
// (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html, client error codes):
// InvalidSubnetID.NotFound "or InvalidSubnetId.NotFound" ("The specified subnet does not exist."),
// InvalidVpcID.NotFound, InvalidGroup.NotFound, InvalidRouteTableID.NotFound and
// InvalidInternetGatewayID.NotFound. The same page's "Eventual consistency" section warns that a resource
// may not yet be visible right after it is *created*; nothing creates demo resources while this check runs
// (the destroy has finished), so that window does not apply here.
const EC2_DEMO_TYPES = {
  subnet: {
    prefix: 'subnet',
    command: 'describe-subnets',
    flag: '--subnet-ids',
    operation: 'DescribeSubnets',
    notFound: ['InvalidSubnetID.NotFound', 'InvalidSubnetId.NotFound'],
  },
  vpc: {
    prefix: 'vpc',
    command: 'describe-vpcs',
    flag: '--vpc-ids',
    operation: 'DescribeVpcs',
    notFound: ['InvalidVpcID.NotFound'],
  },
  'security-group': {
    prefix: 'sg',
    command: 'describe-security-groups',
    flag: '--group-ids',
    operation: 'DescribeSecurityGroups',
    notFound: ['InvalidGroup.NotFound'],
  },
  'route-table': {
    prefix: 'rtb',
    command: 'describe-route-tables',
    flag: '--route-table-ids',
    operation: 'DescribeRouteTables',
    notFound: ['InvalidRouteTableID.NotFound'],
  },
  'internet-gateway': {
    prefix: 'igw',
    command: 'describe-internet-gateways',
    flag: '--internet-gateway-ids',
    operation: 'DescribeInternetGateways',
    notFound: ['InvalidInternetGatewayID.NotFound'],
  },
} as const
type Ec2DemoType = keyof typeof EC2_DEMO_TYPES

/**
 * An EC2 ARN of one of the demo network's types, with a well-formed region and id (EC2 ids are the type's
 * prefix and 8 or 17 hex digits), or null. Anything else, including any other EC2 type, is never asked.
 */
export function ec2Resource(arn: string): { type: Ec2DemoType; region: string; id: string } | null {
  const parts = arn.split(':')
  if (parts.length !== 6) return null
  const [scheme, , service, region = '', , resource = ''] = parts
  if (scheme !== 'arn' || service !== 'ec2' || !/^[a-z]{2}(-[a-z]+)+-\d+$/.test(region)) return null
  const [type = '', id = '', ...rest] = resource.split('/')
  if (rest.length > 0 || !Object.hasOwn(EC2_DEMO_TYPES, type)) return null
  const known = type as Ec2DemoType
  if (!new RegExp(`^${EC2_DEMO_TYPES[known].prefix}-([0-9a-f]{8}|[0-9a-f]{17})$`).test(id)) return null
  return { type: known, region, id }
}

/**
 * Gone only on EC2's clear "does not exist" for exactly this id: the call fails, its stderr holds exactly one
 * AWS error line, that line's code is the type's not-found code and its operation the one called, and every
 * EC2-style id anywhere in stderr is the asked id (at least once). Any other answer keeps it a leftover with
 * a reason: a refused or throttled call (UnauthorizedOperation, RequestLimitExceeded), another code, a
 * not-found naming another id or none, or a successful answer (the resource exists).
 */
async function ec2Gone(
  aws: Aws,
  arn: string,
  { type, region, id }: { type: Ec2DemoType; region: string; id: string },
  reasons?: Map<string, string>,
): Promise<boolean> {
  const spec = EC2_DEMO_TYPES[type]
  const result = await aws(['ec2', spec.command, spec.flag, id, '--region', region])
  if (result.code === 0) {
    // Never gone, whatever the answer says; stdout only picks the printed reason.
    try {
      const lists = JSON.stringify(JSON.parse(result.stdout)).includes(`"${id}"`)
      reasons?.set(arn, lists ? 'asked: still exists' : 'asked: not reported deleted')
    } catch {
      reasons?.set(arn, 'answer not JSON')
    }
    return false
  }
  const errors = [...result.stderr.matchAll(/An error occurred \(([^)\n]*)\) when calling the (\w+) operation/g)]
  const [only] = errors
  const notFound =
    errors.length === 1 &&
    (spec.notFound as readonly string[]).includes(only?.[1] ?? '') &&
    only?.[2] === spec.operation
  if (!notFound) {
    reasons?.set(arn, describeFailure(result))
    return false
  }
  const named = [...result.stderr.matchAll(/\b[a-z]+-[0-9a-f]{8,17}\b/g)].map((m) => m[0])
  if (named.length > 0 && named.every((other) => other === id)) return true
  reasons?.set(arn, named.length === 0 ? 'not-found answer names no id' : 'not-found answer names another id')
  return false
}

/**
 * A DescribeClusters answer says the cluster `arn` is gone only when it names that ARN exactly once, and
 * that one mention is a cluster with status INACTIVE or a failure with reason MISSING (DEV-p5-infra-50, owner
 * decision 2026-11-27). Everything else is not gone: an empty answer (`every` on `[]` had been true), a
 * failure with any other reason, an INACTIVE entry for another cluster, an entry with no ARN, the ARN named
 * twice, and an answer that is not JSON. As in ecsGhosts, an answer only clears the ARN its call asked about.
 */
function clusterAnswerSaysGone(stdout: string, arn: string): boolean {
  let answer: { clusters?: { clusterArn?: string; status?: string }[]; failures?: { arn?: string; reason?: string }[] }
  try {
    answer = JSON.parse(stdout) as typeof answer
  } catch {
    return false
  }
  const mentions = [
    ...(answer.clusters ?? []).filter((c) => c.clusterArn === arn).map((c) => c.status === 'INACTIVE'),
    ...(answer.failures ?? []).filter((f) => f.arn === arn).map((f) => f.reason === 'MISSING'),
  ]
  return mentions.length === 1 && mentions[0] === true
}

// The types isGhost asks about; every other leftover is a billable type that is never asked (S14). Used only
// for the printed reason. The demo network's EC2 types are not listed: ec2Gone gives every one it keeps a
// reason of its own (live run 11).
function asksAbout(arn: string): boolean {
  const [, , service, , , resource = ''] = arn.split(':')
  if (service === 'ecs') return resource.startsWith('task-definition/') || resource.startsWith('cluster/')
  return service === 'secretsmanager'
}

/**
 * A failed describe call in one short line, for the leftover's reason: the AWS error code when the CLI
 * printed one ("An error occurred (AccessDeniedException) when calling …"), else stderr's first line,
 * trimmed. Twelve-digit numbers (account ids) are removed either way (live run 7: a refused DescribeTasks
 * printed only "LEFTOVER …", and telling it from a task still stopping took the owner two AWS commands).
 */
export function describeFailure(result: { code: number; stderr: string }): string {
  const code = /\(([A-Za-z][A-Za-z0-9.]*)\)/.exec(result.stderr)?.[1]
  const text = code ?? awsErrorLine(result)
  return /AccessDenied|UnauthorizedOperation|NotAuthorized/i.test(text)
    ? `describe refused: ${text}`
    : `describe failed: ${text}`
}

// ECS services and tasks (live run 6: both were still in the tagging index after the destroy, as INACTIVE
// and STOPPED). They are described in batches per cluster: DescribeServices takes up to 10 services,
// DescribeTasks up to 100 tasks (Amazon ECS API Reference).
// - A service's status is ACTIVE, DRAINING or INACTIVE (API Reference, Service). INACTIVE is gone, and so
//   is a service the answer names in `failures` with reason MISSING: DeleteService says an INACTIVE service
//   may be cleaned up and purged, after which ECS no longer knows it (Q-p5-infra-13, owner answer). A
//   service is not billed; its tasks are, and they are checked one by one. DRAINING still runs tasks.
// - A task's lastStatus moves through PROVISIONING, PENDING, ACTIVATING, RUNNING, DEACTIVATING, STOPPING,
//   DEPROVISIONING to STOPPED (Developer Guide, "Amazon ECS task lifecycle"). Only STOPPED is gone, or a
//   task DescribeTasks reports as a MISSING failure (it keeps stopped tasks "for at least one hour").
// - Everything else is a leftover: any other state, a failure with any reason but MISSING, an ARN the
//   answer does not mention or mentions more than once, an answer that is not JSON, and every call that
//   fails (refused, cluster not found, throttled past the CLI's retries). A call that fails never counts
//   as gone, and an answer only clears ARNs its own call asked about.
const ECS_BATCH = { service: 10, task: 100 } as const
type EcsKind = keyof typeof ECS_BATCH

export function ecsResource(arn: string): { kind: EcsKind; region: string; cluster: string } | null {
  const [, partition = 'aws', service, region = '', account = '', resource = ''] = arn.split(':')
  const [kind, ...rest] = resource.split('/')
  if (service !== 'ecs' || (kind !== 'service' && kind !== 'task') || rest.length === 0) return null
  // The old ARN form has no cluster part; such a resource is in the default cluster.
  const name = rest.length > 1 ? (rest[0] ?? 'default') : 'default'
  return { kind, region, cluster: `arn:${partition}:ecs:${region}:${account}:cluster/${name}` }
}

type EcsAnswer = {
  services?: { serviceArn?: string; status?: string }[]
  tasks?: { taskArn?: string; lastStatus?: string }[]
  failures?: { arn?: string; reason?: string }[]
}

/**
 * The ECS services and tasks among `arns` that ECS says are deleted (INACTIVE) or stopped. When `reasons` is
 * given, it receives why each asked ARN that is not gone stays a leftover; nothing is decided from it.
 */
export async function ecsGhosts(aws: Aws, arns: string[], reasons?: Map<string, string>): Promise<Set<string>> {
  const groups = new Map<string, { kind: EcsKind; region: string; cluster: string; arns: string[] }>()
  for (const arn of arns) {
    const parsed = ecsResource(arn)
    if (!parsed) continue
    const key = `${parsed.kind} ${parsed.cluster}`
    const group = groups.get(key) ?? { ...parsed, arns: [] }
    group.arns.push(arn)
    groups.set(key, group)
  }
  const gone = new Set<string>()
  for (const { kind, region, cluster, arns: all } of groups.values()) {
    for (let i = 0; i < all.length; i += ECS_BATCH[kind]) {
      const batch = all.slice(i, i + ECS_BATCH[kind])
      const result = await aws([
        'ecs',
        kind === 'service' ? 'describe-services' : 'describe-tasks',
        '--cluster',
        cluster,
        kind === 'service' ? '--services' : '--tasks',
        ...batch,
        '--region',
        region || 'us-east-1',
      ])
      const explain = (why: (arn: string) => string) => {
        for (const arn of batch) if (!gone.has(arn)) reasons?.set(arn, why(arn))
      }
      if (result.code !== 0) {
        explain(() => describeFailure(result))
        continue // refused, throttled or failed: every ARN in the batch stays a leftover
      }
      let answer: EcsAnswer
      try {
        answer = JSON.parse(result.stdout) as EcsAnswer
      } catch {
        explain(() => 'answer not JSON')
        continue
      }
      const asked = new Set(batch)
      // Every entry of the answer as [ARN, says gone]; an ARN mentioned twice (or as found and as a failure)
      // is a contradictory answer and stays a leftover.
      const entries: [string | undefined, boolean][] = [
        ...(kind === 'service'
          ? (answer.services ?? []).map((s): [string | undefined, boolean] => [s.serviceArn, s.status === 'INACTIVE'])
          : (answer.tasks ?? []).map((t): [string | undefined, boolean] => [t.taskArn, t.lastStatus === 'STOPPED'])),
        ...(answer.failures ?? []).map((f): [string | undefined, boolean] => [f.arn, f.reason === 'MISSING']),
      ]
      const mentions = new Map<string, number>()
      for (const [arn] of entries) if (arn !== undefined) mentions.set(arn, (mentions.get(arn) ?? 0) + 1)
      for (const [arn, saysGone] of entries) {
        if (saysGone && arn !== undefined && asked.has(arn) && mentions.get(arn) === 1) gone.add(arn)
      }
      // The printed reason only: what the answer said about each asked ARN that is not gone.
      const said = new Map<string, string>()
      if (kind === 'service') for (const s of answer.services ?? []) said.set(s.serviceArn ?? '', `status ${s.status}`)
      else for (const t of answer.tasks ?? []) said.set(t.taskArn ?? '', `lastStatus ${t.lastStatus}`)
      for (const f of answer.failures ?? []) said.set(f.arn ?? '', `failure reason ${f.reason}`)
      explain((arn) => {
        const count = mentions.get(arn) ?? 0
        if (count === 0) return 'not in the answer'
        if (count > 1) return 'named more than once'
        return redact(said.get(arn) ?? 'not in the answer')
      })
    }
  }
  return gone
}

export async function findLeftovers(options: {
  aws: Aws
  region: string
  sleep?: Sleep
  attempts?: number
  pollMs?: number
}): Promise<LeftoverReport> {
  const { aws, region, sleep = realSleep, attempts = 6, pollMs = 30_000 } = options
  const stacks: string[] = []
  for (const stack of DEMO_STACKS_DESTROY_ORDER) {
    const status = await stackStatus(aws, stack, region)
    if (status !== null) stacks.push(`${stack} (${status})`)
  }

  let report: LeftoverReport = { ok: false, kept: [], gone: [], remaining: [], stacks }
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const kept: string[] = []
    const gone: string[] = []
    const remaining: string[] = []
    const reasons = new Map<string, string>()
    const seen = new Set<string>()
    const candidates: string[] = []
    for (const where of [...new Set([region, 'us-east-1'])]) {
      for (const mapping of await tagged(aws, where)) {
        if (seen.has(mapping.ResourceARN)) continue
        seen.add(mapping.ResourceARN)
        const env = mapping.Tags?.find((t) => t.Key === TAG.envKey)?.Value
        if (env === TAG.bootstrap) kept.push(mapping.ResourceARN)
        else candidates.push(mapping.ResourceARN)
      }
    }
    const ecsGone = await ecsGhosts(aws, candidates, reasons)
    for (const arn of candidates) {
      if (ecsGone.has(arn) || (ecsResource(arn) === null && (await isGhost(aws, arn, reasons)))) gone.push(arn)
      else remaining.push(arn)
    }
    for (const arn of remaining) {
      if (ecsResource(arn) !== null) continue // the ECS batches above gave the reason
      if (reasons.has(arn)) continue // isGhost's describe call failed and said how (DEV-p5-infra-37)
      reasons.set(arn, asksAbout(arn) ? 'asked: not reported deleted' : 'not checked: billable type')
    }
    report = {
      ok: stacks.length === 0 && remaining.length === 0,
      kept,
      gone,
      remaining,
      stacks,
      reasons: Object.fromEntries(reasons),
    }
    if (report.ok || stacks.length > 0 || attempt === attempts) break
    await sleep(pollMs) // the tagging index may still list something just deleted
  }
  return report
}

export function formatReport(report: LeftoverReport): string[] {
  const lines = [
    `Demo stacks still present: ${report.stacks.length === 0 ? 'none' : printable(report.stacks.join(', '))}`,
    `Kept (one-time bootstrap, ascrum-env=${TAG.bootstrap}): ${report.kept.length}`,
    ...report.kept.map((arn) => `  kept     ${printable(arn)}`),
    `Deleted, still in the tagging index (inactive or pending deletion): ${report.gone.length}`,
    ...report.gone.map((arn) => `  gone     ${printable(arn)}`),
    `Remaining: ${report.remaining.length}`,
    ...report.remaining.map((arn) => {
      const reason = report.reasons?.[arn]
      return `  LEFTOVER ${printable(arn)} (${printable(regionOf(arn))})${reason ? ` (${printable(reason)})` : ''}`
    }),
    report.ok ? 'OK: nothing from the demo remains.' : 'FAILED: demo resources remain (AC-AWS-04).',
  ]
  return lines
}

if (import.meta.main) {
  await runMain(async () => {
    const region = process.env.AWS_REGION
    if (!region) {
      console.error('AWS_REGION is required')
      process.exit(2)
    }
    const report = await findLeftovers({ aws: awsCli, region })
    for (const line of formatReport(report)) console.log(line)
    process.exit(report.ok ? 0 : 1)
  })
}
