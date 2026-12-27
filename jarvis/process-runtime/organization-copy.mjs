import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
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
      files.push({ relPath, sha256: sha256(buffer), ...(isText ? { text: buffer.toString('utf8') } : {}) });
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
