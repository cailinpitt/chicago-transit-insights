#!/usr/bin/env node
require('../../src/shared/env');

const argv = require('minimist')(process.argv.slice(2));

const { buildRecapThread } = require('../../src/shared/recapThread');
const { publishThread } = require('../../src/shared/postThread');
const { loginTrain, postWithImage, postText } = require('../../src/train/bluesky');
const { setup, writeDryRunAsset, runBin } = require('../../src/shared/runBin');

const WINDOWS = ['week', 'month'];

async function main() {
  setup();
  const window = argv.window || 'month';
  if (!WINDOWS.includes(window)) {
    console.error(`Unknown --window: ${window}. Use week or month.`);
    process.exit(1);
  }

  const posts = await buildRecapThread({ mode: 'train', window });
  if (posts.length === 0) {
    console.log('Nothing recorded this window — nothing to post.');
    return;
  }

  if (argv['dry-run']) {
    for (const p of posts) {
      console.log(`\n--- DRY RUN (${p.name}) ---\n${p.text}`);
      if (p.image) {
        const out = writeDryRunAsset(p.image, `recap-train-${window}-${p.name}-${Date.now()}.jpg`);
        console.log(`\nAlt: ${p.alt}\nImage: ${out}`);
      }
    }
    return;
  }

  const agent = await loginTrain();
  await publishThread(agent, posts, { postWithImage, postText });
}

runBin(main);
