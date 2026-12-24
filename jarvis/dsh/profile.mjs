import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// DSH may rewrite a JSON-in-YAML profile as YAML after a host configuration save.
// Read it with the installed host's own dialect, including unevaluated !!js nodes.
export async function parseProfilePatch(text, dshPackage) {
  const hostRequire = createRequire(join(dshPackage, 'package.json'));
  const includePath = hostRequire.resolve('@deepseek-ai/cordis-plugin-include');
  const { entryListSchema } = await import(pathToFileURL(includePath));
  const { load } = createRequire(includePath)('js-yaml');
  const patch = load(text, { schema: entryListSchema });
  if (!Array.isArray(patch) || patch.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('DSH profile patch must contain a list of entry patches');
  }
  return patch;
}

// Spawned Worker subagents use DSH's standard preset. Cordis replaces a row's
// whole config, so preserve the installed composition (including !!js nodes).
export async function standardWorkspacePatch(dshPackage, marker) {
  const host = createRequire(join(dshPackage, 'package.json'));
  const file = host.resolve('@deepseek-ai/dsh-web-app/presets/standard.patch.yml');
  const rows = await parseProfilePatch(readFileSync(file, 'utf8'), dshPackage);
  const preset = rows.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-standard');
  const instructions = preset.config.plugins.find(row => row.name === '@deepseek-ai/dsh-agent-instructions');
  const markers = instructions.config.projectRootMarkers ?? ['.git'];
  instructions.config.projectRootMarkers = [...new Set([...markers, marker])];
  return { id: preset.id, name: preset.name, config: preset.config };
}
