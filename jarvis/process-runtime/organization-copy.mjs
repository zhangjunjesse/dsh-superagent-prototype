import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { normalizeProjectAssets } from '../projects-matters.mjs';
import { getDiskFreeBytes } from '../workspace-hub/platform-ops.mjs';
import { TeamProvisioner, readTeamProvisions as readProvisionJournal, teamRecoveryDescriptor } from './team-provisioner.mjs';
import {
  canonicalJson,
  computeCopySeedDigest,
  sanitizeCopiedSettings,
  validateCopySeedBody,
} from '../../lib/process-runtime.js';
import { SystemControlError, normalizeOrganizationName, organizationPathLabel } from './control.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validRepository = value => typeof value === 'string' && value.length <= 300
  && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)
  && value.split('/').every(part => part !== '.' && part !== '..');
const sha256 = data => createHash('sha256').update(data).digest('hex');

const MAX_SKILL_TEXT_BYTES = 262_144;
const MAX_ORGANIZATIONS = 60;

/** Read-only walk of `<workspace>/.dsh/skills` returning deterministic hashes and UTF-8 text previews for scan-only hits. */
export function scanWorkspaceSkills(workspaceDir) {
  return scanSkillsDirectory(join(workspaceDir, '.dsh', 'skills'));
}

/** Preview and staged-copy verification use identical path ordering and byte hashes. */
export function scanSkillsDirectory(skillsRoot) {
  if (!existsSync(skillsRoot)) return { exists: false, files: [], digest: sha256('') };
  const rootStat = lstatSync(skillsRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SystemControlError(400, '技能目录不能是符号链接或非目录文件');
  }
  const files = [];
  const walk = (dir, relPrefix) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const relPath = relPrefix ? posix.join(relPrefix, entry.name) : entry.name;
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new SystemControlError(400, `技能目录包含不支持的符号链接：${relPath}`);
      if (stat.isDirectory()) { walk(fullPath, relPath); continue; }
      if (!stat.isFile()) throw new SystemControlError(400, `技能目录包含不支持的文件类型：${relPath}`);
      const buffer = readFileSync(fullPath);
      const isText = buffer.length <= MAX_SKILL_TEXT_BYTES && !buffer.includes(0);
      files.push({ relPath, bytes: buffer.length, sha256: sha256(buffer), ...(isText ? { text: buffer.toString('utf8') } : {}) });
    }
  };
  walk(skillsRoot, '');
  const digest = sha256(canonicalJson(files.map(file => [file.relPath, file.sha256])));
  return { exists: true, files, digest };
}

/** Traverse `nodes` top-down (parent before child) starting at `sourceId`. */
export function collectSubtreeNodes(nodes, sourceId, includeDescendants = true) {
  const byId = new Map((nodes ?? []).map(node => [node.id, node]));
  const root = byId.get(sourceId);
  if (!root || root.kind === 'worker') return [];
  if (!includeDescendants) return [root];
  const childrenByParent = new Map();
  for (const node of nodes) {
    if (node.kind === 'worker' || !node.parent) continue;
    if (!childrenByParent.has(node.parent)) childrenByParent.set(node.parent, []);
    childrenByParent.get(node.parent).push(node);
  }
  for (const list of childrenByParent.values()) list.sort((a, b) => a.id.localeCompare(b.id));
  const ordered = [];
  const seen = new Set();
  const visit = node => {
    if (!node || seen.has(node.id)) return;
    seen.add(node.id);
    ordered.push(node);
    for (const child of childrenByParent.get(node.id) ?? []) visit(child);
  };
  visit(root);
  return ordered;
}

function validateCopyRequest(request, nodes) {
  if (!object(request)) throw new SystemControlError(400, '复制请求格式无效');
  const allowedKeys = new Set(['requestId', 'source', 'parent', 'includeDescendants', 'names', 'repositories', 'replacements', 'excludedHits']);
  for (const key of Object.keys(request)) {
    if (!allowedKeys.has(key)) throw new SystemControlError(400, `复制请求包含不支持的字段：${key}`);
  }
  if (typeof request.requestId !== 'string' || !request.requestId.trim() || request.requestId.length > 120 || /[\u0000-\u001f\u007f]/.test(request.requestId)) {
    throw new SystemControlError(400, '复制请求缺少有效的 requestId');
  }
  if (typeof request.source !== 'string') throw new SystemControlError(400, '请指定需要复制的源组织');
  const byId = new Map(nodes.map(node => [node.id, node]));
  const sourceNode = byId.get(request.source);
  if (!sourceNode || sourceNode.kind === 'worker') throw new SystemControlError(404, '未找到需要复制的源组织');
  if (sourceNode.kind === 'root' || sourceNode.id === 'root') throw new SystemControlError(400, '不能复制集团中枢');
  const parentId = request.parent === undefined ? sourceNode.parent : request.parent;
  const parentNode = typeof parentId === 'string' ? byId.get(parentId) : undefined;
  if (!parentNode || parentNode.kind === 'worker') throw new SystemControlError(400, '指定的目标上级组织无效');
  if (request.includeDescendants !== undefined && typeof request.includeDescendants !== 'boolean') {
    throw new SystemControlError(400, 'includeDescendants 必须是布尔值');
  }
  const includeDescendants = request.includeDescendants !== false;
  if (!object(request.names)) throw new SystemControlError(400, '请提供每个被复制组织的新名称');
  if (request.repositories !== undefined && !object(request.repositories)) throw new SystemControlError(400, '仓库映射格式无效');
  const repositories = request.repositories ?? {};
  for (const [from, to] of Object.entries(repositories)) {
    if (!from || typeof from !== 'string' || !validRepository(to)) {
      throw new SystemControlError(400, `仓库「${from}」的目标仓库格式无效，应为 owner/name`);
    }
  }
  if (request.replacements !== undefined && !Array.isArray(request.replacements)) {
    throw new SystemControlError(400, '文本替换列表格式无效');
  }
  const replacements = [];
  for (const row of request.replacements ?? []) {
    if (!object(row) || typeof row.from !== 'string' || typeof row.to !== 'string'
      || row.from.length < 1 || row.from.length > 500 || row.to.length > 500
      || row.from.includes('\0') || row.to.includes('\0')) {
      throw new SystemControlError(400, '文本替换规则无效，原文不能为空且长度不超过 500 字符');
    }
    replacements.push({ from: row.from, to: row.to });
  }
  if (request.excludedHits !== undefined && (!Array.isArray(request.excludedHits) || request.excludedHits.some(id => typeof id !== 'string'))) {
    throw new SystemControlError(400, 'excludedHits 格式无效');
  }
  return {
    requestId: request.requestId.trim(),
    source: sourceNode.id,
    parent: parentNode.id,
    includeDescendants,
    names: request.names,
    repositories,
    replacements,
    excludedHits: request.excludedHits ?? [],
  };
}

function buildReplacementRules(repositories, replacements) {
  const seen = new Set();
  const rules = [];
  const pushRule = (from, to) => {
    if (!from || from === to) return;
    const key = `${from}\0${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    rules.push({ from, to });
  };
  for (const [from, to] of Object.entries(repositories)) pushRule(from, to);
  for (const row of replacements) pushRule(row.from, row.to);
  return rules;
}

function findNextMatch(text, fromIndex, rules) {
  let best = null;
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index];
    const start = text.indexOf(rule.from, fromIndex);
    if (start < 0) continue;
    if (!best || start < best.start || (start === best.start && (rule.from.length > best.rule.from.length || (rule.from.length === best.rule.from.length && index < best.index)))) {
      best = { start, index, rule };
    }
  }
  return best;
}

function scanAndReplaceText({ sourceId, field, fieldLabel, text, rules, excludedSet, hits }) {
  if (!text || !rules.length) return text ?? '';
  let pos = 0, out = '';
  while (pos < text.length) {
    const match = findNextMatch(text, pos, rules);
    if (!match) { out += text.slice(pos); break; }
    out += text.slice(pos, match.start);
    const { start, rule } = match;
    const end = start + rule.from.length;
    const hitId = `${sourceId}:${field}:${start}:${sha256(rule.from).slice(0, 8)}`;
    const excluded = excludedSet.has(hitId);
    hits.push({
      id: hitId,
      sourceId,
      field,
      fieldLabel,
      offset: start,
      from: rule.from,
      to: rule.to,
      contextBefore: text.slice(Math.max(0, start - 30), start),
      contextAfter: text.slice(end, Math.min(text.length, end + 30)),
      included: !excluded,
    });
    out += excluded ? rule.from : rule.to;
    pos = end;
  }
  return out;
}

function scanUntouchedText({ sourceId, locationKind, location, text, rules, untouched }) {
  if (!text || !rules.length) return;
  const counts = new Map();
  let pos = 0;
  while (pos < text.length) {
    const match = findNextMatch(text, pos, rules);
    if (!match) break;
    const key = match.rule.from;
    const existing = counts.get(key);
    const end = match.start + key.length;
    if (existing) existing.count++;
    else counts.set(key, {
      sourceId,
      locationKind,
      location,
      from: key,
      count: 1,
      contextBefore: text.slice(Math.max(0, match.start - 25), match.start),
      contextAfter: text.slice(end, Math.min(text.length, end + 25)),
    });
    pos = end;
  }
  for (const item of counts.values()) untouched.push(item);
}

function formatSeedValidationError(orgName, error) {
  if (error?.code === 'promptPlaceholders') {
    return `组织「${orgName}」的提示词「${error.values?.part ?? ''}」在替换后缺少必需占位符 ${error.values?.placeholders ?? ''}`;
  }
  if (error?.code === 'promptTooLong') {
    return `组织「${orgName}」的提示词在替换后超过长度上限（${error.values?.limit ?? ''} 字符）`;
  }
  if (error?.code === 'promptPartEmpty') {
    return `组织「${orgName}」的提示词「${error.values?.part ?? ''}」替换后不能为空`;
  }
  return `组织「${orgName}」的复制配置校验失败：${error?.message || String(error)}`;
}

function validateCopyPlanNames(subtree, nodes, requestNames) {
  const nonWorkers = nodes.filter(node => node.kind !== 'worker');
  const existingByNorm = new Map(nonWorkers.map(node => [normalizeOrganizationName(node.name), node]));
  const plannedByNorm = new Map();
  const resolvedNames = new Map();

  for (const srcNode of subtree) {
    const rawName = requestNames[srcNode.id];
    if (typeof rawName !== 'string' || !rawName.trim() || rawName.includes('\0') || /[\u0000-\u001f\u007f]/.test(rawName)) {
      throw new SystemControlError(400, `请填写「${srcNode.name}」的新组织名称`);
    }
    const trimmed = rawName.trim();
    if (trimmed.length > 40) throw new SystemControlError(400, `组织名称「${trimmed}」不能超过 40 个字符`);
    const norm = normalizeOrganizationName(trimmed);
    const existingConflict = existingByNorm.get(norm);
    if (existingConflict) {
      throw new SystemControlError(409, `组织名称「${trimmed}」已被「${organizationPathLabel(nonWorkers, existingConflict.id)}」使用`);
    }
    const innerConflict = plannedByNorm.get(norm);
    if (innerConflict) {
      throw new SystemControlError(409, `新组织名称「${trimmed}」重复，请为「${innerConflict.name}」和「${srcNode.name}」指定不同名称`);
    }
    plannedByNorm.set(norm, srcNode);
    resolvedNames.set(srcNode.id, trimmed);
  }
  return { nonWorkers, resolvedNames };
}

function validateCopyPlanRepositories(subtree, sourceState, requestRepositories) {
  for (const srcNode of subtree) {
    const unitState = sourceState.units?.[srcNode.id];
    const sourceRepo = unitState?.copySource?.settings?.sources?.github?.config?.repository?.trim() || '';
    if (!sourceRepo) continue;
    const mapped = requestRepositories[sourceRepo];
    if (!mapped || !validRepository(mapped)) {
      throw new SystemControlError(400, `请为「${srcNode.name}」的源仓库「${sourceRepo}」指定有效的新仓库（owner/name）`);
    }
  }
}

/**
 * Pure planner shared by preview (`POST /api/system/copy-plan`) and atomic commit (`PUT /api/system` `{ copy }`).
 * Computes exact copied nodes, sanitized/validated seeds, replacement hits, untouched warnings, follow-ups, and digest.
 */
export function buildCopyPlan(rawRequest, sourceState) {
  const nodes = sourceState?.nodes ?? [];
  const request = validateCopyRequest(rawRequest, nodes);
  const subtree = collectSubtreeNodes(nodes, request.source, request.includeDescendants);
  if (!subtree.length) throw new SystemControlError(404, '未找到需要复制的源组织');

  const { nonWorkers, resolvedNames } = validateCopyPlanNames(subtree, nodes, request.names);
  validateCopyPlanRepositories(subtree, sourceState, request.repositories);

  const rules = buildReplacementRules(request.repositories, request.replacements);
  const excludedSet = new Set(request.excludedHits);
  const hits = [];
  const untouched = [];
  const warnings = [];
  const followUps = [];
  const units = [];
  const mappedRepoBySourceId = new Map();

  if (nonWorkers.length + subtree.length > MAX_ORGANIZATIONS) {
    warnings.push({
      kind: 'capacity-exceeded',
      current: nonWorkers.length,
      added: subtree.length,
      limit: MAX_ORGANIZATIONS,
      message: `复制后非 Worker 组织总数将达到 ${nonWorkers.length + subtree.length} 个，超过 ${MAX_ORGANIZATIONS} 个上限，无法提交保存`,
    });
  }

  for (const srcNode of subtree) {
    const unitState = sourceState.units?.[srcNode.id] ?? { copySource: null, parentRepository: null, skills: { exists: false, files: [], digest: sha256('') } };
    const newName = resolvedNames.get(srcNode.id);
    const brainName = scanAndReplaceText({ sourceId: srcNode.id, field: 'node.brainName', fieldLabel: '大脑名称', text: srcNode.brainName || '贾维斯', rules, excludedSet, hits }).trim();
    const description = scanAndReplaceText({ sourceId: srcNode.id, field: 'node.description', fieldLabel: '组织职责', text: srcNode.description ?? '', rules, excludedSet, hits }).trim();
    const capabilities = scanAndReplaceText({ sourceId: srcNode.id, field: 'node.capabilities', fieldLabel: '能力标签', text: srcNode.capabilities ?? '', rules, excludedSet, hits }).trim();

    if (!brainName || brainName.length > 200) throw new SystemControlError(400, `组织「${newName}」替换后的大脑名称无效`);
    if (description.length > 1600) throw new SystemControlError(400, `组织「${newName}」替换后的职责超过 1600 字符上限`);
    if (capabilities.length > 300) throw new SystemControlError(400, `组织「${newName}」替换后的能力标签超过 300 字符上限`);

    const defaultWorkspace = sourceState.defaultWorkspaces?.[srcNode.id];
    if (defaultWorkspace && srcNode.workspace && srcNode.workspace !== defaultWorkspace) {
      warnings.push({
        kind: 'custom-workspace',
        sourceId: srcNode.id,
        name: srcNode.name,
        workspace: srcNode.workspace,
        message: `源组织「${srcNode.name}」使用自定义工作目录（${srcNode.workspace}），复制后将改用系统默认目录`,
      });
    }

    for (const skillFile of unitState.skills?.files ?? []) {
      if (typeof skillFile.text === 'string') {
        scanUntouchedText({ sourceId: srcNode.id, locationKind: 'skill-file', location: skillFile.relPath, text: skillFile.text, rules, untouched });
      }
    }

    const parentRef = srcNode.id === request.source
      ? { kind: 'external', id: request.parent }
      : { kind: 'copied', sourceId: srcNode.parent };

    const copiedNode = {
      sourceId: srcNode.id,
      parentRef,
      kind: 'instance',
      name: newName,
      brainName,
      description,
      capabilities,
      concurrency: srcNode.concurrency,
      workerTools: [...(srcNode.workerTools ?? ['read', 'glob', 'grep'])],
      ...(srcNode.workerSkills?.length ? { workerSkills: [...srcNode.workerSkills] } : {}),
      model: structuredClone(srcNode.model),
      roleModels: structuredClone(srcNode.roleModels),
    };

    let seed = null;
    let seedOriginMeta = null;
    let mappedRepo = null;
    const copySource = unitState.copySource;

    if (copySource && Number.isSafeInteger(copySource.settingsRevision) && copySource.settingsRevision > 0) {
      if (copySource.settings?.paused === true) {
        warnings.push({
          kind: 'source-paused',
          sourceId: srcNode.id,
          name: srcNode.name,
          message: `源组织「${srcNode.name}」当前处于暂停状态，复制后的新组织将取消暂停`,
        });
      }
      if (copySource.settings?.sources?.feishu?.enabled === true) {
        warnings.push({
          kind: 'feishu-disabled',
          sourceId: srcNode.id,
          name: srcNode.name,
          message: `源组织「${srcNode.name}」已开启飞书来源，复制后将保持关闭以避免重复接单`,
        });
      }

      const sanitizedSettings = sanitizeCopiedSettings(copySource.settings);
      for (const rule of sanitizedSettings.policy.rules ?? []) {
        scanUntouchedText({ sourceId: srcNode.id, locationKind: 'policy-rule', location: `policy.rules.${rule.id}.name`, text: rule.name, rules, untouched });
        scanUntouchedText({ sourceId: srcNode.id, locationKind: 'policy-rule', location: `policy.rules.${rule.id}.instruction`, text: rule.instruction, rules, untouched });
      }

      sanitizedSettings.executor.prepare = scanAndReplaceText({
        sourceId: srcNode.id,
        field: 'settings.executor.prepare',
        fieldLabel: '执行环境准备命令',
        text: sanitizedSettings.executor.prepare ?? '',
        rules,
        excludedSet,
        hits,
      });

      const rawGithubRepo = sanitizedSettings.sources?.github?.config?.repository;
      if (typeof rawGithubRepo === 'string' && rawGithubRepo.trim()) {
        mappedRepo = request.repositories[rawGithubRepo.trim()];
        sanitizedSettings.sources.github.config.repository = mappedRepo;
        mappedRepoBySourceId.set(srcNode.id, mappedRepo);
      }

      const srcPrompts = copySource.prompts;
      const replacedPrompts = {
        communication: scanAndReplaceText({ sourceId: srcNode.id, field: 'prompts.communication', fieldLabel: '提示词 · 沟通说明', text: srcPrompts.communication ?? '', rules, excludedSet, hits }),
        scope: scanAndReplaceText({ sourceId: srcNode.id, field: 'prompts.scope', fieldLabel: '提示词 · 任务边界', text: srcPrompts.scope ?? '', rules, excludedSet, hits }),
        delivery: scanAndReplaceText({ sourceId: srcNode.id, field: 'prompts.delivery', fieldLabel: '提示词 · 交付要求', text: srcPrompts.delivery ?? '', rules, excludedSet, hits }),
        skills: Object.fromEntries(
          Object.entries(srcPrompts.skills ?? {}).map(([skillName, skillText]) => [
            skillName,
            scanAndReplaceText({ sourceId: srcNode.id, field: `prompts.skills.${skillName}`, fieldLabel: `提示词 · 技能 ${skillName}`, text: skillText, rules, excludedSet, hits }),
          ]),
        ),
        ...(srcPrompts.overrides && Object.keys(srcPrompts.overrides).length ? {
          overrides: Object.fromEntries(
            Object.entries(srcPrompts.overrides).map(([partKey, override]) => [
              partKey,
              {
                text: scanAndReplaceText({ sourceId: srcNode.id, field: `prompts.overrides.${partKey}`, fieldLabel: `提示词覆盖 · ${partKey}`, text: override.text, rules, excludedSet, hits }),
                ...(override.base !== undefined ? { base: override.base } : {}),
              },
            ]),
          ),
        } : {}),
      };

      const promptBaselines = {};
      for (const override of Object.values(replacedPrompts.overrides ?? {})) {
        if (override.base && typeof copySource.promptBaselines?.[override.base] === 'string') {
          promptBaselines[override.base] = copySource.promptBaselines[override.base];
        }
      }
      const machine = structuredClone(copySource.machine ?? {});
      try {
        seed = validateCopySeedBody({ settings: sanitizedSettings, prompts: replacedPrompts, promptBaselines, machine });
      } catch (error) {
        throw new SystemControlError(400, formatSeedValidationError(newName, error), { cause: error });
      }
      seedOriginMeta = {
        sourceId: srcNode.id,
        sourceName: srcNode.name,
        settingsRevision: copySource.settingsRevision,
        promptsRevision: copySource.promptsRevision ?? 0,
        machineRevision: copySource.machineRevision ?? 0,
      };
    }

    if (mappedRepo) {
      followUps.push({ kind: 'connect-github', sourceId: srcNode.id, name: newName, repository: mappedRepo });
      followUps.push({ kind: 'enable-github', sourceId: srcNode.id, name: newName, repository: mappedRepo });
    }

    if (unitState.parentRepository?.selected) {
      if (srcNode.id !== request.source) {
        const parentMappedRepo = mappedRepoBySourceId.get(srcNode.parent);
        if (parentMappedRepo) {
          followUps.push({
            kind: 'select-parent-repository',
            sourceId: srcNode.id,
            name: newName,
            parentRef: { kind: 'copied', sourceId: srcNode.parent },
            repository: parentMappedRepo,
          });
        } else {
          warnings.push({
            kind: 'parent-repository-unavailable',
            sourceId: srcNode.id,
            name: srcNode.name,
            message: `源组织「${srcNode.name}」绑定了上级仓库，但复制后的直属上级未配置 GitHub 仓库，将跳过绑定`,
          });
        }
      } else {
        const externalParent = sourceState.externalParentGithub;
        if (externalParent?.enabled && externalParent.repository && externalParent.hasCli) {
          followUps.push({
            kind: 'select-parent-repository',
            sourceId: srcNode.id,
            name: newName,
            parentRef: { kind: 'external', id: request.parent },
            repository: externalParent.repository,
          });
        } else {
          warnings.push({
            kind: 'external-parent-repository-unavailable',
            sourceId: srcNode.id,
            name: srcNode.name,
            parentId: request.parent,
            message: `源组织「${srcNode.name}」绑定了上级仓库，但目标上级未开启并连接 GitHub 仓库，复制后将不自动选择上级仓库`,
          });
        }
      }
    }

    units.push({
      sourceId: srcNode.id,
      parentRef,
      node: copiedNode,
      seed,
      seedDigest: seed ? computeCopySeedDigest(seed) : null,
      seedOriginMeta,
      skillsDigest: unitState.skills?.digest ?? sha256(''),
      skillFileCount: unitState.skills?.files?.length ?? 0,
      skillBytes: unitState.skills?.files?.reduce((sum, f) => sum + (f.bytes ?? 0), 0) ?? 0,
    });
  }

  const digest = sha256(canonicalJson({
    source: request.source,
    parent: request.parent,
    includeDescendants: request.includeDescendants,
    names: Object.fromEntries(units.map(unit => [unit.sourceId, unit.node.name])),
    repositories: request.repositories,
    replacements: request.replacements,
    excludedHits: [...excludedSet].sort(),
    sourceNodes: subtree.map(node => ({
      id: node.id, parent: node.parent, name: node.name, brainName: node.brainName,
      description: node.description, capabilities: node.capabilities, concurrency: node.concurrency,
      workerTools: node.workerTools, workerSkills: node.workerSkills, model: node.model,
      roleModels: node.roleModels, workspace: node.workspace,
    })),
    externalParentGithub: sourceState.externalParentGithub ?? null,
    units,
    followUps,
  }));

  return {
    digest,
    units,
    hits,
    untouched,
    warnings,
    followUps,
  };
}

// Keep repository identity tied to the reviewed mapping, not to the original
// department's account or an unreviewed extra mapping in the request.
function teamAssets(project, plan) {
  const assets = normalizeProjectAssets(project.assets ?? { sources: [] });
  const sources = [...assets.sources];
  const aliases = new Set(sources.map(s => s.alias.toLowerCase()));
  for (const { kind, repository } of plan.followUps) {
    if (kind !== 'connect-github') continue;
    const remoteUrl = 'https://github.com/' + repository;
    if (sources.some(s => s.kind === 'git' &&
      s.remoteUrl?.replace(/\.git\/?$/i, '').replace(/\/$/, '').toLowerCase() === remoteUrl.toLowerCase())) continue;
    let alias = 'main';
    for (let n = 2; aliases.has(alias); n++) alias = 'repo-' + n;
    aliases.add(alias);
    sources.push({ alias, kind: 'git', remoteUrl, writePolicy: 'worktree', required: true });
  }
  return normalizeProjectAssets({ ...assets, sources });
}

function savedTeam(control, requestId, plan) {
  const created = control.nodes.filter(node => node.origin?.requestId === requestId);
  if (!created.length) return null;
  const ids = new Map(created.map(n => [n.origin.sourceId, n.id]));
  const units = plan.units.map(({ sourceId, name, parentRef }) => {
    const node = created.find(n => n.id === ids.get(sourceId));
    const parent = parentRef.kind === 'external' ? parentRef.id : ids.get(parentRef.sourceId);
    if (!node || node.name !== name || node.parent !== parent || created.length !== plan.units.length) {
      throw new SystemControlError(409, '新团队的部门或上级已经变化，请先核对组织信息。');
    }
    return { sourceId, newId: node.id, name };
  });
  const followUps = plan.followUps.map(({ sourceId, parentRef, ...item }) => ({
    ...item, instanceId: ids.get(sourceId),
    ...(parentRef && { parentId: parentRef.kind === 'external' ? parentRef.id : ids.get(parentRef.sourceId) }),
  }));
  return { units, followUps, digest: sha256(canonicalJson(created)) };
}

// The step journal remains the single durable state, including compensation
// and interrupted owners. Polling never reruns steps or needs the copy inputs.
function publicProgress(progress) {
  if (!progress.projectId) return progress;
  const status = progress.state === 'complete' ? 'ready'
    : ['running', 'rolling-back'].includes(progress.state) ? 'warming_up' : 'failed';
  return { ...progress, provisionId: progress.requestId, status };
}

export function readTeamProvisions(rootDir) {
  return readProvisionJournal(rootDir).map(publicProgress);
}

/**
 * Called at the copy branch of SystemControl.save. saveCopy remains the single
 * authority for staging all directories, seed validation and publishing a tree
 * in one CAS. A failure on the fourth of six staged departments therefore never
 * publishes the first three. An interrupted caller retries the same request.
 */
export async function provisionOrganizationCopy(control, input, {
  signal, runtime = control.manager.workspaceRuntime, requireOwner, onProgress,
  action = 'provision', rollbackOnFailure = true, awaitWarmup = false,
} = {}) {
  control.assertExecutionAllowed();
  await control.initialization;
  const undoOnly = object(input) && Object.keys(input).length === 1 && typeof input.rollbackTeam === 'string';
  if (!undoOnly && (!object(input) || Object.keys(input).some(k => !['revision', 'copy', 'teamProject'].includes(k)) ||
      !object(input.copy) || !/^[a-f0-9]{64}$/.test(input.copy.planDigest) || typeof input.copy.requestId !== 'string' ||
      !input.copy.requestId.trim() || input.copy.requestId.length > 120 || /[\u0000-\u001f\u007f]/.test(input.copy.requestId))) {
    throw new SystemControlError(400, '缺少团队创建信息，请重新预览。');
  }
  async function owner() {
    if (typeof requireOwner !== 'function' || await requireOwner('请从当前工作区的浏览器页面管理团队。') === false) {
      throw new SystemControlError(403, '请从当前工作区的浏览器页面管理团队。');
    }
  }
  if (undoOnly) await owner();
  const recovery = undoOnly && teamRecoveryDescriptor(control.rootDir, input.rollbackTeam);
  const intent = recovery || structuredClone(input);
  const { revision, copy, teamProject: project } = intent;
  const { planDigest, ...request } = copy ?? {};
  const requestId = recovery ? recovery.requestId : request.requestId.trim();
  const projectState = () => runtime.store.setting('projects-matters');
  async function authorize() {
    if (project !== undefined || undoOnly) await owner();
    control.assertExecutionAllowed();
    if (control.closing || runtime?.closing) throw new SystemControlError(503, '服务正在停止，请重新打开页面后核对进度。');
    if (project !== undefined) {
      if (!runtime) throw new SystemControlError(503, '项目服务未就绪，请稍后再试。');
      runtime.assertWriteAllowed();
      if (runtime.isDraining?.() || runtime.workspaceUpdatePending?.()) {
        throw new SystemControlError(409, '系统正在准备升级，请稍后再管理团队。');
      }
    }
  }
  if (!undoOnly && project !== undefined && (!object(project) || project.action !== 'create' ||
      typeof project.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(project.id) || project.mode !== 'sj' ||
      typeof project.name !== 'string' || !project.name.trim() || project.name.trim().length > 32 ||
      !Number.isSafeInteger(project.revision) || project.defaultOrgId != null)) {
    throw new SystemControlError(400, '请核对新项目的名称和跟进方式，新团队将成为默认负责部门。');
  }
  await authorize();
  const started = project && Promise.withResolvers();
  let latest;
  const requireUnchangedProjectList = () => {
    const { revision: current, value } = projectState();
    if (current !== project.revision || value.projects.some(p => p.id === project.id) ||
        value.trash.some(row => row.project?.id === project.id)) {
      throw new SystemControlError(409, '项目记录已更新，请刷新项目列表后再试。');
    }
  };
  const verifyTree = (team, { plan }) => {
    if (savedTeam(control, requestId, plan)?.digest !== team.digest) {
      throw new SystemControlError(409, '新团队的设置已变化，请核实后再继续。');
    }
  };
  const steps = [{
    key: 'plan', label: '正在核对部门、仓库和可用空间', repeatable: true,
    async run() {
      control.assertRevision(revision);
      if (control.nodes?.some(n => n.origin?.requestId === requestId)) {
        throw new SystemControlError(409, '该复制请求已提交，请勿重复提交。');
      }
      const plan = await control.copyPlan(request, { signal });
      if (plan.digest !== planDigest) throw new SystemControlError(409, '源组织已修改，请重新预览。');
      const capacity = plan.warnings.find(w => w.kind === 'capacity-exceeded');
      if (capacity) throw new SystemControlError(409, capacity.message);
      const bytes = plan.units.reduce((size, unit) => size + unit.skillBytes + Buffer.byteLength(canonicalJson(unit.seed)), 0);
      if (getDiskFreeBytes(control.rootDir) < bytes + 1024 * 1024) {
        throw new SystemControlError(507, '剩余空间不足，请清理磁盘后再试。');
      }
      if (project) { requireUnchangedProjectList(); teamAssets(project, plan); }
      return {
        revision, ...(project && { projectRevision: project.revision, projectName: project.name }),
        units: plan.units.map(({ sourceId, parentRef, node }) => ({ sourceId, parentRef, name: node.name })),
        followUps: plan.followUps,
      };
    },
  }];
  if (project) steps.push({
    key: 'warmup', label: '正在准备仓库并检查项目目录', repeatable: true,
    async run({ plan }) {
      await authorize();
      requireUnchangedProjectList();
      const assets = teamAssets(project, plan);
      // TeamProvisioner has committed the running step and still owns the
      // request lock. Let HTTP finish even if preflight starts with sync I/O.
      started.resolve({ provisionId: requestId, status: latest.status,
        saved: { requestId, projectId: project.id, teamProvision: latest } });
      await new Promise(resolve => setImmediate(resolve));
      await authorize();
      signal?.throwIfAborted();
      requireUnchangedProjectList();
      const hub = runtime.openWorkspaceHub();
      // Warm the same profile-qualified bare repositories used by task
      // preflight. They are shared caches, never deleted by compensation.
      const check = await hub.preflight([{ projectKey: project.id, ...assets }], { timeoutMs: 120_000 });
      if (!check.ok || check.sources.some(s => s.error || (s.kind === 'git' && s.remoteUrl && !s.headSha))) {
        throw new SystemControlError(409, '项目目录或仓库还不能使用，请检查剩余空间、仓库地址和访问权限。');
      }
      return { sources: check.sources.length, offline: check.sources.filter(s => s.offlineFallback).length };
    },
  });
  steps.push({
    key: 'team', label: '正在创建部门，复制设置和技能',
    async run({ plan }) {
      await authorize();
      if (project) requireUnchangedProjectList();
      await control.saveCopy({ revision, copy }, { signal });
      const team = savedTeam(control, requestId, plan);
      if (!team) throw new SystemControlError(503, '还无法确认新部门是否已保存，请刷新后核实。');
      return team;
    },
    recover: ({ plan }) => savedTeam(control, requestId, plan),
    verify: verifyTree,
    async compensate(team, { plan }) {
      await authorize();
      if (!savedTeam(control, requestId, plan)) {
        await control.syncSavedRepoRegistry();
        return;
      }
      verifyTree(team, { plan });
      const ids = new Set(team.units.map(u => u.newId));
      if (control.revision !== revision + 1 || team.units.some(({ newId }) =>
        control.manager.instances.get(newId)?.phase !== 'stopped' || control.hasInFlightWork(newId)) ||
        runtime?.store?.setting('projects-matters')?.value?.projects.some(p => ids.has(p.defaultOrgId))) {
        throw new SystemControlError(409, '新部门已在使用或组织设置已变化，请核对后再撤回。');
      }
      // Respect the normal removal path, including retired identities and
      // retained state for recovery. Never remove a workspace recursively.
      await control.save({ revision: control.revision, nodes: control.nodes.filter(n => !ids.has(n.id)) });
    },
  });
  if (project) {
    const inspectProject = ({ team }) => {
      const { value, revision: current } = projectState();
      const found = value.projects.find(p => p.id === project.id);
      if (!found) return null;
      if (found.defaultOrgId !== team.units[0].newId || current !== project.revision + 1) {
        throw new SystemControlError(409, '项目已被修改，请核对项目和负责部门后再继续。');
      }
      return { id: found.id, digest: sha256(canonicalJson(found)) };
    };
    steps.push({
      key: 'project', label: '正在保存项目并关联负责部门',
      async run(results) {
        await authorize();
        verifyTree(results.team, results);
        requireUnchangedProjectList();
        const assets = teamAssets(project, results.plan);
        await runtime.saveProject({ ...project, defaultOrgId: results.team.units[0].newId,
          ...(project.assets || assets.sources.length ? { assets } : {}) });
        const saved = inspectProject(results);
        if (!saved) throw new SystemControlError(503, '还无法确认项目是否已保存，请刷新后核实。');
        return saved;
      },
      recover: inspectProject,
      verify(saved, results) {
        if (inspectProject(results)?.digest !== saved.digest) {
          throw new SystemControlError(409, '项目内容已经变化，请先核对。');
        }
      },
      async compensate(saved, results) {
        await authorize();
        const current = inspectProject(results);
        if (!current) return;
        const { value, revision: currentRevision } = projectState();
        if (current.digest !== saved.digest || value.matters.some(m => m.projectId === saved.id)) {
          throw new SystemControlError(409, '项目已修改或接到了新事项，请核对后再撤回。');
        }
        await runtime.saveProject({ action: 'delete', id: saved.id, revision: currentRevision, reason: '撤回团队创建' });
      },
    });
  }
  // Re-run projection sync even after recovery from a lost save response.
  steps.push({
    key: 'verify', label: '正在核对部门和仓库设置', repeatable: true,
    async run(results) {
      await authorize();
      verifyTree(results.team, results);
      if (project) {
        const saved = projectState().value.projects.find(p => p.id === project.id);
        if (!saved || sha256(canonicalJson(saved)) !== results.project.digest) {
          throw new SystemControlError(409, '项目内容已变化，请核对后再继续。');
        }
        if (saved.assets) runtime.syncProjectAssets(project.id, saved.assets);
      }
      await control.syncSavedRepoRegistry();
    },
  });
  const fingerprint = recovery ? recovery.fingerprint : sha256(canonicalJson(intent));
  const provisioner = new TeamProvisioner({
    rootDir: control.rootDir, requestId, projectId: project?.id,
    fingerprint, steps, onProgress(progress) {
      latest = publicProgress(progress);
      onProgress?.({ ...latest });
    },
  });
  if (undoOnly) return provisioner.rollback({ incompleteOnly: true });
  if (action === 'rollback') return provisioner.rollback();
  if (!['provision', 'resume'].includes(action)) throw new SystemControlError(400, '请选择创建、继续或撤回。');
  async function finish() {
    const { progress, results } = await provisioner[action === 'resume' ? 'resume' : 'provisionTeam']({ signal, rollbackOnFailure });
    verifyTree(results.team, results);
    if (project && !projectState().value.projects.some(p => p.id === project.id && p.defaultOrgId === results.team.units[0].newId)) {
      throw new SystemControlError(409, '项目或负责部门已变化，请刷新后核对。');
    }
    const { units, followUps } = results.team;
    return {
      ...await control.get({ view: 'topology' }), view: 'configuration',
      ...(project && { provisionId: requestId, status: 'ready' }),
      saved: { effect: 'added-stopped', requestId, units, followUps, teamProvision: publicProgress(progress),
        ...(project && { projectId: project.id, warmup: results.warmup }) },
    };
  }
  if (!project) return finish();
  // Concurrent retries can join exactly the same authorized preview. The
  // durable request lock and fingerprint still arbitrate after a restart.
  const pending = control.pendingTeamProvisions ??= new Map();
  let job = pending.get(requestId);
  if (job && job.fingerprint !== fingerprint) {
    throw new SystemControlError(409, '这次创建的内容已变化。请核对原来的进度，再重新预览。');
  }
  if (!job) {
    job = { fingerprint, started: started.promise, finished: finish().finally(() => pending.delete(requestId)) };
    pending.set(requestId, job);
  }
  // Keep the rejection handler attached even after the early response. The
  // journal records failed steps and completes compensation before rejection.
  return awaitWarmup === true ? job.finished : Promise.race([job.started, job.finished]);
}
