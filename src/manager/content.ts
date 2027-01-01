import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { atomic, check, config, ensure, home, json, read, root, save } from './base.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
function safe(path: string) {
  const rel = relative(home, path);
  check(rel !== '..' && !rel.startsWith('../') && !rel.includes('\0'), '路径不在用户目录');
  let p = home;
  for (const part of rel.split('/')) {
    p = join(p, part);
    check(!lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink(), '不跟随软链接');
  }
  return path;
}
const restricted =
  /(^|\/)(\.gemini|\.codex\/config\.toml|\.claude\/settings(?:\.local)?\.json|\.ssh|\.gnupg|\.aws|\.kube|\.env(?:\..*)?|\.netrc|\.npmrc|\.cocell|\.docker|\.git|\.local\/share\/cocell|\.config\/cocell|auth\.json|\.credentials\.json|\.claude\.json|\.bash_history|\.zsh_history|[^/]+\.(?:pem|key|p12))($|\/)/i;
export function fileOp(x: any) {
  check(config().files, '设备未启用文件管理');
  check(
    typeof x.path === 'string' &&
      !x.path.startsWith('/') &&
      !x.path.split('/').includes('..') &&
      !restricted.test(x.path),
    '不能访问该路径',
  );
  const p = safe(resolve(home, x.path));
  check(!restricted.test(relative(home, p)), '禁止访问凭据路径');
  if (x.op === 'files') {
    const names = readdirSync(p, { withFileTypes: true }).filter(
      (e) => (e.isFile() || e.isDirectory()) && !restricted.test(relative(home, join(p, e.name))),
    );
    names.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const start = Number(x.offset ?? 0);
    check(Number.isSafeInteger(start) && start >= 0, '分页无效');
    return {
      total: names.length,
      entries: names.slice(start, start + 200).map((e) => ({ name: e.name, dir: e.isDirectory() })),
    };
  }
  if (existsSync(p)) {
    const st = statSync(p);
    check(st.isFile() && st.size <= 1024 * 1024, '仅支持 1 MB 以内的普通文件');
  }
  const bytes = existsSync(p) ? readFileSync(p) : null;
  const revision = bytes ? hash(bytes) : null;
  if (x.op === 'read') {
    check(bytes, '文件已不存在');
    return { data: bytes.toString('base64'), revision };
  }
  check(x.revision === revision, '文件已变化或已存在，请重新读取');
  check(typeof x.data === 'string', '缺少文件内容');
  const data = Buffer.from(x.data, 'base64');
  check(data.length <= 1024 * 1024, '文件超过 1 MB');
  const mode = bytes ? statSync(p).mode & 0o777 : 0o600;
  atomic(p, data, mode);
  return { revision: hash(data) };
}
function settings(c: string) {
  check(c === 'codex' || c === 'claude' || c === 'gemini', 'Agent 无效');
  if (c === 'gemini') {
    check(!process.env.GEMINI_CLI_HOME || resolve(process.env.GEMINI_CLI_HOME) === home,
      '请在设备端管理自定义 GEMINI_CLI_HOME');
  }
  const codex = c === 'codex';
  const path = safe(join(home, '.' + c, codex ? 'config.toml' : 'settings.json'));
  const mcp = c === 'claude' ? safe(join(home, '.claude.json')) : path;
  const doc: any = codex ? parse(read(path)) : json(path);
  const other = mcp === path ? doc : json(mcp);
  const servers = codex ? (doc.mcp_servers ??= {}) : (other.mcpServers ??= {});
  return { path, doc, mcp, servers, other, codex, revision: hash(read(path) + '\0' + read(mcp)) };
}
const nameOk = (name: string) =>
  typeof name === 'string' &&
  /^[a-zA-Z0-9][\w.-]{0,95}$/.test(name) &&
  !Object.hasOwn(Object.prototype, name);
function simpleUrl(value: string) {
  const url = new URL(value);
  check(
    ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash,
    '服务地址不能携带凭据、参数或片段',
  );
  return value;
}
function endpoint(value: unknown) {
  if (typeof value !== 'string' || !value) return '';
  try {
    return simpleUrl(value);
  } catch {
    return '';
  }
}
function publicServer(s: any, gemini: boolean) {
  if (!s || typeof s !== 'object') return null;
  const key = gemini ? 'httpUrl' : 'url';
  if (Object.keys(s).some((k) => ![key, 'type', 'command', 'args', 'enabled'].includes(k))) return null;
  if (s[key] && endpoint(s[key]) && !s.command && (!s.type || s.type === 'http')) return { url: s[key] };
  if (typeof s.command !== 'string' || !/^[\w./-]+$/.test(s.command)) return null;
  // Never export command arguments: even unlabelled positional values may be credentials.
  if (s.args != null && (!Array.isArray(s.args) || s.args.length)) return null;
  return { command: s.command };
}
function writeSettings(file: string, obj: any, codex: boolean) {
  const text = codex ? stringify(obj) : JSON.stringify(obj, null, 2) + '\n';
  if (codex) parse(text);
  else JSON.parse(text);
  if (existsSync(file)) atomic(join(root, 'backup', hash(file)), read(file));
  atomic(file, text);
}
export function content(x: any) {
  const { doc, path, codex, other, mcp, servers, revision } = settings(x.component);
  const gemini = x.component === 'gemini';
  const skills = safe(join(home, '.' + x.component, 'skills'));
  const model = gemini ? doc.model?.name : doc.model;
  const provider = doc.model_provider;
  const url = gemini ? undefined : codex
    ? (doc.model_providers?.[provider]?.base_url ?? doc.openai_base_url)
    : doc.env?.ANTHROPIC_BASE_URL;
  if (x.op === 'catalog') {
    const names = existsSync(skills)
      ? readdirSync(skills, { withFileTypes: true })
          .filter(
            (d) =>
              d.isDirectory() &&
              nameOk(d.name) &&
              lstatSync(join(skills, d.name, 'SKILL.md'), { throwIfNoEntry: false })?.isFile(),
          )
          .map((d) => d.name)
      : [];
    return {
      revision,
      model: typeof model === 'string' ? model : '',
      url: endpoint(url),
      provider: codex ? provider : undefined,
      skills: names.map((name) => ({
        name,
        digest: hash(read(join(skills, name, 'SKILL.md'))).slice(0, 12),
      })),
      servers: Object.keys(servers)
        .filter(nameOk)
        .map((name) => ({
          name,
          portable: !!publicServer(servers[name], gemini),
          type: servers[name]?.httpUrl || servers[name]?.url ? 'HTTP' : 'stdio',
          enabled: servers[name]?.enabled !== false,
        })),
    };
  }
  if (x.op === 'settings') {
    check(x.revision === revision, '配置已变化，请刷新');
    check(typeof x.model === 'string' && /^[\w./:-]{0,160}$/.test(x.model), '模型名无效');
    if (gemini) {
      check(x.url === undefined, '请在设备端设置 Gemini 服务地址');
      check(doc.model === undefined || (doc.model && typeof doc.model === 'object' && !Array.isArray(doc.model)),
        '无法识别 Gemini 模型配置');
      if (x.model) (doc.model ??= {}).name = x.model;
      else if (doc.model) delete doc.model.name;
    } else if (x.model) doc.model = x.model;
    else delete doc.model;
    if (x.url !== undefined) {
      if (x.url) simpleUrl(x.url);
      if (codex) {
        if (provider && doc.model_providers?.[provider]) {
          if (x.url) doc.model_providers[provider].base_url = x.url;
          else delete doc.model_providers[provider].base_url;
        } else if (x.url) doc.openai_base_url = x.url;
        else delete doc.openai_base_url;
      } else {
        doc.env ??= {};
        if (x.url) doc.env.ANTHROPIC_BASE_URL = x.url;
        else delete doc.env.ANTHROPIC_BASE_URL;
      }
    }
    writeSettings(path, doc, codex);
    return {};
  }
  check(nameOk(x.name), '名称无效');
  if (x.kind === 'skill') {
    const folder = safe(join(skills, x.name));
    const file = safe(join(folder, 'SKILL.md'));
    const current = existsSync(file) ? hash(read(file)).slice(0, 12) : null;
    if (x.op === 'export') {
      check(current && statSync(file).size <= 256 * 1024, 'Skill 不存在或超过 256 KB');
      check(readdirSync(folder).length === 1, '此 Skill 含依赖文件，请从原始来源安装');
      return { text: read(file) };
    }
    check(current === (x.expected ?? null), '目标 Skill 已存在或版本已变化，请刷新');
    if (x.op === 'delete') {
      check(current, '未找到 Skill');
      ensure(join(root, 'backup'));
      renameSync(folder, join(root, 'backup', x.name + '-' + randomUUID()));
    } else {
      check(
        typeof x.text === 'string' && x.text.length > 0 && Buffer.byteLength(x.text) <= 256 * 1024,
        'Skill 内容无效',
      );
      if (current) atomic(join(root, 'backup', hash(file)), read(file));
      atomic(file, x.text);
    }
    return {};
  }
  check(x.kind === 'mcp', '配置类型无效');
  if (x.op === 'export') {
    const server = publicServer(servers[x.name], gemini);
    check(server && servers[x.name].enabled !== false, '含参数、凭据或扩展配置，禁止自动同步');
    return { server };
  }
  check(x.revision === revision, '配置已变化，请刷新');
  if (x.op === 'delete') delete servers[x.name];
  else {
    const s = x.server;
    check(!Object.hasOwn(servers, x.name) || x.replace === true, '同名 MCP 已存在');
    if (s?.url) servers[x.name] = gemini ? { httpUrl: simpleUrl(s.url) }
      : { url: simpleUrl(s.url), ...(!codex && { type: 'http' }) };
    else {
      check(
        typeof s?.command === 'string' &&
          /^[\w./-]+$/.test(s.command) &&
          Array.isArray(s.args ?? []) &&
          (s.args ?? []).every((v: any) => typeof v === 'string' && v.length <= 1024),
        '启动配置无效',
      );
      servers[x.name] = { command: s.command, args: s.args ?? [] };
    }
  }
  writeSettings(mcp, other, codex);
  return {};
}
