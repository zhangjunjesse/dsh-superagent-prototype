#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { redactTokens } from '../jarvis/dsh/macos-control.mjs';
import { stageRelease } from '../jarvis/dsh/self-update-stage.mjs';

const usage = `用法  node scripts/self-update-stage.mjs --home <工作区目录> [选项]
  --source <路径>           指定源代码目录，默认为当前目录
  --title <标题>            设置版本标题
  --summary <说明>          说明这次改动
  --allow-dirty             包含尚未提交的改动
  --allow-updater-self-edit 允许已独立检查的更新程序改动
  --allow-updater-bootstrap 当前运行版本的升级程序无法切换到新版时，仍然准备，改用本仓库的升级程序切换
  --skip-chrome             跳过 Chrome 检查和截图
  --json                    输出 JSON`;

try {
  const { values } = parseArgs({ options: {
    home: { type: 'string' }, source: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' },
    'allow-dirty': { type: 'boolean' }, 'allow-updater-self-edit': { type: 'boolean' }, 'skip-chrome': { type: 'boolean' },
    'allow-updater-bootstrap': { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) console.log(usage);
  else {
    if (!values.home) throw new Error('请用 --home 指定要更新的工作区目录。\n' + usage);
    const release = await stageRelease({
      homePath: values.home, sourceDir: values.source, title: values.title, summary: values.summary,
      allowDirty: values['allow-dirty'], allowUpdaterSelfEdit: values['allow-updater-self-edit'], skipChrome: values['skip-chrome'],
      allowUpdaterBootstrap: values['allow-updater-bootstrap'],
    });
    if (values.json) console.log(JSON.stringify(release, null, 2));
    else {
      console.log(`已准备好更新「${release.title}」，尚未切换运行版本。\n版本编号  ${release.releaseId}\n提交  ${release.commit}\n改动文件  ${release.changedFiles.length} 个\n快照目录  ${release.snapshotPath}`);
      console.log(release.dependencyMode === 'shared' ? '已复用相同版本的依赖。' : '已安装并保存这个版本需要的依赖。');
      if (release.browser.status !== 'passed') console.log(release.browser.status === 'unavailable'
        ? '没有找到 Chrome，未检查浏览器页面。' : '已按要求跳过 Chrome 检查。');
      if (release.liveCompatibilityWarnings?.length) {
        console.log('注意：以下停止中的部门仍保留旧版定制提示词，在无仓库权限下恢复可能触发提示词校验：\n' +
          release.liveCompatibilityWarnings.map(w => `  - ${w.name}（${w.orgId}）: ${redactTokens(w.message)}`).join('\n'));
      }
      if (release.requiresUpdaterBootstrap) console.log(`当前运行版本无法从网页切换到这个版本。请在本仓库执行\nnode scripts/self-update-control.mjs apply --home ${JSON.stringify(values.home)} --release ${release.releaseId}`);
    }
  }
} catch (error) {
  const message = redactTokens(error.message);
  if (process.argv.includes('--json')) console.error(JSON.stringify({ error: message, code: error.code, files: error.files }));
  else console.error(error.code ? `${error.code}  ${message}` : message);
  process.exitCode = 1;
}
