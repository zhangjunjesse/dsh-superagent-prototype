import { lstatSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

// Brain-owned read capabilities. Search execution stays with the installed tool.
export const organizationDirectoryName = 'jarvis_organization_directory';
export const recentReportsReadName = 'jarvis_recent_reports_read';
export const brainDirectToolNames = Object.freeze(['read', 'read_image', 'glob', 'grep', 'current_time', 'calculate', 'web_search', 'web_fetch', organizationDirectoryName, recentReportsReadName]);
const directNames = new Set(brainDirectToolNames);
export const isBrainDirectTool = name => directNames.has(name);

const generatedDirectories = ['node_modules', '.artifacts', '.next', 'dist', 'build', 'coverage', '.pnpm-store',
  '.cache', '.turbo', '.nuxt', '.output', '.yarn', '.venv', '__pycache__', 'target', 'out'];
const vcsDirectories = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'];

// Keep only literal prefixes of directories we could opt into. Joining brace
// branches this way handles slashes within alternatives without expanding a
// potentially exponential number of complete paths.
const directoryPrefixes = new Set(generatedDirectories.flatMap(name =>
  Array.from(name, (_, index) => name.slice(0, index + 1))));
function explicitDirectories(pattern) {
  const explicit = new Set(), braces = [];
  if (pattern.startsWith('!')) return explicit;
  let prefixes = new Set(['']), inClass = false;
  for (let i = 0; i <= pattern.length; i++) {
    const char = pattern[i] ?? '/';
    if (char === '\\') { i++; prefixes = new Set(); continue; }
    if (inClass) { if (char === ']') inClass = false; continue; }
    if (char === '[') { inClass = true; prefixes = new Set(); continue; }
    if (char === '/') {
      for (const name of prefixes) if (generatedDirectories.includes(name)) explicit.add(name);
      prefixes = new Set(['']);
    } else if (char === '{') {
      braces.push({ start: prefixes, alternatives: new Set() });
    } else if (braces.length && (char === ',' || char === '}')) {
      const group = braces.at(-1);
      for (const prefix of prefixes) group.alternatives.add(prefix);
      prefixes = char === ',' ? group.start : braces.pop().alternatives;
    } else {
      prefixes = new Set([...prefixes].map(prefix => prefix + char).filter(prefix => directoryPrefixes.has(prefix)));
    }
  }
  return explicit;
}

const changedDirectory = '搜索目录已变化，请重新查找。';
const notDirectory = '指定路径不是目录。';

function directoryIdentity(path) {
  const info = lstatSync(path, { bigint: true });
  if (info.isSymbolicLink() || realpathSync.native(path) !== path) throw new Error(changedDirectory);
  if (!info.isDirectory()) throw new Error(notDirectory);
  return [info.dev, info.ino];
}

function inside(root, path) {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

async function searchScope(workspace, cwd, args, signal) {
  signal.throwIfAborted();
  const path = args?.path === undefined ? '.' : args.path;
  if (typeof args?.pattern !== 'string' || !args.pattern.trim() || typeof path !== 'string' || !path.trim() || path === '-' ||
      path.split(/[\\/]/).includes('..')) throw new Error('请指定工作区内的搜索目录和文件名规则。');
  const base = await realpath(workspace), directory = await realpath(cwd);
  const requested = resolve(directory, path);
  if (!inside(base, directory) || !inside(base, requested)) throw new Error('只能在当前工作区内查找文件。');
  const root = await realpath(requested);
  signal.throwIfAborted();
  if (!inside(base, root)) throw new Error('只能在当前工作区内查找文件。');
  const parts = relative(base, root).split(sep);
  if ([...parts, ...relative(base, requested).split(sep)].some(part => vcsDirectories.includes(part.toLowerCase())))
    throw new Error('glob 不读取 .git 等版本管理目录中的文件。');
  const explicit = explicitDirectories(args.pattern);
  const directories = [...new Set([base, directory, root])].map(path => [path, ...directoryIdentity(path)]);
  return { root, directory, excluded: generatedDirectories.filter(name => !parts.includes(name) && !explicit.has(name)),
    verify() {
      for (const [path, device, inode] of directories) {
        let current;
        try { current = directoryIdentity(path); } catch { throw new Error(changedDirectory); }
        if (current[0] !== device || current[1] !== inode) throw new Error(changedDirectory);
      }
    } };
}

// DSH accepts one positive pattern. Use its installed search plugin with the
// same resolved caps and a call-local adapter for its managed search provider.
// Only add fixed negative globs, before the path separator. Never mutate a
// shared tool, provider, signal, environment or another session's command.
async function executeDailyGlob(agent, workspace, execution) {
  const { ctx } = agent, { signal, arguments: args } = execution;
  const visible = ctx.tools.get('glob', agent);
  const plugins = [...ctx.registry.values()].filter(plugin => plugin.name === 'tool-fs-search');
  const owners = plugins.flatMap(plugin => [...plugin.fibers].filter(fiber =>
    fiber.ctx.tools.get('glob') === visible && fiber.config.timeoutMs === visible?.timeoutMs));
  if (!visible || owners.length !== 1) throw new Error('无法确认文件搜索范围，请检查搜索工具是否可用。');
  const [owner] = owners, services = owner.ctx;
  const workingDirectory = await services.workingDirectory.ensure(agent, signal);
  const { root, directory: cwd, excluded, verify } = await searchScope(workspace, workingDirectory, args, signal);
  let glob, format;
  await owner.runtime.callback({
    tools: {
      register(tool) { if (tool.name === 'glob') glob = tool; },
      get(name, caller) { if (caller === agent && ctx.tools.get(name, caller) === visible) return glob; },
    },
    systemPrompt: { section() {}, getSectionOrder: key => services.systemPrompt.getSectionOrder(key) },
    // Keep the native full-list spill before adding the scope note. The original
    // post hook defers to a supplied content decision, so the list is saved once.
    on(event, listener) { if (event === 'tools/post-execute' && glob && !format) format = listener; },
    get: key => services.get(key),
    get logger() { return services.logger; },
    workingDirectory: { ensure: () => cwd },
    subprocess: { spawn(spec) {
      signal.throwIfAborted();
      const { argv } = spec, separator = argv.indexOf('--');
      if (spec.signal !== signal || spec.cwd !== cwd || argv[1] !== '--no-config' || argv[2] !== '--files' ||
          separator !== argv.length - 2 || argv.at(-1) !== root || ctx.tools.get('glob', agent) !== visible)
        throw new Error('文件搜索设置已变化，请重新查找。');
      const exclusions = [...vcsDirectories, ...excluded].flatMap(name => ['--glob=!**/' + name, '--glob=!**/' + name + '/**'])
        .filter(rule => !argv.includes(rule));
      const search = { ...spec, argv: [...argv.slice(0, separator), ...exclusions, ...argv.slice(separator)] };
      // DSH accepts path strings, not directory handles. Recheck both canonical
      // paths and directory identities after async setup, immediately before spawn.
      verify();
      return services.subprocess.spawn(search);
    } },
  }, owner.config);
  if (!glob || !format || glob.description !== visible.description || glob.timeoutMs !== visible.timeoutMs)
    throw new Error('文件搜索设置已变化，请重新查找。');
  let value;
  try {
    value = await glob.execute({ ...args, path: root }, execution);
  } finally {
    // Discard results (including native diagnostics) if the directory changed
    // while the provider was running, before formatting or saving any paths.
    signal.throwIfAborted();
    verify();
  }
  return { value, format, scope: '搜索目录 ' + JSON.stringify(value.root) + '。已排除 ' + [...vcsDirectories, ...excluded].join('、') + '。' };
}

export function bindDailyGlob(agent, workspace) {
  const bindings = [];
  // Keep the inherited definition visible to DSH's guards, timeout policy,
  // output validator, result caps and spill handler. Only adapt daily searches.
  const searches = new WeakMap();
  bindings.push(agent.ctx.on('tools/execute', async (execution, next) => {
    if (execution.name !== 'glob' || execution.agent !== agent) return next();
    try {
      const { value, scope, format } = await executeDailyGlob(agent, workspace, execution);
      searches.set(execution, { scope, format });
      return { isError: false, value };
    } catch (error) {
      if (!execution.signal.aborted) {
        let message;
        if (error?.code === 'ENOENT') message = '搜索目录不存在。';
        else if (error?.code === 'ENOTDIR' || error?.message === notDirectory) message = notDirectory;
        else if (error?.message === changedDirectory) message = changedDirectory;
        else if (error?.path !== undefined) message = '无法访问搜索目录，请检查路径和权限。';
        else throw error;
        return { isError: true, error: { message }, content: [{ type: 'text', text: message }] };
      }
      // The outer timeout policy distinguishes its deadline from caller cancellation
      // when the cooperative operation returns a settled failure.
      const message = '文件搜索已取消。';
      return { isError: true, error: { message, info: { name: 'AbortError', code: 'ABORTED' } },
        content: [{ type: 'text', text: message }] };
    }
  }));
  bindings.push(agent.ctx.on('tools/post-execute', async (execution, result, next) => {
    const search = searches.get(execution);
    if (!search || result.isError) return next();
    const decision = await search.format(execution, result, next);
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision;
    return { ...decision, content: [{ type: 'text', text: search.scope }, ...(decision.content ?? result.content)] };
  }));
  return bindings;
}

export const readCapabilityDefinitions = Object.freeze([
  { name: organizationDirectoryName, description: '查询集团已保存的组织层级、部门名称、大脑名称、职责与能力标签，以及当前能否作为集团 Router 的委派候选。查询分工时使用，停止的部门仍可负责相应工作。',
    parameters: { type: 'object', additionalProperties: false, properties: {} } },
  { name: recentReportsReadName, description: '快速查看本次对话和项目事项中已保存的近期部门汇报、任务进展和成果名称。只查记录，不会启动部门或安排新任务。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      query: { type: 'string', maxLength: 120, description: '按项目、事项、部门、任务编号、汇报内容或近期记录搜索。' },
      projectId: { type: 'string', maxLength: 80, description: '只查这个项目。' },
      matterId: { type: 'string', maxLength: 80, description: '只查这个事项。' },
      workRef: { type: 'string', maxLength: 80, description: '只查这个任务编号。' },
      organizationId: { type: 'string', maxLength: 80, description: '只查这个部门。' },
      limit: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: '最多返回几条，默认 5 条。' },
    } } },
  { name: 'current_time', description: '读取真实当前时间，可指定 IANA 时区；不修改系统时间。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      timeZone: { type: 'string', description: '可选 IANA 时区，例如 Asia/Shanghai、UTC、America/New_York。省略时使用组织时区。' },
    } } },
  { name: 'calculate', description: '确定性计算：arithmetic 算术表达式（数字、括号、+ - * / % ^）；convert 同维度单位换算；date_difference/date_add 带明确时区的日期差与固定时长加减。不执行代码。',
    parameters: { type: 'object', additionalProperties: false, required: ['operation'], properties: {
      operation: { type: 'string', enum: ['arithmetic', 'convert', 'date_difference', 'date_add'] },
      expression: { type: 'string', description: 'arithmetic 必填，最多 512 字符；% 为取余，^ 为幂。' },
      value: { type: 'number', description: 'convert 必填，待换算数值。' },
      from: { type: 'string', description: 'convert 必填。支持 mm/cm/m/km/in/ft/yd/mi，mg/g/kg/oz/lb，ml/l，ms/s/min/h/day/week，celsius/fahrenheit/kelvin。' },
      to: { type: 'string', description: 'convert 必填，目标单位须与 from 维度相同。' },
      start: { type: 'string', description: 'date_difference 必填：YYYY-MM-DD（UTC）或含 Z/±HH:mm 的 ISO 时间。' },
      end: { type: 'string', description: 'date_difference 必填，与 start 格式相同。' },
      date: { type: 'string', description: 'date_add 必填：YYYY-MM-DD（UTC）或含 Z/±HH:mm 的 ISO 时间。' },
      amount: { type: 'number', description: 'date_add 必填，要增加的固定时长；负数表示减去。' },
      unit: { type: 'string', enum: ['ms', 's', 'min', 'h', 'day', 'week'], description: '日期运算必填。day 固定为 24 小时，week 固定为 7 天，不按当地夏令时或日历月份调整。' },
    } } },
]);

const invalid = message => { throw new Error(message); };
function fields(args, allowed, required = []) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
    Reflect.ownKeys(args).some(key => typeof key !== 'string' || !allowed.includes(key)) ||
    required.some(key => !Object.hasOwn(args, key))) invalid('工具参数格式不正确');
}
function number(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e100) invalid('数值必须有限且绝对值不超过 1e100');
  return Object.is(value, -0) ? 0 : value;
}

function arithmetic(expression) {
  if (typeof expression !== 'string' || !expression.trim() || expression.length > 512) invalid('表达式需要 1–512 个字符');
  const tokens = []; let offset = 0;
  while (offset < expression.length) {
    if (/\s/.test(expression[offset])) { offset++; continue; }
    const numeric = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(expression.slice(offset));
    if (numeric) { tokens.push(number(Number(numeric[0]))); offset += numeric[0].length; }
    else if ('()+-*/%^'.includes(expression[offset])) tokens.push(expression[offset++]);
    else invalid('表达式只能包含数字、括号和 + - * / % ^ 运算符');
    if (tokens.length > 256) invalid('表达式最多包含 256 个数字和运算符');
  }
  let cursor = 0, depth = 0;
  const atom = () => {
    if (++depth > 32) invalid('表达式嵌套不能超过 32 层');
    try {
      if (tokens[cursor] === '+' || tokens[cursor] === '-') {
        const sign = tokens[cursor++]; const value = atom(); return sign === '-' ? number(-value) : value;
      }
      let value;
      if (tokens[cursor] === '(') {
        cursor++; value = sum();
        if (tokens[cursor++] !== ')') invalid('表达式括号不匹配');
      } else if (typeof tokens[cursor] === 'number') value = tokens[cursor++];
      else invalid('表达式缺少数字或括号');
      if (tokens[cursor] === '^') { cursor++; const exponent = atom(); if (Math.abs(exponent) > 1000) invalid('幂指数绝对值不能超过 1000'); value = number(value ** exponent); }
      return value;
    } finally { depth--; }
  };
  const product = () => {
    let value = atom();
    while (['*', '/', '%'].includes(tokens[cursor])) {
      const operator = tokens[cursor++], right = atom();
      if ((operator === '/' || operator === '%') && right === 0) invalid('不能除以零或对零取余');
      value = number(operator === '*' ? value * right : operator === '/' ? value / right : value % right);
    }
    return value;
  };
  const sum = () => {
    let value = product();
    while (tokens[cursor] === '+' || tokens[cursor] === '-') {
      const operator = tokens[cursor++], right = product(); value = number(operator === '+' ? value + right : value - right);
    }
    return value;
  };
  const result = sum();
  if (cursor !== tokens.length) invalid('表达式包含不完整或多余的内容');
  return { operation: 'arithmetic', expression, result };
}

const units = new Map(Object.entries({
  mm: ['length', .001], cm: ['length', .01], m: ['length', 1], km: ['length', 1000],
  in: ['length', .0254], ft: ['length', .3048], yd: ['length', .9144], mi: ['length', 1609.344],
  mg: ['mass', .000001], g: ['mass', .001], kg: ['mass', 1], oz: ['mass', .028349523125], lb: ['mass', .45359237],
  ml: ['volume', .001], l: ['volume', 1], ms: ['duration', .001], s: ['duration', 1],
  min: ['duration', 60], h: ['duration', 3600], day: ['duration', 86400], week: ['duration', 604800],
  celsius: ['temperature', 1, 273.15], fahrenheit: ['temperature', 5 / 9, 459.67], kelvin: ['temperature', 1, 0],
}));
const durations = new Map([['ms', 1], ['s', 1000], ['min', 60000], ['h', 3600000], ['day', 86400000], ['week', 604800000]]);
function unitName(value, table) {
  if (typeof value !== 'string' || value.length > 32 || !table.has(value)) invalid('不支持该单位');
  return value;
}
function convert(args) {
  fields(args, ['operation', 'value', 'from', 'to'], ['value', 'from', 'to']);
  const value = number(args.value), from = unitName(args.from, units), to = unitName(args.to, units);
  const [kind, scale, offset = 0] = units.get(from), [targetKind, targetScale, targetOffset = 0] = units.get(to);
  if (kind !== targetKind) invalid('只能在同一维度的单位之间换算');
  return { operation: 'convert', value, from, to, result: number((value + offset) * scale / targetScale - targetOffset) };
}

function instant(value) {
  if (typeof value !== 'string' || value.length > 40) invalid('日期格式不正确');
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  if (!match) invalid('日期须为 YYYY-MM-DD 或带明确时区的 ISO 时间');
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days ||
    Number(match[4] || 0) > 23 || Number(match[5] || 0) > 59 || Number(match[6] || 0) > 59 ||
    match[8] !== undefined && match[8] !== 'Z' && (Number(match[8].slice(1, 3)) > 23 || Number(match[8].slice(4)) > 59)) invalid('日期或时区偏移无效');
  const parsed = Date.parse(match[4] === undefined ? value + 'T00:00:00.000Z' : value);
  if (!Number.isFinite(parsed)) invalid('日期无效');
  return parsed;
}
function dateCalculation(args) {
  const difference = args.operation === 'date_difference';
  fields(args, difference ? ['operation', 'start', 'end', 'unit'] : ['operation', 'date', 'amount', 'unit'],
    difference ? ['start', 'end', 'unit'] : ['date', 'amount', 'unit']);
  const unit = unitName(args.unit, durations), scale = durations.get(unit);
  if (difference) return { operation: args.operation, start: args.start, end: args.end, unit, result: number((instant(args.end) - instant(args.start)) / scale) };
  const amount = number(args.amount), timestamp = instant(args.date) + amount * scale;
  if (!Number.isFinite(timestamp) || timestamp < -62135596800000 || timestamp > 253402300799999) invalid('计算结果日期须在 0001–9999 年之间');
  return { operation: args.operation, date: args.date, amount, unit, result: new Date(timestamp).toISOString() };
}

function currentTime(args, options) {
  fields(args, ['timeZone']);
  const timeZone = Object.hasOwn(args, 'timeZone') ? args.timeZone : options.timeZone ?? 'Asia/Shanghai';
  if (typeof timeZone !== 'string' || timeZone.length > 100 || !/^[A-Za-z][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9._+-]+)*$/.test(timeZone)) invalid('时区需要有效的 IANA 名称');
  let formatter;
  try { formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23', timeZoneName: 'longOffset' }); }
  catch { invalid('时区需要有效的 IANA 名称'); }
  const value = options.now === undefined ? new Date() : options.now();
  const date = value instanceof Date ? value : new Date(number(value));
  if (!Number.isFinite(date.getTime())) invalid('当前时间来源无效');
  const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
  return { utc: date.toISOString(), unixMilliseconds: date.getTime(), timeZone: formatter.resolvedOptions().timeZone,
    local: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}${parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.replace('GMT', '')}` };
}

// Caller-supplied clock makes verification repeatable; production always uses the real clock.
export function executeReadCapability(name, args, options = {}) {
  if (name === organizationDirectoryName) {
    fields(args, []);
    return options.readOrganizationDirectory();
  }
  if (name === recentReportsReadName) return options.readRecentReports(args);
  if (name === 'current_time') return currentTime(args, options);
  if (name !== 'calculate') invalid('未知的只读工具');
  fields(args, ['operation', 'expression', 'value', 'from', 'to', 'start', 'end', 'date', 'amount', 'unit'], ['operation']);
  if (args.operation === 'arithmetic') { fields(args, ['operation', 'expression'], ['expression']); return arithmetic(args.expression); }
  if (args.operation === 'convert') return convert(args);
  if (args.operation === 'date_difference' || args.operation === 'date_add') return dateCalculation(args);
  invalid('不支持该计算操作');
}
