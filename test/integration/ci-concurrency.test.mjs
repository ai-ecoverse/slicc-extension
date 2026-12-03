import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const [, template] = /^concurrency:\n {2}group: (.+)$/m.exec(workflow);

function group(ref, event) {
  const context = { github: { ref, event } };
  return template.replace(/\$\{\{(.+?)\}\}/g, (_, expression) => {
    for (const term of expression.split('||')) {
      const value = term
        .trim()
        .split('.')
        .reduce((at, key) => at?.[key], context);
      if (value) return String(value);
    }
    return '';
  });
}

const main = 'refs/heads/main';
const pullRequest = (number) => ({ pull_request: { number } });

test('a late pull request run on refs/heads/main does not join the main push group', () => {
  assert.notEqual(group(main, pullRequest(521)), group(main, {}));
});

test('runs of one pull request share a group and another pull request has its own', () => {
  const open = group('refs/pull/521/merge', pullRequest(521));
  assert.equal(group(main, pullRequest(521)), open);
  assert.notEqual(group('refs/pull/522/merge', pullRequest(522)), open);
});

test('push and merge group runs keep grouping on the ref', () => {
  const queued = 'refs/heads/gh-readonly-queue/main/pr-521-33e37eb';
  assert.equal(group(main, {}), `ci-${main}`);
  assert.equal(group(queued, { merge_group: {} }), `ci-${queued}`);
});
