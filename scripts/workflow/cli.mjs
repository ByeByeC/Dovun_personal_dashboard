import { fileURLToPath } from 'node:url';
import { runWorkflow } from './runner.mjs';
import { createPostRelease } from './post-release.mjs';
import { runPrGate, verifyPrGate } from './pr-gate.mjs';
import { runMacosReleaseGate, verifyMacosReleaseGate } from './macos-release-gate.mjs';
import { verifyWebReleaseGate } from './web-release-gate.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [command, ...args] = process.argv.slice(2);

function option(name) {
  const index = args.indexOf(name);
  if (index < 0 || index !== args.lastIndexOf(name) || !args[index + 1]) throw new Error(`Missing or duplicate ${name}`);
  return args[index + 1];
}

function onlyOptions(...names) {
  if (args.length !== names.length * 2 || names.some(name => !args.includes(name))) throw new Error(`Expected options: ${names.join(', ')}`);
}

try {
  if (command === 'post_release' && args.length === 0) {
    const result = await runWorkflow(createPostRelease(), {
      onResult(id, node) {
        const label = '[post_release/' + id + '] ' + node.status;
        if (node.status === 'failed') console.error(label + ': ' + node.error);
        else console.log(label);
      },
    });
    if (!result.ok) process.exitCode = 1;
  } else if (command === 'pr_gate') {
    onlyOptions('--output');
    await runPrGate({ cwd: root, output: option('--output') });
    console.log('[pr_gate] verified');
  } else if (command === 'verify_pr_gate') {
    onlyOptions('--input');
    await verifyPrGate({ cwd: root, input: option('--input') });
    console.log('[verify_pr_gate] verified');
  } else if (command === 'macos_release') {
    onlyOptions('--app', '--dmg', '--output');
    await runMacosReleaseGate({ cwd: root, app: option('--app'), dmg: option('--dmg'), output: option('--output') });
    console.log('[macos_release] verified');
  } else if (command === 'verify_macos_release') {
    onlyOptions('--input', '--dmg');
    await verifyMacosReleaseGate({ cwd: root, input: option('--input'), dmg: option('--dmg') });
    console.log('[verify_macos_release] verified');
  } else if (command === 'verify_web_release') {
    onlyOptions('--input');
    await verifyWebReleaseGate({ cwd: root, input: option('--input') });
    console.log('[verify_web_release] verified');
  } else {
    console.error('Usage: node scripts/workflow/cli.mjs post_release | pr_gate --output <file> | verify_pr_gate --input <file> | macos_release --app <path> --dmg <path> --output <file> | verify_macos_release --input <file> --dmg <path> | verify_web_release --input <file>');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`[${command ?? 'workflow'}] ${error.message}`);
  process.exitCode = 1;
}
