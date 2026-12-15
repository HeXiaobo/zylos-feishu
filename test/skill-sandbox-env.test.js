import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const skill = fs.readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
const frontmatter = skill.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];

test('SKILL.md requests sandbox access to both Feishu app credentials', () => {
  assert.ok(frontmatter, 'SKILL.md must contain YAML frontmatter');
  const sandbox = frontmatter.match(/^sandbox:\r?\n((?:[ \t].*(?:\r?\n|$))+)/m)?.[1];
  assert.ok(sandbox, 'frontmatter must declare sandbox permissions');

  for (const variable of ['FEISHU_APP_ID', 'FEISHU_APP_SECRET']) {
    assert.match(sandbox, new RegExp(`^[ \\t]+- ${variable}\\s*$`, 'm'));
  }
});
