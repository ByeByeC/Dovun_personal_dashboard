import { runWorkflow } from './runner.mjs';
import { createPostRelease } from './post-release.mjs';

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] !== 'post_release') {
  console.error('Usage: node scripts/workflow/cli.mjs post_release');
  process.exitCode = 2;
} else {
  try {
    const result = await runWorkflow(createPostRelease(), {
      onResult(id, node) {
        const label = '[post_release/' + id + '] ' + node.status;
        if (node.status === 'failed') console.error(label + ': ' + node.error);
        else console.log(label);
      },
    });
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error('[post_release] ' + error.message);
    process.exitCode = 1;
  }
}
