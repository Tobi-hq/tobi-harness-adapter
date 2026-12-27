import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import {
  BM25F_FIELD_WEIGHTS,
  BilingualToolSearchIndex,
  CatalogWindowFreeze,
  DEFAULT_CATALOG_MAX_TOKENS,
  SYNONYM_ENTRY_COUNT,
  buildFrozenCatalog,
  cjkBigrams,
  defaultEstimateTokens,
  splitAsciiIdentifier,
  tokenizeWithWeights,
} from '../../src/tool-search/index.js';
import type { ToolSchemaEntry } from '../../src/types/wire.js';

function tool(
  id: string,
  serverGroup: string,
  zhAliases: readonly string[],
  enKeywords: readonly string[],
  summary: string,
  readOnly = false,
): ToolSchemaEntry {
  return {
    id,
    serverGroup,
    zhAliases,
    enKeywords,
    summary,
    description: summary,
    readOnly,
  };
}

/**
 * Realistic >= 162-tool MCP catalog across 14 servers (168 tools total).
 */
function buildRealisticCatalog(): ToolSchemaEntry[] {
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

// 50 realistic Chinese-to-English queries mapped to expected tool ID(s).
const BENCHMARK_50_QUERIES: readonly { readonly query: string; readonly expected: readonly string[] }[] = [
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

describe('Bilingual CJK-Bigram + BM25F Tool Search', () => {
  it('has >= 150 bilingual synonym entries and exact BM25F field weights', () => {
    assert.ok(
      SYNONYM_ENTRY_COUNT >= 150,
      `Expected >= 150 synonym entries, got ${SYNONYM_ENTRY_COUNT}`,
    );
    assert.deepEqual(BM25F_FIELD_WEIGHTS, {
      tool_id: 3.5,
      zh_aliases: 2.5,
      en_keywords: 2.5,
      server_group: 1.5,
      description: 1.0,
    });
  });

  it('splits ASCII identifiers, emits overlapping CJK bigrams, and bridges cross-script tokens', () => {
    assert.ok(splitAsciiIdentifier('pr_createV2-beta').includes('pr'));
    assert.ok(splitAsciiIdentifier('pr_createV2-beta').includes('create'));
    assert.ok(splitAsciiIdentifier('pr_createV2-beta').includes('beta'));

    const bigrams = cjkBigrams('合并请求');
    assert.deepEqual(bigrams, ['合并', '并请', '请求']);

    const mixed = tokenizeWithWeights('创建PR');
    assert.ok(mixed.primary.includes('创建'));
    assert.ok(mixed.primary.includes('pr'));
    assert.ok(mixed.primary.includes('建_pr'));
    assert.ok(mixed.expanded.includes('create'));
    assert.ok(mixed.expanded.includes('pull'));
  });

  it('achieves Recall@5 >= 0.85 and < 2ms avg/p95 latency on 50 Chinese queries over >= 162 tools', () => {
    const tools = buildRealisticCatalog();
    assert.ok(tools.length >= 162, `Expected >= 162 tools, got ${tools.length}`);

    const index = new BilingualToolSearchIndex(tools);
    assert.equal(index.size, tools.length);
    assert.equal(BENCHMARK_50_QUERIES.length, 50);

    // Warm up JIT once.
    index.search({ query: '创建合并请求', topK: 5 });

    let hitsAt1 = 0;
    let hitsAt5 = 0;
    const latenciesMs: number[] = [];
    const misses: string[] = [];

    for (const bench of BENCHMARK_50_QUERIES) {
      const t0 = performance.now();
      const results = index.search({ query: bench.query, topK: 5 });
      const elapsed = performance.now() - t0;
      latenciesMs.push(elapsed);

      const ids = results.map((r) => r.tool.id);
      const hit1 = bench.expected.some((exp) => ids[0] === exp);
      const hit5 = bench.expected.some((exp) => ids.includes(exp));
      if (hit1) hitsAt1 += 1;
      if (hit5) {
        hitsAt5 += 1;
      } else {
        misses.push(`"${bench.query}" expected=${bench.expected.join(',')} got=${ids.join(',')}`);
      }
    }

    const recallAt1 = hitsAt1 / BENCHMARK_50_QUERIES.length;
    const recallAt5 = hitsAt5 / BENCHMARK_50_QUERIES.length;
    const avgLatencyMs = latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length;
    const sortedLat = [...latenciesMs].sort((a, b) => a - b);
    const p95LatencyMs = sortedLat[Math.floor(sortedLat.length * 0.95)]!;

    console.log(
      `[tool-search benchmark] tools=${tools.length} queries=${BENCHMARK_50_QUERIES.length} ` +
        `Recall@1=${recallAt1.toFixed(3)} Recall@5=${recallAt5.toFixed(3)} ` +
        `avg=${avgLatencyMs.toFixed(3)}ms p95=${p95LatencyMs.toFixed(3)}ms`,
    );
    if (misses.length > 0) {
      console.log(`[tool-search misses]\n${misses.join('\n')}`);
    }

    assert.ok(recallAt5 >= 0.85, `Recall@5 ${recallAt5.toFixed(3)} < 0.85`);
    assert.ok(avgLatencyMs < 2, `avg latency ${avgLatencyMs.toFixed(3)}ms >= 2ms`);
    assert.ok(p95LatencyMs < 2, `p95 latency ${p95LatencyMs.toFixed(3)}ms >= 2ms`);

    // Also measure pure cross-language Chinese -> English-only schema Recall@5 (zhAliases stripped).
    const englishOnlyTools = tools.map((t) => ({ ...t, zhAliases: [] }));
    const enIndex = new BilingualToolSearchIndex(englishOnlyTools);
    enIndex.search({ query: '创建合并请求', topK: 5 });
    let enHits5 = 0;
    const enLatencies: number[] = [];
    for (const bench of BENCHMARK_50_QUERIES) {
      const t0 = performance.now();
      const res = enIndex.search({ query: bench.query, topK: 5 });
      enLatencies.push(performance.now() - t0);
      if (bench.expected.some((exp) => res.some((r) => r.tool.id === exp))) {
        enHits5 += 1;
      }
    }
    const enRecall5 = enHits5 / BENCHMARK_50_QUERIES.length;
    const enAvgMs = enLatencies.reduce((a, b) => a + b, 0) / enLatencies.length;
    console.log(
      `[tool-search english-only schema] Recall@5=${enRecall5.toFixed(3)} avg=${enAvgMs.toFixed(3)}ms`,
    );
    assert.ok(enRecall5 >= 0.85, `English-only Recall@5 ${enRecall5.toFixed(3)} < 0.85`);
  });

  it('enforces <= 2,000 token budget and byte-identical freezing per compaction window', () => {
    const tools = buildRealisticCatalog();
    const freezer = new CatalogWindowFreeze();

    const snap1 = freezer.freeze(tools, { windowId: 'win-1', frozenAtMs: 1_000 });
    assert.ok(
      snap1.estimatedTokens <= DEFAULT_CATALOG_MAX_TOKENS,
      `Expected <= ${DEFAULT_CATALOG_MAX_TOKENS} tok, got ${snap1.estimatedTokens}`,
    );
    assert.ok(
      defaultEstimateTokens(snap1.rendered) <= DEFAULT_CATALOG_MAX_TOKENS,
      'Rendered catalog exceeds conservative token estimator ceiling',
    );

    // Reorder tools and mutate a summary inside the same window -> MUST remain byte-identical.
    const shuffled = [...tools].reverse().map((t) => ({ ...t, summary: `${t.summary} UPDATED` }));
    const snap2 = freezer.freeze(shuffled, { windowId: 'win-1', frozenAtMs: 2_000 });
    assert.equal(snap2.rendered, snap1.rendered);
    assert.equal(snap2.hash, snap1.hash);

    // Order-independence across fresh builds (deterministic sorting).
    const directA = buildFrozenCatalog(tools, { windowId: 'a', frozenAtMs: 1 });
    const directB = buildFrozenCatalog([...tools].reverse(), { windowId: 'b', frozenAtMs: 1 });
    assert.equal(directA.rendered, directB.rendered);
    assert.equal(directA.hash, directB.hash);
  });

  it('supports serverGroup and readOnlyOnly filtering', () => {
    const index = new BilingualToolSearchIndex(buildRealisticCatalog());

    const ghReadOnly = index.search({
      query: 'pull request',
      serverGroup: 'github',
      readOnlyOnly: true,
      topK: 10,
    });
    assert.ok(ghReadOnly.length > 0);
    for (const item of ghReadOnly) {
      assert.equal(item.tool.serverGroup, 'github');
      assert.equal(item.tool.readOnly, true);
    }
  });
});
