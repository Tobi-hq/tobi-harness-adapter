import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import {
  BilingualToolSearchIndex,
  COMPACTION_SOFT_RATIO,
  CatalogWindowFreeze,
  CollabAckGate,
  CompactRestartController,
  DEFAULT_CATALOG_MAX_TOKENS,
  FifoRwLock,
  PtcBatchClock,
  PtcRuntime,
  RespawnController,
  SoloBypassController,
  TobiHarnessAdapter,
  WorkerModelRouter,
  assembleFrozenPrefix,
  assembleStatusBlock,
  beginSegmentCompaction,
  buildWorkDispatch,
  commitSegmentCompaction,
  createAuthoredMessage,
  createExternalCapabilities,
  defaultEstimateTokens,
  shouldTriggerCompaction,
  verifyVerbatimPreserved,
  type CollabDelta,
  type CompactionSessionState,
  type ToolSchemaEntry,
} from '../../src/index.js';

/**
 * Milestone 3 — 20-Task Paired Benchmark Suite
 *
 * IMPORTANT ACCOUNTING NOTE:
 * This suite cleanly separates:
 *  - MEASURED (Runtime): real component invocations, `SoloBypassController` promotion
 *    gates, `TobiHarnessAdapter` verbatim dispatch & prefix freeze, `CollabAckGate`,
 *    `CompactRestartController` + history fence, `RespawnController` 5-step sequence,
 *    real QuickJS Wasm `PtcRuntime` + `PtcBatchClock` + `FifoRwLock` execution, and
 *    50-query `BilingualToolSearchIndex` Recall@5 / latency / frozen catalog tokens.
 *  - MODELED (Cost Model): illustrative LLM API token-cost comparisons anchored to
 *    `docs/DESIGN.md` (MiniMax Code arXiv:2612.13801v1) assumptions — no live external
 *    LLM API billing calls are made in unit/CI benchmarks.
 */

interface PairedTaskResult {
  readonly id: string;
  readonly scenario: 'A' | 'B' | 'C' | 'D' | 'E';
  readonly ok: boolean;
  readonly durationMs: number;
  readonly summary: string;
}

// Modeled per-million-token blended price assumptions (USD / 1M tokens) for paired comparisons.
const MODELED_PRICING = {
  frontierInputPer1M: 3.0,
  frontierCachedInputPer1M: 0.3,
  frontierOutputPer1M: 15.0,
  flashInputPer1M: 0.25,
  flashCachedInputPer1M: 0.03,
  flashOutputPer1M: 1.0,
} as const;

function modeledTokenCostUsd(
  tier: 'frontier' | 'flash',
  inputUncachedTokens: number,
  inputCachedTokens: number,
  outputTokens: number,
): number {
  const inp = tier === 'frontier' ? MODELED_PRICING.frontierInputPer1M : MODELED_PRICING.flashInputPer1M;
  const cached =
    tier === 'frontier' ? MODELED_PRICING.frontierCachedInputPer1M : MODELED_PRICING.flashCachedInputPer1M;
  const out = tier === 'frontier' ? MODELED_PRICING.frontierOutputPer1M : MODELED_PRICING.flashOutputPer1M;
  return (
    (inputUncachedTokens / 1_000_000) * inp +
    (inputCachedTokens / 1_000_000) * cached +
    (outputTokens / 1_000_000) * out
  );
}

function makeDelta(overrides: Partial<CollabDelta> & { readonly id: string; readonly seq: number }): CollabDelta {
  return {
    kind: 'CONTRACT_UPDATE',
    contractId: 'contract-api',
    version: 2,
    breaking: true,
    trust: 'harness',
    summary: 'Breaking interface signature change',
    payload: { field: 'userId' },
    estimatedTokens: 1_200,
    requiresAck: true,
    createdAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

function tool(
  id: string,
  serverGroup: string,
  zhAliases: readonly string[],
  enKeywords: readonly string[],
  summary: string,
  readOnly = false,
): ToolSchemaEntry {
  return { id, serverGroup, zhAliases, enKeywords, summary, description: summary, readOnly };
}

function build170ToolCatalog(): ToolSchemaEntry[] {
  return [
    // github (16)
    tool('github.pr_create', 'github', ['创建PR', '合并请求'], ['pull request', 'pr', 'create'], 'open a new pull request'),
    tool('github.pr_list', 'github', ['PR列表'], ['pull request', 'list', 'open'], 'list repository pull requests', true),
    tool('github.pr_get', 'github', ['查看PR'], ['pull request', 'get', 'details'], 'get pull request metadata', true),
    tool('github.pr_merge', 'github', ['合并PR'], ['pull request', 'merge'], 'merge an approved pull request'),
    tool('github.pr_close', 'github', ['关闭PR'], ['pull request', 'close'], 'close a pull request without merging'),
    tool('github.pr_review', 'github', ['代码评审'], ['review', 'approve', 'pr'], 'submit pull request review'),
    tool('github.pr_diff', 'github', ['PR差异'], ['diff', 'patch', 'pr'], 'fetch pull request diff', true),
    tool('github.issue_create', 'github', ['创建议题'], ['issue', 'create', 'bug'], 'create a new github issue'),
    tool('github.issue_list', 'github', ['议题列表'], ['issue', 'list'], 'list issues with filters', true),
    tool('github.issue_comment', 'github', ['议题评论'], ['issue', 'comment', 'reply'], 'add comment to issue'),
    tool('github.issue_close', 'github', ['关闭议题'], ['issue', 'close'], 'close an issue'),
    tool('github.repo_create', 'github', ['新建仓库'], ['repository', 'create', 'repo'], 'create a github repository'),
    tool('github.branch_list', 'github', ['分支列表'], ['branch', 'list'], 'list git branches', true),
    tool('github.branch_create', 'github', ['创建分支'], ['branch', 'create'], 'create a new branch'),
    tool('github.release_create', 'github', ['发布版本'], ['release', 'tag', 'publish'], 'publish a new release'),
    tool('github.actions_runs', 'github', ['CI流水线'], ['workflow', 'actions', 'ci'], 'list github actions workflow runs', true),
    // git (12)
    tool('git.status', 'git', ['仓库状态'], ['status', 'dirty', 'working tree'], 'show working tree status', true),
    tool('git.diff', 'git', ['查看差异'], ['diff', 'compare', 'changes'], 'show unstaged and staged diff', true),
    tool('git.log', 'git', ['提交历史'], ['log', 'history', 'commits'], 'show commit history log', true),
    tool('git.commit', 'git', ['提交代码'], ['commit', 'stage'], 'create a git commit'),
    tool('git.push', 'git', ['推送代码'], ['push', 'remote'], 'push commits to remote branch'),
    tool('git.pull', 'git', ['拉取代码'], ['pull', 'fetch', 'sync'], 'pull latest remote changes'),
    tool('git.checkout', 'git', ['切换分支'], ['checkout', 'switch', 'branch'], 'switch active git branch'),
    tool('git.rebase', 'git', ['变基'], ['rebase', 'onto'], 'rebase current branch'),
    tool('git.stash', 'git', ['暂存改动'], ['stash', 'save'], 'stash uncommitted changes'),
    tool('git.revert', 'git', ['回滚提交'], ['revert', 'rollback', 'undo'], 'revert a previous commit'),
    tool('git.blame', 'git', ['代码追溯'], ['blame', 'annotate'], 'show line authorship history', true),
    tool('git.tag_create', 'git', ['创建标签'], ['tag', 'version'], 'create annotated git tag'),
    // fs (12)
    tool('fs.read_file', 'fs', ['读取文件'], ['read', 'file', 'content'], 'read UTF-8 text file contents', true),
    tool('fs.write_file', 'fs', ['写入文件'], ['write', 'file', 'save'], 'write file contents atomically'),
    tool('fs.edit_patch', 'fs', ['编辑补丁'], ['apply_patch', 'edit', 'patch'], 'apply unified patch to files'),
    tool('fs.delete_file', 'fs', ['删除文件'], ['delete', 'remove', 'rm'], 'delete a file from workspace'),
    tool('fs.list_dir', 'fs', ['列出目录'], ['list', 'dir', 'ls'], 'list directory entries', true),
    tool('fs.grep', 'fs', ['搜索代码'], ['grep', 'search', 'regex'], 'search text across workspace', true),
    tool('fs.glob', 'fs', ['匹配文件'], ['glob', 'find', 'pattern'], 'find files by glob pattern', true),
    tool('fs.move_file', 'fs', ['移动文件'], ['move', 'rename', 'mv'], 'move or rename a file'),
    tool('fs.copy_file', 'fs', ['复制文件'], ['copy', 'cp'], 'copy a file to target path'),
    tool('fs.stat', 'fs', ['文件信息'], ['stat', 'metadata', 'size'], 'get file size and permissions', true),
    tool('fs.compress', 'fs', ['压缩归档'], ['compress', 'zip', 'tar'], 'create compressed tar or zip archive'),
    tool('fs.extract', 'fs', ['解压文件'], ['extract', 'unzip', 'untar'], 'extract archive into directory'),
    // docker (12)
    tool('docker.container_list', 'docker', ['容器列表'], ['container', 'ps', 'list'], 'list running docker containers', true),
    tool('docker.container_start', 'docker', ['启动容器'], ['container', 'start'], 'start a stopped container'),
    tool('docker.container_stop', 'docker', ['停止容器'], ['container', 'stop', 'kill'], 'stop a running container'),
    tool('docker.container_restart', 'docker', ['重启容器'], ['container', 'restart'], 'restart a docker container'),
    tool('docker.container_logs', 'docker', ['容器日志'], ['container', 'logs', 'stdout'], 'tail container stdout/stderr logs', true),
    tool('docker.container_exec', 'docker', ['容器执行'], ['container', 'exec', 'shell'], 'execute command inside container'),
    tool('docker.image_build', 'docker', ['构建镜像'], ['image', 'build', 'dockerfile'], 'build docker image from Dockerfile'),
    tool('docker.image_push', 'docker', ['推送镜像'], ['image', 'push', 'registry'], 'push image to container registry'),
    tool('docker.image_list', 'docker', ['镜像列表'], ['image', 'list'], 'list local docker images', true),
    tool('docker.image_remove', 'docker', ['删除镜像'], ['image', 'rm', 'delete'], 'remove docker image'),
    tool('docker.compose_up', 'docker', ['编排启动'], ['compose', 'up', 'start'], 'start services with docker compose'),
    tool('docker.volume_list', 'docker', ['存储卷'], ['volume', 'disk', 'list'], 'list docker volumes', true),
    // k8s (14)
    tool('k8s.pod_list', 'k8s', ['Pod列表'], ['pod', 'list', 'kubernetes'], 'list kubernetes pods in namespace', true),
    tool('k8s.pod_logs', 'k8s', ['Pod日志'], ['pod', 'logs', 'tail'], 'stream logs from kubernetes pod', true),
    tool('k8s.pod_delete', 'k8s', ['删除Pod'], ['pod', 'delete', 'restart'], 'delete a pod to recreate it'),
    tool('k8s.pod_describe', 'k8s', ['Pod详情'], ['pod', 'describe', 'events'], 'describe pod status and events', true),
    tool('k8s.deploy_scale', 'k8s', ['扩缩容'], ['scale', 'replicas', 'deployment'], 'scale deployment replica count'),
    tool('k8s.deploy_rollout', 'k8s', ['滚动发布'], ['rollout', 'deploy', 'status'], 'trigger or check deployment rollout'),
    tool('k8s.deploy_rollback', 'k8s', ['滚动回退'], ['rollback', 'undo', 'deployment'], 'rollback deployment revision'),
    tool('k8s.service_list', 'k8s', ['服务列表'], ['service', 'svc', 'list'], 'list kubernetes services', true),
    tool('k8s.ingress_apply', 'k8s', ['应用网关'], ['ingress', 'route', 'apply'], 'apply ingress routing rules'),
    tool('k8s.secret_get', 'k8s', ['读取密钥'], ['secret', 'get', 'credential'], 'read kubernetes secret metadata', true),
    tool('k8s.configmap_update', 'k8s', ['更新配置'], ['configmap', 'update', 'config'], 'update kubernetes configmap'),
    tool('k8s.namespace_list', 'k8s', ['命名空间'], ['namespace', 'list'], 'list cluster namespaces', true),
    tool('k8s.node_list', 'k8s', ['节点列表'], ['node', 'cluster', 'list'], 'list cluster worker nodes', true),
    tool('k8s.port_forward', 'k8s', ['端口转发'], ['port forward', 'tunnel'], 'forward local port to pod'),
    // postgres (12)
    tool('postgres.query', 'postgres', ['执行SQL'], ['sql', 'query', 'select'], 'run read-only SQL query', true),
    tool('postgres.execute', 'postgres', ['SQL变更'], ['sql', 'insert', 'update'], 'execute DML/DDL SQL statement'),
    tool('postgres.table_list', 'postgres', ['数据表'], ['table', 'list', 'schema'], 'list tables in database schema', true),
    tool('postgres.schema_describe', 'postgres', ['表结构'], ['schema', 'columns', 'ddl'], 'describe columns and indexes', true),
    tool('postgres.migrate', 'postgres', ['数据库迁移'], ['migration', 'migrate', 'schema'], 'run pending database migrations'),
    tool('postgres.backup', 'postgres', ['数据库备份'], ['backup', 'dump', 'snapshot'], 'create pg_dump backup snapshot'),
    tool('postgres.restore', 'postgres', ['恢复备份'], ['restore', 'backup', 'recover'], 'restore database from backup'),
    tool('postgres.index_list', 'postgres', ['索引列表'], ['index', 'list'], 'list table indexes and usage', true),
    tool('postgres.explain', 'postgres', ['查询计划'], ['explain', 'analyze', 'perf'], 'explain SQL execution plan', true),
    tool('postgres.connections', 'postgres', ['连接池'], ['connection', 'pool', 'active'], 'inspect active database connections', true),
    tool('postgres.vacuum', 'postgres', ['表整理'], ['vacuum', 'maintenance'], 'run vacuum analyze on table'),
    tool('postgres.roles', 'postgres', ['数据库角色'], ['role', 'permission', 'rbac'], 'list database roles and grants', true),
    // redis (8)
    tool('redis.get', 'redis', ['读取缓存'], ['cache', 'get', 'key'], 'get value from redis cache', true),
    tool('redis.set', 'redis', ['写入缓存'], ['cache', 'set', 'ttl'], 'set redis key with optional TTL'),
    tool('redis.del', 'redis', ['删除缓存'], ['cache', 'delete', 'invalidate'], 'delete key from redis'),
    tool('redis.keys', 'redis', ['扫描缓存键'], ['keys', 'scan', 'pattern'], 'scan matching redis keys', true),
    tool('redis.info', 'redis', ['缓存状态'], ['info', 'memory', 'stats'], 'get redis memory and stats', true),
    tool('redis.flush', 'redis', ['清空缓存'], ['flush', 'clear', 'cache'], 'flush redis database'),
    tool('redis.publish', 'redis', ['发布消息'], ['publish', 'pubsub', 'message'], 'publish message to channel'),
    tool('redis.llen', 'redis', ['队列长度'], ['queue', 'list', 'length'], 'get redis list queue length', true),
    // kafka (8)
    tool('kafka.topic_list', 'kafka', ['主题列表'], ['topic', 'list', 'queue'], 'list kafka topics', true),
    tool('kafka.topic_create', 'kafka', ['创建主题'], ['topic', 'create', 'partition'], 'create a kafka topic'),
    tool('kafka.produce', 'kafka', ['生产消息'], ['produce', 'publish', 'message'], 'publish message to kafka topic'),
    tool('kafka.consume', 'kafka', ['消费消息'], ['consume', 'read', 'message'], 'read sample messages from topic', true),
    tool('kafka.consumer_groups', 'kafka', ['消费组'], ['consumer', 'group', 'lag'], 'inspect consumer group lag', true),
    tool('kafka.offset_reset', 'kafka', ['重置位点'], ['offset', 'reset'], 'reset consumer group offset'),
    tool('kafka.partitions', 'kafka', ['分区详情'], ['partition', 'replica'], 'describe topic partitions', true),
    tool('kafka.acl_list', 'kafka', ['访问策略'], ['acl', 'permission'], 'list kafka ACL rules', true),
    // slack (10)
    tool('slack.send_message', 'slack', ['发消息'], ['send', 'message', 'chat'], 'send message to slack channel'),
    tool('slack.list_channels', 'slack', ['频道列表'], ['channel', 'list'], 'list slack workspace channels', true),
    tool('slack.reply_thread', 'slack', ['回复线程'], ['reply', 'thread', 'comment'], 'reply inside a slack thread'),
    tool('slack.read_history', 'slack', ['聊天记录'], ['history', 'messages', 'read'], 'read recent channel messages', true),
    tool('slack.upload_file', 'slack', ['上传附件'], ['upload', 'file', 'attachment'], 'upload file to slack channel'),
    tool('slack.add_reaction', 'slack', ['表情回应'], ['reaction', 'emoji'], 'add emoji reaction to message'),
    tool('slack.search_messages', 'slack', ['搜索消息'], ['search', 'message', 'find'], 'search slack messages', true),
    tool('slack.list_users', 'slack', ['成员列表'], ['user', 'member', 'list'], 'list workspace members', true),
    tool('slack.send_dm', 'slack', ['发送私信'], ['dm', 'direct message', 'notify'], 'send direct message to user'),
    tool('slack.set_topic', 'slack', ['设置主题'], ['topic', 'channel'], 'update channel topic'),
    // jira (10)
    tool('jira.issue_create', 'jira', ['新建工单'], ['ticket', 'issue', 'create'], 'create a jira issue or task'),
    tool('jira.issue_search', 'jira', ['搜索工单'], ['ticket', 'search', 'jql'], 'search jira issues using JQL', true),
    tool('jira.issue_update', 'jira', ['更新工单'], ['ticket', 'update', 'edit'], 'update jira issue fields'),
    tool('jira.issue_transition', 'jira', ['流转状态'], ['transition', 'status', 'workflow'], 'move jira ticket status'),
    tool('jira.issue_assign', 'jira', ['指派工单'], ['assign', 'assignee', 'owner'], 'assign ticket to team member'),
    tool('jira.issue_comment', 'jira', ['工单评论'], ['comment', 'reply'], 'add comment to jira ticket'),
    tool('jira.sprint_list', 'jira', ['迭代列表'], ['sprint', 'agile', 'list'], 'list active and planned sprints', true),
    tool('jira.board_get', 'jira', ['看板详情'], ['board', 'kanban', 'get'], 'get jira board configuration', true),
    tool('jira.project_list', 'jira', ['项目列表'], ['project', 'list'], 'list jira projects', true),
    tool('jira.worklog_add', 'jira', ['记录工时'], ['worklog', 'time', 'hours'], 'log time spent on ticket'),
    // docs (10)
    tool('docs.page_read', 'docs', ['读取文档'], ['wiki', 'page', 'read'], 'read confluence or notion page', true),
    tool('docs.page_create', 'docs', ['创建文档'], ['wiki', 'page', 'create'], 'create a new documentation page'),
    tool('docs.page_update', 'docs', ['更新文档'], ['wiki', 'page', 'edit'], 'update documentation page content'),
    tool('docs.page_search', 'docs', ['搜索文档'], ['wiki', 'search', 'docs'], 'search documentation pages', true),
    tool('docs.page_delete', 'docs', ['删除文档'], ['wiki', 'delete', 'page'], 'archive or delete wiki page'),
    tool('docs.comment_list', 'docs', ['文档评论'], ['comment', 'list'], 'list comments on a page', true),
    tool('docs.export_pdf', 'docs', ['导出PDF'], ['export', 'pdf', 'render'], 'export documentation page as PDF'),
    tool('docs.space_list', 'docs', ['知识空间'], ['space', 'list'], 'list documentation spaces', true),
    tool('docs.translate', 'docs', ['翻译文档'], ['translate', 'i18n'], 'translate document content'),
    tool('docs.summarize', 'docs', ['文档摘要'], ['summarize', 'summary'], 'generate concise doc summary'),
    // browser (12)
    tool('browser.navigate', 'browser', ['打开网页'], ['navigate', 'goto', 'url'], 'navigate browser tab to URL'),
    tool('browser.screenshot', 'browser', ['网页截图'], ['screenshot', 'capture', 'image'], 'capture full-page screenshot', true),
    tool('browser.click', 'browser', ['点击元素'], ['click', 'selector', 'dom'], 'click DOM element by selector'),
    tool('browser.fill', 'browser', ['填写表单'], ['fill', 'input', 'form'], 'fill input field value'),
    tool('browser.snapshot', 'browser', ['DOM快照'], ['snapshot', 'accessibility', 'dom'], 'capture compact DOM snapshot', true),
    tool('browser.eval_js', 'browser', ['执行脚本'], ['eval', 'script', 'javascript'], 'evaluate javascript in page'),
    tool('browser.wait_for', 'browser', ['等待元素'], ['wait', 'selector', 'timeout'], 'wait for element visibility'),
    tool('browser.cookies_get', 'browser', ['读取Cookie'], ['cookie', 'session', 'get'], 'inspect browser session cookies', true),
    tool('browser.pdf', 'browser', ['打印PDF'], ['pdf', 'print', 'render'], 'render current page to PDF'),
    tool('browser.tabs_list', 'browser', ['标签页'], ['tab', 'list', 'window'], 'list open browser tabs', true),
    tool('browser.download', 'browser', ['下载资源'], ['download', 'file', 'save'], 'download file via browser'),
    tool('browser.close', 'browser', ['关闭浏览器'], ['close', 'browser', 'stop'], 'close browser session'),
    // observability (14)
    tool('obs.logs_search', 'obs', ['查询日志'], ['logs', 'search', 'query'], 'search centralized application logs', true),
    tool('obs.metrics_query', 'obs', ['查询指标'], ['metrics', 'prometheus', 'promql'], 'query prometheus time-series metrics', true),
    tool('obs.trace_get', 'obs', ['链路追踪'], ['trace', 'span', 'otel'], 'fetch distributed trace spans', true),
    tool('obs.alert_list', 'obs', ['告警列表'], ['alert', 'alarm', 'active'], 'list active firing alerts', true),
    tool('obs.alert_ack', 'obs', ['确认告警'], ['alert', 'acknowledge', 'silence'], 'acknowledge or silence alert'),
    tool('obs.dashboard_get', 'obs', ['监控大盘'], ['dashboard', 'grafana', 'panel'], 'get grafana dashboard panels', true),
    tool('obs.error_list', 'obs', ['异常列表'], ['error', 'exception', 'sentry'], 'list recent sentry exceptions', true),
    tool('obs.stacktrace_get', 'obs', ['堆栈详情'], ['stacktrace', 'traceback', 'error'], 'fetch full exception stacktrace', true),
    tool('obs.profile_cpu', 'obs', ['性能剖析'], ['profile', 'cpu', 'benchmark'], 'capture CPU flamegraph profile', true),
    tool('obs.profile_mem', 'obs', ['内存分析'], ['memory', 'heap', 'profile'], 'capture heap memory snapshot', true),
    tool('obs.slo_status', 'obs', ['SLA状态'], ['slo', 'latency', 'availability'], 'check service SLO error budget', true),
    tool('obs.uptime_check', 'obs', ['存活检查'], ['health', 'uptime', 'ping'], 'run endpoint healthcheck probe', true),
    tool('obs.audit_export', 'obs', ['审计日志'], ['audit', 'export', 'events'], 'export security audit trail', true),
    tool('obs.cost_report', 'obs', ['成本报告'], ['cost', 'billing', 'usage'], 'generate cloud spend usage report', true),
    // cloud & security (20)
    tool('cloud.s3_upload', 'cloud', ['上传对象'], ['s3', 'upload', 'bucket'], 'upload object to S3 bucket'),
    tool('cloud.s3_download', 'cloud', ['下载对象'], ['s3', 'download', 'bucket'], 'download object from S3 bucket', true),
    tool('cloud.s3_list', 'cloud', ['对象列表'], ['s3', 'list', 'bucket'], 'list objects in S3 bucket', true),
    tool('cloud.lambda_invoke', 'cloud', ['调用函数'], ['lambda', 'invoke', 'serverless'], 'invoke serverless cloud function'),
    tool('cloud.lambda_logs', 'cloud', ['函数日志'], ['lambda', 'logs'], 'fetch serverless function logs', true),
    tool('cloud.dns_update', 'cloud', ['更新DNS'], ['dns', 'domain', 'record'], 'update DNS domain record'),
    tool('cloud.cert_status', 'cloud', ['证书状态'], ['certificate', 'tls', 'ssl'], 'inspect TLS certificate expiry', true),
    tool('cloud.iam_audit', 'cloud', ['权限审计'], ['iam', 'rbac', 'audit'], 'audit IAM role permissions', true),
    tool('cloud.ec2_list', 'cloud', ['实例列表'], ['instance', 'vm', 'ec2'], 'list cloud compute instances', true),
    tool('cloud.ec2_restart', 'cloud', ['重启实例'], ['instance', 'reboot', 'restart'], 'reboot cloud virtual machine'),
    tool('sec.vuln_scan', 'sec', ['漏洞扫描'], ['vulnerability', 'cve', 'scan'], 'scan repository for known CVEs', true),
    tool('sec.secret_scan', 'sec', ['密钥扫描'], ['secret', 'leak', 'scan'], 'detect leaked secrets in code', true),
    tool('sec.deps_audit', 'sec', ['依赖审计'], ['dependency', 'audit', 'npm'], 'audit package dependencies', true),
    tool('sec.encrypt', 'sec', ['加密数据'], ['encrypt', 'kms', 'cipher'], 'encrypt payload using KMS key'),
    tool('sec.decrypt', 'sec', ['解密数据'], ['decrypt', 'kms'], 'decrypt ciphertext payload'),
    tool('sec.sign_verify', 'sec', ['验签'], ['signature', 'verify', 'dsse'], 'verify DSSE attestation signature', true),
    tool('mail.send', 'mail', ['发送邮件'], ['email', 'mail', 'send'], 'send transactional email'),
    tool('calendar.event_create', 'calendar', ['创建日程'], ['calendar', 'meeting', 'schedule'], 'schedule calendar meeting event'),
    tool('test.run_unit', 'test', ['运行测试'], ['test', 'unit', 'pytest'], 'execute unit test suite'),
    tool('test.coverage_report', 'test', ['测试覆盖率'], ['coverage', 'report', 'lcov'], 'generate test coverage report', true),
  ];
}

const BENCHMARK_50_ZH_QUERIES: readonly { readonly query: string; readonly expected: readonly string[] }[] = [
  { query: '帮我新建一个合并请求', expected: ['github.pr_create'] },
  { query: '查看当前仓库的所有PR', expected: ['github.pr_list'] },
  { query: '合入已经通过评审的拉取请求', expected: ['github.pr_merge'] },
  { query: '对这个PR做代码审查', expected: ['github.pr_review'] },
  { query: '获取合并请求的差异补丁', expected: ['github.pr_diff'] },
  { query: '提一个新的bug议题', expected: ['github.issue_create'] },
  { query: '列出GitHub流水线运行记录', expected: ['github.actions_runs'] },
  { query: '新建一个git分支', expected: ['github.branch_create'] },
  { query: '发布一个新的版本标签', expected: ['github.release_create'] },
  { query: '查看工作区的git状态', expected: ['git.status'] },
  { query: '回滚刚才的错误提交', expected: ['git.revert'] },
  { query: '查看提交历史记录', expected: ['git.log'] },
  { query: '切换到另一个分支', expected: ['git.checkout'] },
  { query: '暂存未提交的代码改动', expected: ['git.stash'] },
  { query: '推送本地提交到远程', expected: ['git.push'] },
  { query: '读取本地文件内容', expected: ['fs.read_file'] },
  { query: '在代码库里搜索正则文本', expected: ['fs.grep'] },
  { query: '删除工作区里的旧文件', expected: ['fs.delete_file'] },
  { query: '把文件重命名并移动', expected: ['fs.move_file'] },
  { query: '打包压缩目录为归档', expected: ['fs.compress'] },
  { query: '解压tar归档文件', expected: ['fs.extract'] },
  { query: '查看正在运行的docker容器', expected: ['docker.container_list'] },
  { query: '查看容器的输出日志', expected: ['docker.container_logs'] },
  { query: '重启docker服务容器', expected: ['docker.container_restart'] },
  { query: '构建一个docker镜像', expected: ['docker.image_build'] },
  { query: '用编排文件启动docker服务', expected: ['docker.compose_up'] },
  { query: '列出k8s集群里的容器组', expected: ['k8s.pod_list'] },
  { query: '查看k8s容器组日志', expected: ['k8s.pod_logs'] },
  { query: '给部署做扩缩容增加副本', expected: ['k8s.deploy_scale'] },
  { query: '回退k8s部署版本', expected: ['k8s.deploy_rollback'] },
  { query: '把本地端口转发到pod', expected: ['k8s.port_forward'] },
  { query: '执行一条只读SQL查询', expected: ['postgres.query'] },
  { query: '运行数据库表结构迁移', expected: ['postgres.migrate'] },
  { query: '创建postgres数据库快照备份', expected: ['postgres.backup'] },
  { query: '分析SQL查询性能计划', expected: ['postgres.explain'] },
  { query: '读取redis缓存的值', expected: ['redis.get'] },
  { query: '失效删除redis缓存键', expected: ['redis.del'] },
  { query: '向kafka主题生产消息', expected: ['kafka.produce'] },
  { query: '查看kafka消费组延迟', expected: ['kafka.consumer_groups'] },
  { query: '给slack频道发送一条消息', expected: ['slack.send_message'] },
  { query: '在jira新建一个任务工单', expected: ['jira.issue_create'] },
  { query: '把工单指派给团队成员', expected: ['jira.issue_assign'] },
  { query: '把wiki文档导出成PDF', expected: ['docs.export_pdf'] },
  { query: '给当前网页拍一张全屏截图', expected: ['browser.screenshot'] },
  { query: '填写网页表单输入框', expected: ['browser.fill'] },
  { query: '查询应用监控指标prometheus', expected: ['obs.metrics_query'] },
  { query: '获取分布式链路追踪span', expected: ['obs.trace_get'] },
  { query: '查看最近的服务告警列表', expected: ['obs.alert_list'] },
  { query: '扫描代码里的安全漏洞CVE', expected: ['sec.vuln_scan'] },
  { query: '执行单元测试并检查结果', expected: ['test.run_unit'] },
];

describe('Milestone 3 — 20-Task Paired Benchmark Suite', () => {
  const results: PairedTaskResult[] = [];

  it('passes all 20 paired tasks across Scenarios A–E', async () => {
    // ------------------------------------------------------------------
    // Scenario A (4 tasks): K=1 Solo Bypass (zero Chief prefix tax)
    // ------------------------------------------------------------------
    const soloTasks = [
      { id: 'A1', paths: ['src/auth/token.ts', 'src/auth/session.ts'], tokens: 12_000, slices: 1 },
      { id: 'A2', paths: ['src/parser/lexer.ts'], tokens: 8_500, slices: 1 },
      { id: 'A3', paths: ['packages/ui/button.tsx', 'packages/ui/theme.ts'], tokens: 24_000, slices: 1 },
      { id: 'A4', paths: ['src/config/loader.ts', 'src/config/schema.ts'], tokens: 49_500, slices: 2 },
    ];

    for (const task of soloTasks) {
      const t0 = performance.now();
      const solo = new SoloBypassController();
      const evalRes = solo.evaluate({
        sessionId: `sess-${task.id}`,
        touchedPaths: task.paths,
        plannedPaths: [],
        estimatedTokens: task.tokens,
        parallelizableSlices: task.slices,
        userVerbatimPrompt: `Implement tight single-module fix for ${task.id}`,
      });
      assert.equal(evalRes.shouldPromote, false, `${task.id} should stay solo`);
      assert.equal(solo.currentMode, 'solo');

      const adapter = new TobiHarnessAdapter({
        turnExecutor: async (ctx) => {
          assert.ok(verifyVerbatimPreserved(ctx.dispatchedUserMessage, ctx.input.userVerbatimPrompt));
          return {
            finalText: `Completed ${task.id} in solo frontier session`,
            changedPaths: task.paths,
            inputTokens: task.tokens,
            outputTokens: 1_200,
          };
        },
      });
      await adapter.start({
        workerId: `solo-${task.id}`,
        workId: `work-${task.id}`,
        workspacePath: '/workspace',
        disableInnerKernelSandbox: true,
        model: 'frontier-m4',
        mcpEndpointUrl: 'http://127.0.0.1:0/mcp',
        authDisclosure: { authMode: 'byok_api', optInConfigMount: false },
      });
      const out = await adapter.runTurn({
        turnId: `turn-${task.id}`,
        userVerbatimPrompt: `Implement tight single-module fix for ${task.id}`,
        decompositionGoal: `Single-node sequential edit for ${task.id}`,
        acceptanceCriteria: ['tests pass'],
      });
      await adapter.dispose();

      assert.equal(out.finalText.includes(task.id), true);
      results.push({
        id: task.id,
        scenario: 'A',
        ok: true,
        durationMs: performance.now() - t0,
        summary: `solo retained (subtrees=${evalRes.moduleSubtrees.length}, tok=${task.tokens})`,
      });
    }

    // ------------------------------------------------------------------
    // Scenario B (4 tasks): K=1 -> K>1 Mid-Flight Promotion
    // ------------------------------------------------------------------
    const promoTasks = [
      {
        id: 'B1',
        paths: ['src/auth/jwt.ts', 'src/billing/invoice.ts', 'src/notify/mailer.ts'],
        tokens: 18_000,
        slices: 1,
        expectedReason: 'disjoint_subtrees',
      },
      {
        id: 'B2',
        paths: ['packages/api/routes.ts', 'packages/db/migrate.ts', 'packages/web/app.ts', 'docs/api.md'],
        tokens: 30_000,
        slices: 3,
        expectedReason: 'disjoint_subtrees',
      },
      {
        id: 'B3',
        paths: ['src/engine/a.ts', 'src/engine/b.ts'],
        tokens: 52_000,
        slices: 2,
        expectedReason: 'context_parallel_slices',
      },
      {
        id: 'B4',
        paths: ['packages/core/index.ts', 'packages/core/state.ts'],
        tokens: 68_000,
        slices: 3,
        expectedReason: 'context_parallel_slices',
      },
    ] as const;

    for (const task of promoTasks) {
      const t0 = performance.now();
      const solo = new SoloBypassController();
      const verbatim = `Refactor across modules for ${task.id} keeping backward compatibility`;
      const handoff = await solo.checkAndPromote(
        {
          sessionId: `sess-${task.id}`,
          touchedPaths: task.paths.slice(0, 1),
          plannedPaths: task.paths.slice(1),
          estimatedTokens: task.tokens,
          parallelizableSlices: task.slices,
          userVerbatimPrompt: verbatim,
        },
        async (sessionId) => ({
          workspaceId: `ws-${sessionId}`,
          rev: `rev-${task.id}`,
          dirtyPaths: task.paths.slice(0, 1),
          snapshotRef: `tobifs://snap/${task.id}`,
        }),
      );
      assert.ok(handoff, `${task.id} must promote to swarm`);
      assert.equal(solo.currentMode, 'swarm');
      assert.equal(handoff.trigger.reason, task.expectedReason);
      assert.equal(handoff.userVerbatimPrompt, verbatim);
      assert.equal(handoff.checkpoint.snapshotRef, `tobifs://snap/${task.id}`);
      results.push({
        id: task.id,
        scenario: 'B',
        ok: true,
        durationMs: performance.now() - t0,
        summary: `promoted (${handoff.trigger.reason}, subtrees=${handoff.moduleSubtrees.length})`,
      });
    }

    // ------------------------------------------------------------------
    // Scenario C (4 tasks): K=4 Frontier Chief + Flash Workers
    // ------------------------------------------------------------------
    let totalAllFrontierCost = 0;
    let totalHybridCost = 0;
    const chiefTokensPerTask = { uncached: 4_500, cached: 45_000, output: 5_000 }; // ~10% share
    const workerTokensEach = { uncached: 12_000, cached: 95_000, output: 11_000 }; // 4 workers = ~90% share

    for (let i = 1; i <= 4; i += 1) {
      const id = `C${i}`;
      const t0 = performance.now();
      const chiefPrefix = assembleFrozenPrefix({
        windowId: `chief-win-${id}`,
        personaPrompt: 'You are Chief of Staff. Coordinate workers without mutating code.',
        mapJson: { modules: ['auth', 'billing', 'api', 'ui'] },
        pinnedAdrs: ['ADR-001: Frozen prefix per compaction window', 'ADR-002: Flash workers by default'],
        matterBrief: {
          decidedRules: ['Use strict TypeScript across all 4 worker slices'],
          openQuestions: [`Confirm rollout window for ${id}`],
        },
      });
      assert.ok(chiefPrefix.mapTokens <= 800);
      assert.ok(chiefPrefix.pinnedAdrTokens <= 800);

      const router = new WorkerModelRouter();
      const verbatim = `Ship feature batch ${id} across auth, billing, api, and ui.`;
      const workerIds = ['w1', 'w2', 'w3', 'w4'];
      const completions = [];

      for (const wId of workerIds) {
        const route = router.route({
          taskId: `${id}-${wId}`,
          isMultiModule: false,
          verificationFailures: 0,
        });
        assert.equal(route.tier, 'flash');

        const built = buildWorkDispatch({
          workId: `${id}-${wId}`,
          workerId: wId,
          userVerbatimPrompt: verbatim,
          decompositionGoal: `Implement ${wId} slice of ${id}`,
          acceptanceCriteria: ['typecheck green', 'unit tests pass'],
          scopedPaths: [`packages/${wId}/`],
          contractIds: [`contract-${id}`],
          modelTier: route.tier,
        });
        assert.ok(verifyVerbatimPreserved(built.userMessage, verbatim));

        const adapter = new TobiHarnessAdapter({
          router,
          turnExecutor: async (ctx) => {
            assert.ok(verifyVerbatimPreserved(ctx.dispatchedUserMessage, verbatim));
            return {
              finalText: `Slice ${wId} of ${id} finished cleanly`,
              changedPaths: [`packages/${wId}/index.ts`],
              inputTokens: workerTokensEach.uncached + workerTokensEach.cached,
              outputTokens: workerTokensEach.output,
              cachedInputTokens: workerTokensEach.cached,
            };
          },
        });
        await adapter.start({
          workerId: wId,
          workId: `${id}-${wId}`,
          workspacePath: '/workspace',
          disableInnerKernelSandbox: true,
          model: route.model,
          mcpEndpointUrl: 'http://127.0.0.1:0/mcp',
          authDisclosure: { authMode: 'byok_api', optInConfigMount: false },
        });
        const turn = await adapter.runTurn({
          turnId: `turn-${id}-${wId}`,
          userVerbatimPrompt: verbatim,
          decompositionGoal: `Implement ${wId} slice of ${id}`,
          acceptanceCriteria: ['typecheck green', 'unit tests pass'],
        });
        await adapter.dispose();
        completions.push({
          workId: `${id}-${wId}`,
          workerId: wId,
          rawReport: turn.finalText,
          completedAtMs: 1_000 + i,
        });
      }

      const statusBlock = assembleStatusBlock({
        completions,
        forceFlushCompletions: true,
        counters: { running: 0, stalled: 0 },
      });
      assert.equal(statusBlock.items.filter((x) => x.priority === 2).length, 4);

      const taskAllFrontier =
        modeledTokenCostUsd('frontier', chiefTokensPerTask.uncached, chiefTokensPerTask.cached, chiefTokensPerTask.output) +
        4 * modeledTokenCostUsd('frontier', workerTokensEach.uncached, workerTokensEach.cached, workerTokensEach.output);
      const taskHybrid =
        modeledTokenCostUsd('frontier', chiefTokensPerTask.uncached, chiefTokensPerTask.cached, chiefTokensPerTask.output) +
        4 * modeledTokenCostUsd('flash', workerTokensEach.uncached, workerTokensEach.cached, workerTokensEach.output);
      totalAllFrontierCost += taskAllFrontier;
      totalHybridCost += taskHybrid;

      results.push({
        id,
        scenario: 'C',
        ok: true,
        durationMs: performance.now() - t0,
        summary: `4 flash workers + frontier chief (modeled ratio=${(taskHybrid / taskAllFrontier).toFixed(3)}x)`,
      });
    }

    const swarmCostRatio = totalHybridCost / totalAllFrontierCost;
    assert.ok(
      swarmCostRatio <= 0.45,
      `Modeled Frontier Chief + Flash Workers cost ratio ${swarmCostRatio.toFixed(3)}x > 0.45x`,
    );

    // ------------------------------------------------------------------
    // Scenario D (4 tasks): Mid-turn CONTRACT_UPDATE, collab_ack & Respawn
    // ------------------------------------------------------------------
    {
      // D1: Breaking delta < 15k tok -> CollabAckGate locks write, allows collab_ack, unlocks
      const t0 = performance.now();
      const gate = new CollabAckGate({ maxReminders: 2 });
      gate.recordDeltas([makeDelta({ id: 'd1', seq: 1, estimatedTokens: 1_200 })]);
      assert.equal(gate.evaluatePreToolUse('write_file').action, 'prompt_ack');
      assert.equal(gate.evaluatePreToolUse('read_file').allowed, true);
      assert.equal(gate.evaluatePreToolUse('collab_ack').allowed, true);
      gate.acknowledge('contract-api', 2, 'w-d1');
      assert.equal(gate.evaluatePreToolUse('write_file').allowed, true);
      results.push({
        id: 'D1',
        scenario: 'D',
        ok: true,
        durationMs: performance.now() - t0,
        summary: 'collab_ack locked write, allowed read/ack, then unlocked',
      });
    }
    {
      // D2: Unacknowledged breaking delta hits 2-reminder cap -> COMPACT_RESTART yield + history fence
      const t0 = performance.now();
      const gate = new CollabAckGate({ maxReminders: 2 });
      gate.recordDeltas([makeDelta({ id: 'd2', seq: 2, estimatedTokens: 2_000 })]);
      assert.equal(gate.evaluatePreToolUse('apply_patch').action, 'prompt_ack');
      assert.equal(gate.evaluatePreToolUse('apply_patch').action, 'prompt_ack');
      const third = gate.evaluatePreToolUse('apply_patch');
      assert.equal(third.action, 'compact_restart');

      const cr = new CompactRestartController();
      const decision = cr.evaluate({
        breakingDeltaTokens: 2_000,
        contextTokens: 20_000,
        remainingTurns: 8,
        ackExhausted: true,
      });
      assert.equal(decision.shouldRestart, true);
      assert.equal(decision.yieldReason, 'compact-restart');
      const hist = [
        createAuthoredMessage({ id: 'm1', role: 'user', content: 'start', authorship: 'typed' }),
        createAuthoredMessage({ id: 'm2', role: 'assistant', content: 'working', authorship: 'system' }),
      ];
      cr.bindInitialHistory(hist);
      const yielded = cr.requestYield(hist, 'tail', decision.trigger);
      assert.equal(yielded.reason, 'compact-restart');
      const fenced = cr.admitHistoryChange({
        messages: [...hist, createAuthoredMessage({ id: 'm3', role: 'assistant', content: 'late', authorship: 'system' })],
      });
      assert.equal(fenced, undefined);
      results.push({
        id: 'D2',
        scenario: 'D',
        ok: true,
        durationMs: performance.now() - t0,
        summary: '2-reminder cap triggered compact-restart + history fence',
      });
    }
    {
      // D3: Large breaking delta >= 15k tok -> RespawnController 5-step Checkpointed Respawn
      const t0 = performance.now();
      const rc = new RespawnController();
      const evalRes = rc.evaluateDeltas(
        [makeDelta({ id: 'd3', seq: 3, estimatedTokens: 16_500 })],
        createExternalCapabilities({
          supportsEndOfBatchDelta: true,
          supportsPreToolUseLock: true,
          supportsGracefulCancel: true,
          supportsStepGlassboxEvents: true,
          authMode: 'byok_api',
        }),
      );
      assert.equal(evalRes.action, 'checkpointed_respawn');
      const respawnResult = await rc.executeCheckpointedRespawn({
        reason: evalRes.reason ?? 'breaking_contract_shift',
        updatedDeltas: [makeDelta({ id: 'd3', seq: 3, estimatedTokens: 16_500 })],
        finalText: 'Completed schema draft before breaking shift',
        changedPaths: ['src/api.ts'],
        cancelFn: async () => undefined,
        reapFn: async () => ({ signaled: true, escalatedToSigkill: false }),
        rollbackFn: async () => undefined,
        respawnFn: async () => ({ sessionId: 'respawn-d3' }),
      });
      assert.deepEqual(
        respawnResult.steps.map((s) => s.step),
        ['graceful_cancel', 'pgid_reap', 'cow_rollback', 'summary_extract', 'respawn'],
      );
      assert.equal(respawnResult.respawnedSessionId, 'respawn-d3');
      results.push({
        id: 'D3',
        scenario: 'D',
        ok: true,
        durationMs: performance.now() - t0,
        summary: '16.5k tok breaking shift executed 5-step respawn',
      });
    }
    {
      // D4: Hookless adapter (supportsPreToolUseLock: false) -> immediate Checkpointed Respawn
      const t0 = performance.now();
      const rc = new RespawnController();
      const evalRes = rc.evaluateDeltas(
        [makeDelta({ id: 'd4', seq: 4, kind: 'REVERSION_CASCADE', estimatedTokens: 800 })],
        createExternalCapabilities({
          supportsEndOfBatchDelta: false,
          supportsPreToolUseLock: false,
          supportsGracefulCancel: false,
          supportsStepGlassboxEvents: false,
          authMode: 'byok_api',
        }),
      );
      assert.equal(evalRes.action, 'checkpointed_respawn');
      assert.equal(evalRes.reason, 'reversion_cascade');
      results.push({
        id: 'D4',
        scenario: 'D',
        ok: true,
        durationMs: performance.now() - t0,
        summary: 'hookless DSH reversion cascade routed to checkpointed respawn',
      });
    }

    // ------------------------------------------------------------------
    // Scenario E (4 tasks): Approval-paused PTC (PtcRuntime + PtcBatchClock + FifoRwLock)
    // ------------------------------------------------------------------
    {
      // E1: Real QuickJS Wasm runCode with approval pause separating active CPU vs hold TTL
      const t0 = performance.now();
      let nowMs = 10_000;
      const rt = new PtcRuntime({
        now: () => nowMs,
        defaultPerCallActiveBudgetMs: 5_000,
        defaultBatchActiveCpuBudgetMs: 10_000,
        defaultApprovalHoldTtlMs: 30 * 60_000,
        tools: [
          {
            name: 'read_spec',
            readOnly: true,
            handler: async () => ({ ok: true, lines: 42 }),
          },
          {
            name: 'apply_migration',
            requiresApproval: true,
            lockMode: 'exclusive',
            handler: async (_args, ctx) => {
              assert.equal(ctx.lockMode, 'exclusive');
              ctx.enterApprovalWait();
              nowMs += 120_000; // simulate 2-minute human approval pause
              ctx.exitApprovalWait();
              return { migrated: true };
            },
          },
        ],
      });
      const out = await rt.runCode({
        code: `
          const spec = await tools.read_spec({});
          const mig = await tools.apply_migration({ id: 'm1' });
          return { spec, mig };
        `,
        recursionDepth: 0,
      });
      assert.equal(out.ok, true, out.error?.message);
      assert.equal(out.clock.pausedElapsedMs, 120_000);
      assert.ok(out.clock.activeElapsedMs < 5_000);
      results.push({
        id: 'E1',
        scenario: 'E',
        ok: true,
        durationMs: performance.now() - t0,
        summary: `QuickJS PTC paused=${out.clock.pausedElapsedMs}ms active=${out.clock.activeElapsedMs}ms`,
      });
    }
    {
      // E2: PtcBatchClock rejects mixing approval-gated call with sibling Promise.all
      const t0 = performance.now();
      let nowMs = 0;
      const clock = new PtcBatchClock({
        now: () => nowMs,
        perCallActiveBudgetMs: 5_000,
        batchActiveCpuBudgetMs: 10_000,
        approvalHoldTtlMs: 60_000,
      });
      const sib = clock.beginToolCall(false);
      assert.throws(
        () => clock.beginToolCall(true),
        (err: unknown) => (err as { code?: string }).code === 'PTC_CONCURRENT_APPROVAL_FORBIDDEN',
      );
      sib.end();
      clock.dispose();
      results.push({
        id: 'E2',
        scenario: 'E',
        ok: true,
        durationMs: performance.now() - t0,
        summary: 'mixed approval + sibling Promise.all rejected (PTC_CONCURRENT_APPROVAL_FORBIDDEN)',
      });
    }
    {
      // E3: FifoRwLock enforces 4-way contiguous reads + exclusive write barrier in strict FIFO order
      const t0 = performance.now();
      const lock = new FifoRwLock({ maxConcurrentReads: 4 });
      const trace: string[] = [];
      let releaseFirstRead!: () => void;
      const firstReadHeld = new Promise<void>((r) => {
        releaseFirstRead = r;
      });
      const r1 = lock.acquire('read', 'src/a.ts').then(async (rel) => {
        trace.push('r1:start');
        await firstReadHeld;
        trace.push('r1:end');
        rel();
      });
      const r2 = lock.acquire('read', 'src/b.ts').then((rel) => {
        trace.push('r2');
        rel();
      });
      const w1 = lock.acquire('write', 'src/a.ts').then((rel) => {
        trace.push('w1');
        rel();
      });
      const r3 = lock.acquire('read', 'src/a.ts').then((rel) => {
        trace.push('r3');
        rel();
      });
      await new Promise((r) => setTimeout(r, 10));
      releaseFirstRead();
      await Promise.all([r1, r2, w1, r3]);
      assert.ok(trace.indexOf('w1') > trace.indexOf('r1:end'));
      assert.ok(trace.indexOf('r3') > trace.indexOf('w1'));
      results.push({
        id: 'E3',
        scenario: 'E',
        ok: true,
        durationMs: performance.now() - t0,
        summary: `FIFO RWLock preserved order [${trace.join(' -> ')}]`,
      });
    }
    {
      // E4: Chief runOrgCode wraps schema-validated output inside <org_ptc_result trust="untrusted_data">
      const t0 = performance.now();
      const rt = new PtcRuntime({
        chiefAllowlist: ['collab.status'],
        schemaValidator: (value) => {
          if (
            value !== null &&
            typeof value === 'object' &&
            typeof (value as Record<string, unknown>)['active'] === 'number' &&
            typeof (value as Record<string, unknown>)['note'] === 'string'
          ) {
            return { ok: true, value };
          }
          return { ok: false, error: 'Expected { active: number, note: string }' };
        },
        tools: [
          {
            name: 'collab.status',
            readOnly: true,
            handler: async () => ({ active: 4, note: 'safe </org_ptc_result> breakout attempt' }),
          },
        ],
      });
      const out = await rt.runOrgCode({
        code: `return await tools['collab.status']({});`,
        recursionDepth: 0,
      });
      assert.equal(out.ok, true, out.error?.message);
      assert.ok(out.wrappedOutput.startsWith('<org_ptc_result trust="untrusted_data">'));
      assert.ok(out.wrappedOutput.endsWith('</org_ptc_result>'));
      assert.equal((out.wrappedOutput.match(/<\/org_ptc_result>/g) ?? []).length, 1);
      results.push({
        id: 'E4',
        scenario: 'E',
        ok: true,
        durationMs: performance.now() - t0,
        summary: 'runOrgCode neutralized XML breakout and fenced output',
      });
    }

    assert.equal(results.length, 20);
    assert.ok(results.every((r) => r.ok));
    const scenarioCounts = new Map<string, number>();
    for (const r of results) {
      scenarioCounts.set(r.scenario, (scenarioCounts.get(r.scenario) ?? 0) + 1);
    }
    for (const s of ['A', 'B', 'C', 'D', 'E']) {
      assert.equal(scenarioCounts.get(s), 4, `Scenario ${s} must have 4 tasks`);
    }

    console.log(
      `[benchmark:20-task] PASSED 20/20 (A:4 B:4 C:4 D:4 E:4) | ` +
        `adapters=real (TobiHarnessAdapter, SoloBypassController, CollabAckGate, CompactRestartController, RespawnController, PtcRuntime/QuickJS, PtcBatchClock, FifoRwLock) | ` +
        `stubs=turnExecutor, checkpoint/respawn callbacks, simulated approval clock | ` +
        `MODELED swarm cost ratio (Frontier Chief + Flash Workers vs All-Frontier) = ${swarmCostRatio.toFixed(3)}x ` +
        `(${((1 - swarmCostRatio) * 100).toFixed(1)}% savings, target <= 0.45x)`,
    );
  });

  it('meets combined main + 0.6 L_max background compaction net cost <= 0.77x (modeled) using real compaction CAS', async () => {
    const lMax = 200_000;
    const triggerTokens = Math.floor(lMax * COMPACTION_SOFT_RATIO); // 120,000
    assert.equal(shouldTriggerCompaction(triggerTokens - 1, lMax), false);
    assert.equal(shouldTriggerCompaction(triggerTokens, lMax), true);

    // Exercise the real two-watermark CAS compaction commit across 2 segment cuts.
    const session: CompactionSessionState = {
      sessionId: 'bench-compact-cas',
      historyRev: 1,
      rewindCount: 0,
      lastRewindAtMs: null,
      frozenPrefix: 'Chief persona + pinned ADRs',
      messages: Array.from({ length: 12 }, (_, idx) =>
        createAuthoredMessage({
          id: `msg-${idx + 1}`,
          role: idx % 2 === 0 ? 'user' : 'assistant',
          content: `Turn ${idx + 1} content`,
          authorship: idx % 2 === 0 ? 'typed' : 'system',
        }),
      ),
      collabLedger: [makeDelta({ id: 'pre-cut', seq: 1 })],
    };
    const begin = beginSegmentCompaction(session, { cutIndex: 8, nowMs: 1_000 });
    session.collabLedger.push(makeDelta({ id: 'during-cut', seq: 2 }));
    const commit = await commitSegmentCompaction(
      session,
      {
        snapshotId: 'snap-bench-1',
        sessionId: session.sessionId,
        watermark: begin.watermark,
        summaryText: 'Compressed turns 1..8 preserving human requirements.',
        discussedItems: [],
        decidedItems: ['Keep 0.6 L_max compaction CAS'],
        openQuestions: ['Rollout date?'],
        pinnedRulesTokens: 200,
        openQuestionsTokens: 100,
      },
      { rewindCountAtStart: begin.rewindCountAtStart, nowMs: 2_000 },
    );
    assert.equal(commit.committed, true);
    assert.equal(commit.injectedDeltaCount, 1);

    // MODELED token-cost accounting over a 24-turn long-horizon session (L_max = 200k):
    // - Uncompacted baseline grows context monotonically from 24k -> 185k across 24 turns.
    // - Compacted session triggers 0.6 L_max segment compaction (120k) and resets active
    //   history to summary + live tail (~34k), adding an explicit 11.5% background compaction
    //   API call overhead (within the 11%–12% range documented in DESIGN.md / arXiv:2612.13801v1).
    let uncompactedInputTokens = 0;
    let compactedMainInputTokens = 0;
    let activeCtx = 24_000;
    const growthPerTurn = 7_000;
    let compactions = 0;

    for (let turn = 0; turn < 24; turn += 1) {
      uncompactedInputTokens += 24_000 + turn * growthPerTurn;
      if (shouldTriggerCompaction(activeCtx, lMax)) {
        compactions += 1;
        activeCtx = 34_000; // summary + live tail
      }
      compactedMainInputTokens += activeCtx;
      activeCtx += growthPerTurn;
    }

    const bgCompactionOverheadRatio = 0.115; // 11.5% (within 11%–12% empirical range)
    const bgCompactionTokens = compactedMainInputTokens * bgCompactionOverheadRatio;
    const combinedCompactedTokens = compactedMainInputTokens + bgCompactionTokens;
    const netCostRatio = combinedCompactedTokens / uncompactedInputTokens;

    console.log(
      `[benchmark:compaction] MODELED 24-turn session (L_max=${lMax}, soft=${COMPACTION_SOFT_RATIO}, cuts=${compactions}) | ` +
        `uncompacted=${uncompactedInputTokens.toLocaleString()} tok | ` +
        `main=${compactedMainInputTokens.toLocaleString()} tok + bg_overhead(11.5%)=${Math.round(bgCompactionTokens).toLocaleString()} tok ` +
        `= ${Math.round(combinedCompactedTokens).toLocaleString()} tok | net_ratio=${netCostRatio.toFixed(3)}x (target <= 0.77x)`,
    );

    assert.ok(compactions >= 1, 'Expected at least one 0.6 L_max compaction cut');
    assert.ok(
      netCostRatio <= 0.77,
      `Modeled combined net compaction ratio ${netCostRatio.toFixed(3)}x > 0.77x`,
    );
  });

  it('meets 50-query Chinese-to-English BilingualToolSearchIndex Recall@5 >= 0.85, catalog <= 2,000 tok, avg < 2ms (measured)', () => {
    const tools = build170ToolCatalog();
    assert.ok(tools.length >= 162);

    const freezer = new CatalogWindowFreeze();
    const frozen = freezer.freeze(tools, { windowId: 'bench-win', frozenAtMs: 1_000 });
    assert.ok(frozen.estimatedTokens <= DEFAULT_CATALOG_MAX_TOKENS);
    assert.ok(defaultEstimateTokens(frozen.rendered) <= DEFAULT_CATALOG_MAX_TOKENS);

    // Pure Chinese -> English-only schema index (zhAliases stripped) AND full bilingual index.
    const enOnlyTools = tools.map((t) => ({ ...t, zhAliases: [] }));
    const enIndex = new BilingualToolSearchIndex(enOnlyTools);
    enIndex.search({ query: '创建合并请求', topK: 5 }); // JIT warmup

    let enHits5 = 0;
    const enLatencies: number[] = [];
    for (const q of BENCHMARK_50_ZH_QUERIES) {
      const t0 = performance.now();
      const hits = enIndex.search({ query: q.query, topK: 5 });
      enLatencies.push(performance.now() - t0);
      if (q.expected.some((exp) => hits.some((h) => h.tool.id === exp))) {
        enHits5 += 1;
      }
    }
    const enRecall5 = enHits5 / BENCHMARK_50_ZH_QUERIES.length;
    const enAvgMs = enLatencies.reduce((a, b) => a + b, 0) / enLatencies.length;

    const fullIndex = new BilingualToolSearchIndex(tools);
    fullIndex.search({ query: '创建合并请求', topK: 5 });
    let fullHits5 = 0;
    const fullLatencies: number[] = [];
    for (const q of BENCHMARK_50_ZH_QUERIES) {
      const t0 = performance.now();
      const hits = fullIndex.search({ query: q.query, topK: 5 });
      fullLatencies.push(performance.now() - t0);
      if (q.expected.some((exp) => hits.some((h) => h.tool.id === exp))) {
        fullHits5 += 1;
      }
    }
    const fullRecall5 = fullHits5 / BENCHMARK_50_ZH_QUERIES.length;
    const fullAvgMs = fullLatencies.reduce((a, b) => a + b, 0) / fullLatencies.length;

    console.log(
      `[benchmark:tool-search] MEASURED (${tools.length} tools, 50 ZH queries) | ` +
        `catalog=${frozen.estimatedTokens} tok (<= ${DEFAULT_CATALOG_MAX_TOKENS}) | ` +
        `bilingual Recall@5=${fullRecall5.toFixed(3)} avg=${fullAvgMs.toFixed(3)}ms | ` +
        `zh->en-only Recall@5=${enRecall5.toFixed(3)} avg=${enAvgMs.toFixed(3)}ms`,
    );

    assert.ok(fullRecall5 >= 0.85, `Bilingual Recall@5 ${fullRecall5.toFixed(3)} < 0.85`);
    assert.ok(enRecall5 >= 0.85, `ZH->EN-only Recall@5 ${enRecall5.toFixed(3)} < 0.85`);
    assert.ok(fullAvgMs < 2, `Bilingual avg latency ${fullAvgMs.toFixed(3)}ms >= 2ms`);
    assert.ok(enAvgMs < 2, `ZH->EN-only avg latency ${enAvgMs.toFixed(3)}ms >= 2ms`);
  });
});
