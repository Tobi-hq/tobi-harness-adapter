/**
 * Static bilingual synonym dictionary (>= 150 entries) bridging Chinese and
 * English software-engineering action verbs, VCS/DevOps nouns, and MCP domains.
 *
 * Groups are expanded into a bidirectional lookup map at module initialization
 * so queries in either script deterministically map onto tool schemas.
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  // Core CRUD & file operations
  ['读取', '查看', '获取', '拉取', '读', 'read', 'get', 'fetch', 'view', 'cat', 'inspect'],
  ['写入', '保存', '写', '写入文件', 'write', 'save', 'put', 'store', 'persist'],
  ['编辑', '修改', '更新', '改动', '修补', '改', 'edit', 'update', 'modify', 'patch', 'replace'],
  ['删除', '移除', '删', '清除', '销毁', 'delete', 'remove', 'rm', 'del', 'drop', 'purge', 'unlink'],
  ['创建', '新建', '新增', '建立', '打开', '建', 'create', 'new', 'open', 'add', 'init', 'make', 'generate'],
  ['搜索', '查找', '检索', '搜', '找', '查询', 'search', 'grep', 'find', 'lookup', 'query', 'rg'],
  ['列出', '列表', '浏览', '遍历', '列举', 'list', 'ls', 'dir', 'browse', 'enumerate'],
  ['文件', '档案', 'file', 'files', 'path', 'filepath'],
  ['目录', '文件夹', '路径', 'directory', 'folder', 'dir', 'path'],
  ['移动', '重命名', '改名', 'move', 'mv', 'rename'],
  ['复制', '拷贝', '克隆', 'copy', 'cp', 'clone', 'duplicate'],
  ['上传', '导入文件', 'upload', 'put', 'import'],
  ['下载', '导出文件', 'download', 'export', 'pull'],
  ['压缩', '打包', '归档', 'compress', 'zip', 'tar', 'archive', 'pack'],
  ['解压', '解包', '提取', 'extract', 'unzip', 'untar', 'unpack'],
  ['比较', '对比', '差异', 'diff', 'compare', 'delta'],
  ['校验', '验证', '检查', '核验', '检验', 'validate', 'verify', 'check', 'assert', 'lint'],
  ['格式化', '美化', '排版', 'format', 'fmt', 'prettify', 'prettier'],
  ['解析', '分析', 'parse', 'analyze', 'analyse', 'ast'],
  ['导出', '输出', 'export', 'dump', 'emit'],
  ['导入', '加载', '引入', 'import', 'load', 'ingest'],
  ['过滤', '筛选', 'filter', 'select', 'where'],
  ['排序', '排列', 'sort', 'order', 'rank'],
  ['统计', '计数', '汇总', 'count', 'stats', 'summary', 'aggregate'],
  ['清空', '重置', 'reset', 'clear', 'flush', 'truncate'],
  ['追加', '添加', 'append', 'add', 'push'],
  ['内容', '正文', '文本', 'content', 'text', 'body'],
  ['元数据', '属性', '信息', 'metadata', 'stat', 'info', 'attributes'],
  ['批量', '批处理', 'batch', 'bulk', 'multi'],
  ['同步', '对齐', 'sync', 'synchronize', 'mirror'],

  // Git / VCS / Pull Request / Code Review
  ['合并请求', '拉取请求', 'pr', 'mr', 'pull request', 'merge request', 'pull_request', 'pr_create'],
  ['提交', '提交代码', 'commit', 'commits', 'checkin'],
  ['分支', 'branch', 'branches'],
  ['标签', '版本标签', 'tag', 'tags', 'label', 'labels'],
  ['变基', 'rebase'],
  ['合并', '合入', 'merge'],
  ['冲突', 'conflict', 'conflicts'],
  ['签出', '切换分支', '切分支', 'checkout', 'switch'],
  ['推送', 'push', 'publish'],
  ['拉取', '同步代码', 'pull', 'fetch', 'sync'],
  ['暂存', '储藏', 'stash', 'stage'],
  ['回滚', '撤销', '撤回', '还原', '恢复版本', 'revert', 'rollback', 'undo', 'restore'],
  ['评审', '审查', '代码评审', '代码审查', '审核', 'review', 'code review', 'approve', 'lgtm'],
  ['议题', '工单', '问题单', 'issue', 'issues', 'ticket'],
  ['里程碑', 'milestone', 'milestones'],
  ['发布', '发版', '上线', 'release', 'publish', 'ship'],
  ['仓库', '代码库', 'repo', 'repository', 'git'],
  ['历史', '提交历史', '提交记录', 'history', 'log', 'commits'],
  ['责备', '追溯', '归属', 'blame', 'annotate'],
  ['补丁', 'patch', 'apply_patch', 'diff'],
  ['工作树', '工作区', 'worktree', 'workspace'],
  ['状态', '健康状态', '运行状态', 'status', 'health', 'state'],
  ['关闭', '结束', 'close', 'shut', 'terminate'],
  ['重新打开', '重开', 'reopen'],
  ['分配', '指派', 'assign', 'assignee'],
  ['审查者', '评审人', 'reviewer', 'reviewers'],
  ['分支保护', 'protection', 'protect'],
  ['分叉', '派生', 'fork'],
  ['星标', '收藏', 'star', 'favorite'],

  // DevOps / Containers / Cloud / Kubernetes
  ['容器', 'docker', 'container', 'containers'],
  ['镜像', 'image', 'images', 'registry'],
  ['容器组', 'pod', 'pods'],
  ['编排', '集群编排', 'compose', 'kubernetes', 'k8s'],
  ['集群', 'cluster', 'clusters'],
  ['节点', '主机', 'node', 'nodes', 'host'],
  ['部署', '上线部署', '发布部署', 'deploy', 'deployment', 'rollout'],
  ['服务', 'service', 'svc', 'services'],
  ['扩缩容', '扩容', '缩容', '弹性伸缩', 'scale', 'autoscale', 'replicas'],
  ['日志', '输出日志', '系统日志', 'log', 'logs', 'logging', 'journal'],
  ['指标', '监控指标', 'metric', 'metrics', 'prometheus'],
  ['监控', '可观测', '观测', 'monitor', 'monitoring', 'observability', 'telemetry'],
  ['告警', '报警', '警报', 'alert', 'alerts', 'alarm', 'pagerduty'],
  ['链路追踪', '追踪', '调用链', 'trace', 'traces', 'tracing', 'span', 'otel'],
  ['仪表盘', '看板面板', '大盘', 'dashboard', 'grafana', 'panel'],
  ['命名空间', 'namespace', 'ns'],
  ['密钥', '秘钥', '机密', '密码', '凭证', 'secret', 'secrets', 'credential', 'key', 'password'],
  ['配置', '设置', '参数', 'config', 'configuration', 'configmap', 'settings', 'cfg'],
  ['负载均衡', '入口', '网关', 'ingress', 'load balancer', 'gateway', 'route'],
  ['网络', '虚拟网络', 'network', 'vpc', 'subnet', 'net'],
  ['存储卷', '磁盘', '卷', '挂载', 'volume', 'pvc', 'pv', 'disk', 'storage', 'bucket', 's3'],
  ['云函数', '无服务', '函数', 'lambda', 'function', 'serverless', 'faas'],
  ['流水线', '持续集成', '持续部署', '工作流', 'pipeline', 'ci', 'cd', 'workflow', 'actions', 'job'],
  ['构建', '编译', '打包构建', 'build', 'compile', 'bundle'],
  ['运行', '执行', '跑', 'run', 'execute', 'exec', 'invoke'],
  ['重启', '重新启动', 'restart', 'reboot', 'reload'],
  ['停止', '终止', '杀掉', '暂停', 'stop', 'kill', 'halt', 'pause', 'cancel'],
  ['启动', '开启', '拉起', 'start', 'boot', 'launch', 'up'],
  ['端口转发', '转发', 'port forward', 'portforward', 'forward', 'tunnel'],
  ['环境变量', '环境', 'env', 'environment', 'dotenv'],
  ['域名', '解析域名', 'dns', 'domain', 'hostname'],
  ['代理', '反向代理', 'proxy', 'nginx'],
  ['定时任务', '计划任务', '定时器', 'cron', 'schedule', 'scheduler', 'timer'],
  ['实例', '虚拟机', 'instance', 'vm', 'server', 'ec2'],
  ['回退', '滚动回退', 'rollback', 'undo'],
  ['配额', '限额', '限制', 'quota', 'limit', 'rate limit', 'throttle'],

  // Database / SQL / Cache / Queue
  ['数据库', '库', 'database', 'db', 'postgres', 'postgresql', 'mysql', 'sqlite'],
  ['表格', '表', '数据表', 'table', 'tables'],
  ['模式', '结构', '表结构', 'schema', 'ddl'],
  ['迁移', '数据库迁移', '升级表结构', 'migration', 'migrate'],
  ['索引', 'index', 'indexes', 'reindex'],
  ['事务', 'transaction', 'tx', 'begin', 'commit', 'rollback'],
  ['备份', '快照', 'backup', 'snapshot', 'dump'],
  ['恢复', '还原备份', 'restore', 'recover'],
  ['缓存', 'redis', 'cache', 'cached', 'memcached', 'ttl'],
  ['队列', '消息队列', 'queue', 'kafka', 'sqs', 'rabbitmq', 'topic'],
  ['消息', '发布消息', '订阅', 'message', 'msg', 'publish', 'subscribe', 'pubsub', 'consumer', 'producer'],
  ['向量', '嵌入', 'vector', 'embedding', 'embeddings'],
  ['集合', '文档库', 'collection', 'mongodb', 'nosql'],
  ['连接池', '连接', 'connection', 'pool', 'connect'],
  ['sql', '查询语句', '执行sql', 'query', 'select', 'insert', 'sql'],
  ['行', '记录', 'row', 'rows', 'record', 'records'],
  ['列', '字段', 'column', 'columns', 'field', 'fields'],
  ['分片', '分区', 'shard', 'partition'],
  ['副本', '主从', 'replica', 'replication'],
  ['锁', '加锁', 'lock', 'mutex', 'rwlock'],

  // Testing / Debugging / Security / Performance
  ['测试', '单测', '单元测试', '集成测试', '端到端测试', 'test', 'tests', 'testing', 'unit', 'e2e', 'pytest', 'jest'],
  ['覆盖率', '测试覆盖', 'coverage', 'cov', 'lcov'],
  ['调试', '断点', '排查', 'debug', 'debugger', 'breakpoint', 'troubleshoot'],
  ['错误', '报错', '故障', 'error', 'errors', 'err', 'fail', 'failure', 'bug'],
  ['异常', '崩溃', 'exception', 'crash', 'panic', 'fatal'],
  ['堆栈', '调用栈', '报错栈', 'stacktrace', 'stack', 'traceback', 'backtrace'],
  ['性能', '耗时', '剖析', '基准测试', 'performance', 'perf', 'profile', 'profiler', 'benchmark', 'latency'],
  ['内存', '堆', 'memory', 'mem', 'heap', 'oom'],
  ['漏洞', '安全漏洞', '风险', 'vulnerability', 'vuln', 'cve', 'advisory', 'security'],
  ['扫描', '审计', '安全扫描', '检查漏洞', 'scan', 'audit', 'sast', 'dast'],
  ['权限', '授权', '访问控制', '角色', 'permission', 'permissions', 'rbac', 'acl', 'role', 'iam'],
  ['认证', '鉴权', '登录', '令牌', 'auth', 'authenticate', 'login', 'oauth', 'jwt', 'token', 'sso'],
  ['证书', 'certificate', 'cert', 'tls', 'ssl', 'x509'],
  ['加密', 'encrypt', 'encryption', 'cipher', 'kms'],
  ['解密', 'decrypt', 'decryption'],
  ['签名', '验签', 'sign', 'signature', 'verify', 'dsse'],
  ['防火墙', '安全组', '策略', 'firewall', 'policy', 'waf', 'rule'],
  ['静态检查', '代码检查', 'lint', 'linter', 'eslint', 'ruff', 'clippy'],
  ['类型检查', 'typecheck', 'tsc', 'mypy'],
  ['泄漏', '泄露', 'leak', 'secret scan'],
  ['依赖', '包', '第三方库', 'dependency', 'dependencies', 'package', 'packages', 'npm', 'pip', 'cargo', 'pnpm'],
  ['版本', '升级', '更新版本', 'version', 'upgrade', 'bump', 'semver'],
  ['许可证', '开源协议', 'license', 'spdx'],

  // Communication / Project Management / Docs
  ['通知', '提醒', '推送通知', 'notify', 'notification', 'notifications', 'ping', 'remind'],
  ['邮件', '电子邮件', '发送邮件', '发邮件', 'email', 'mail', 'smtp', 'inbox'],
  ['聊天', '会话', '私信', 'chat', 'slack', 'discord', 'teams', 'dm', 'thread'],
  ['频道', '群组', 'channel', 'channels', 'room'],
  ['发送', '发', '投递', 'send', 'post', 'deliver', 'dispatch'],
  ['回复', '答复', '评论', '留言', 'reply', 'comment', 'respond', 'answer'],
  ['日历', '日程', '预约', 'calendar', 'event', 'events', 'schedule', 'appointment'],
  ['会议', '约会', '开会', 'meeting', 'meetings', 'zoom', 'call'],
  ['任务', '待办', '事项', 'task', 'tasks', 'todo', 'jira', 'linear', 'story'],
  ['看板', '冲刺', '迭代', 'board', 'kanban', 'sprint', 'backlog', 'project'],
  ['文档', '说明', '手册', '维基', 'doc', 'docs', 'document', 'documentation', 'wiki', 'confluence', 'notion', 'readme'],
  ['页面', '文章', '笔记', 'page', 'pages', 'note', 'notes', 'article'],
  ['附件', 'attachment', 'attachments', 'asset'],
  ['用户', '成员', '人员', '账号', 'user', 'users', 'member', 'members', 'account', 'owner'],
  ['团队', '群', '部门', 'team', 'teams', 'group', 'groups'],
  ['组织', '公司', '租户', 'org', 'organization', 'tenant'],
  ['审批', '批准', '拒绝', 'approval', 'approve', 'reject', 'decision'],
  ['报告', '报表', '日报', '周报', 'report', 'reports', 'brief', 'digest'],
  ['翻译', 'translate', 'translation', 'i18n'],
  ['摘要', '总结', '概括', 'summarize', 'summary', 'tl;dr'],

  // Browser / Automation / HTTP / API
  ['浏览器', '网页', 'browser', 'playwright', 'puppeteer', 'chromium', 'chrome', 'web'],
  ['截图', '截屏', '快照', 'screenshot', 'capture', 'snapshot', 'screen'],
  ['点击', '按键', '点', 'click', 'tap', 'press'],
  ['导航', '跳转', '访问', '打开网页', 'navigate', 'goto', 'visit', 'url'],
  ['表单', '填写', '输入', 'form', 'fill', 'type', 'input', 'submit'],
  ['元素', '选择器', 'dom', 'element', 'selector', 'xpath', 'css'],
  ['接口', '网络请求', '请求', '回调', 'http', 'https', 'api', 'rest', 'graphql', 'webhook', 'endpoint', 'request'],
  ['响应', '返回值', 'response', 'result', 'output'],
  ['下载', '爬取', '抓取', 'scrape', 'crawl', 'fetch', 'download'],
  ['渲染', '导出pdf', 'pdf', 'render', 'print'],
  ['执行脚本', '脚本', 'script', 'eval', 'javascript', 'js'],
  ['剪贴板', '粘贴', 'clipboard', 'paste'],
  ['会话', 'cookie', 'session', 'storage'],

  // Cloud / Storage / AI / Misc
  ['对象存储', '存储桶', 'bucket', 'blob', 'object', 's3', 'gcs', 'oss'],
  ['模型', '推理', 'model', 'llm', 'inference', 'ai'],
  ['提示词', 'prompt', 'prompts', 'template'],
  ['账单', '费用', '成本', '用量', 'billing', 'cost', 'usage', 'budget', 'spend'],
  ['插件', '扩展', 'plugin', 'extension', 'addon', 'mcp'],
  ['沙盒', '隔离', 'sandbox', 'isolate', 'jail'],
  ['回放', '重放', 'replay', 'rerun', 'retry'],
  ['取消', '中止', 'cancel', 'abort', 'terminate'],
  ['等待', '轮询', 'wait', 'poll', 'watch'],
  ['订阅', '监听', 'watch', 'subscribe', 'listen', 'stream'],
  ['地图', '位置', '地理', 'map', 'geo', 'location'],
  ['时间', '时区', '日期', 'time', 'date', 'timezone', 'timestamp'],
  ['图表', '绘图', '可视化', 'chart', 'graph', 'plot', 'diagram'],
  ['电子表格', '表格文件', 'spreadsheet', 'excel', 'csv', 'sheet'],
  ['计算', '公式', 'compute', 'calculate', 'math'],
  ['生成', '合成', 'generate', 'gen', 'produce'],
  ['连接', '绑定', '关联', 'link', 'bind', 'attach', 'connect'],
  ['解绑', '断开', '分离', 'detach', 'disconnect', 'unlink'],
  ['开启', '启用', '打开', 'enable', 'activate', 'on'],
  ['禁用', '停用', '关闭', 'disable', 'deactivate', 'off'],
  ['详情', '详细', 'detail', 'details', 'describe', 'show'],
  ['全部', '所有', 'all', 'global'],
  ['快速', '快捷', 'fast', 'quick'],
  ['健康', '存活', 'health', 'healthcheck', 'ping', 'liveness', 'readiness'],
  ['队列任务', '后台任务', 'worker', 'job', 'jobs', 'background'],
  ['重试', 'retry', 'rerun'],
  ['事件', 'event', 'events', 'audit_log'],
  ['标签页', 'tab', 'tabs', 'window'],
  ['资源', 'resource', 'resources'],
  ['终端', '命令行', 'shell', 'bash', 'cli', 'command', 'cmd'],
];

function buildSynonymMap(groups: readonly (readonly string[])[]): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, Set<string>>();

  for (const group of groups) {
    const normalizedGroup = group.map((term) => term.trim().toLowerCase()).filter((t) => t.length > 0);
    for (const term of normalizedGroup) {
      let bucket = map.get(term);
      if (!bucket) {
        bucket = new Set<string>();
        map.set(term, bucket);
      }
      for (const peer of normalizedGroup) {
        if (peer !== term) {
          bucket.add(peer);
        }
      }
    }
  }

  const frozen = new Map<string, readonly string[]>();
  for (const [term, peers] of map) {
    frozen.set(term, Object.freeze([...peers]));
  }
  return frozen;
}

const SYNONYM_MAP = buildSynonymMap(SYNONYM_GROUPS);

/**
 * Bidirectional bilingual synonym table exported as a plain readonly record
 * for inspection and deterministic serialization.
 */
export const BILINGUAL_SYNONYMS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(SYNONYM_MAP.entries()),
);

/** Total distinct dictionary entry count (guaranteed >= 150). */
export const SYNONYM_ENTRY_COUNT = SYNONYM_MAP.size;

/**
 * Look up direct bilingual synonyms for a single normalized term.
 */
export function getSynonymsForTerm(term: string): readonly string[] {
  const normalized = term.trim().toLowerCase();
  return SYNONYM_MAP.get(normalized) ?? [];
}

/**
 * Expand a token list with deterministic deduplicated bilingual synonyms.
 * Preserves input order and never includes terms already present in `tokens`.
 */
export function expandSynonyms(tokens: readonly string[]): string[] {
  const seenInput = new Set(tokens.map((t) => t.trim().toLowerCase()));
  const seenOut = new Set<string>();
  const out: string[] = [];

  for (const token of tokens) {
    const peers = getSynonymsForTerm(token);
    for (const peer of peers) {
      if (!seenInput.has(peer) && !seenOut.has(peer)) {
        seenOut.add(peer);
        out.push(peer);
      }
    }
  }

  return out;
}
